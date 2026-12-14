"""
思考模型 reasoning 回传开关（cd backend && python3 -m unittest tests.test_reasoning_replay -v）
================================================================================================

DeepSeek thinking 系列的 OpenAI 兼容协议：带 tools 的请求必须把历史 assistant
消息的 reasoning_content 原样带回，缺失直接 400；不带 tools 时服务端忽略/丢弃。
本项目默认「推理只做实时展示、不进历史」，对支持该协议的供应商须按开关把推理
内容写回消息历史。测试锁定：

  1. 开关关闭（默认）：流式收到的 reasoning_content 不进最终消息（原行为）；
  2. 开关开启：reasoning_content 随 ("message", ...) 事件进历史，下一轮请求
     经 _clean_outgoing（只剥下划线前缀）原样带回；
  3. create_client 透传开关；供应商行（providers.reasoning_replay）落库往返。

流式响应用内联 SSE 行喂给假 _post，不发网络请求。
"""

import json
import shutil
import tempfile
import threading
import time
import unittest
from pathlib import Path

import db
from llm_client import AnthropicMessagesClient, OpenAIChatClient, create_client

_SSE_LINES = [
    b'data: {"choices":[{"delta":{"reasoning_content":"\xe6\x83\xb3"}}]}\n\n',  # 想
    b'data: {"choices":[{"delta":{"content":"\xe7\xad\x94\xe6\xa1\x88"}}]}\n\n',  # 答案
    b'data: [DONE]\n\n',
]


class _FakeResp:
    """最小 SSE 响应桩：可迭代（逐行）+ 上下文管理器 + close。"""

    def __init__(self, lines):
        self._lines = lines

    def __iter__(self):
        return iter(self._lines)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def close(self):
        pass


def _final_message(client):
    """消费 chat_stream，返回最后的 ("message", ...) 消息。"""
    client._post = lambda payload, cancel=None: _FakeResp(_SSE_LINES)
    message = None
    for kind, payload in client.chat_stream([{"role": "user", "content": "hi"}]):
        if kind == "message":
            message = payload
    return message


class TestReplaySwitch(unittest.TestCase):

    def test_default_off_keeps_reasoning_out_of_history(self):
        """默认关闭：推理只做实时展示（reasoning_delta），不进最终消息。"""
        client = OpenAIChatClient(api_key="k", base_url="https://x/v1", model="m")
        self.assertFalse(client.reasoning_replay)
        message = _final_message(client)
        self.assertNotIn("reasoning_content", message)
        self.assertEqual(message["content"], "答案")

    def test_on_attaches_reasoning_for_replay(self):
        """开启：推理内容随最终消息进历史——下一轮请求经 _clean_outgoing 原样带回
        （reasoning_content 不带下划线前缀，不会被剥离）。"""
        client = OpenAIChatClient(api_key="k", base_url="https://x/v1", model="m",
                                  reasoning_replay=True)
        message = _final_message(client)
        self.assertEqual(message["reasoning_content"], "想")
        self.assertEqual(message["content"], "答案")

    def test_create_client_passthrough(self):
        """工厂函数透传开关；Anthropic 协议路径不适用（思考块须签名往返，不接此开关）。"""
        oa = create_client("openai", api_key="k", base_url="https://x/v1", model="m",
                           reasoning_replay=True)
        self.assertTrue(oa.reasoning_replay)
        anthropic = create_client("anthropic", api_key="k", base_url="https://x/v1",
                                  model="m", reasoning_replay=True)
        self.assertFalse(hasattr(anthropic, "reasoning_replay"))


class TestProviderFlagPersistence(unittest.TestCase):
    """providers.reasoning_replay 列（迁移 24）的落库往返。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="rr_test_")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self._orig = db.DB_PATH
        db.DB_PATH = Path(self.tmp) / "test.db"
        db.init_db()

    def tearDown(self):
        db.DB_PATH = self._orig

    def test_roundtrip_and_none_keeps_value(self):
        db.upsert_provider("p1", "DeepSeek", "https://api.deepseek.com/v1", "key",
                           True, reasoning_replay=True)
        self.assertTrue(db.get_provider("p1")["reasoning_replay"])
        db.upsert_provider("p1", "DeepSeek", "https://api.deepseek.com/v1", "key",
                           True, reasoning_replay=False)
        self.assertFalse(db.get_provider("p1")["reasoning_replay"])
        # None = 保持原值（前端编辑不带该字段时不误清）
        db.upsert_provider("p1", "DeepSeek", "https://api.deepseek.com/v1", "key", True)
        self.assertFalse(db.get_provider("p1")["reasoning_replay"])
        # 未传时新建的供应商默认关闭
        db.upsert_provider("p2", "GLM", "https://open.bigmodel.cn/api/paas/v4/", "key", True)
        self.assertFalse(db.get_provider("p2")["reasoning_replay"])

    def test_migration_24_adds_column_to_old_db(self):
        """老库升级：user_version=23 的库启动后自动补上 reasoning_replay 列，数据仍在。"""
        import sqlite3
        # setUp 的 init_db 已按最终形态建表，老库模拟换一个全新库文件
        old_db = Path(self.tmp) / "old.db"
        conn = sqlite3.connect(old_db)
        conn.execute("CREATE TABLE providers(id TEXT PRIMARY KEY, name TEXT, base_url TEXT, "
                     "api_format TEXT DEFAULT 'openai', api_key TEXT DEFAULT '', "
                     "enabled INTEGER DEFAULT 1, context_window INTEGER DEFAULT 128000, created REAL)")
        conn.execute("INSERT INTO providers(id, name, base_url) VALUES('old', '旧供应商', 'https://x/v1')")
        conn.execute("PRAGMA user_version = 23")
        conn.commit()
        conn.close()
        db.DB_PATH = old_db  # tearDown 会恢复原始路径
        db.init_db()  # 应用迁移 24
        self.assertIn("reasoning_replay", db._table_columns(db._conn(), "providers"))
        row = db.get_provider("old")
        self.assertIsNotNone(row)
        self.assertFalse(row["reasoning_replay"])  # 旧行默认关闭


class TestAnthropicThinkingReplay(unittest.TestCase):
    """Anthropic Extended Thinking 块（含 signature / redacted_thinking）往返与跨协议隔离。"""

    def test_stream_preserves_signed_thinking_and_redacted_blocks(self):
        lines = [
            b'data: {"type":"message_start","message":{"usage":{"input_tokens":100}}}\n\n',
            b'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
            b'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1 "}}\n\n',
            b'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 2"}}\n\n',
            b'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc"}}\n\n',
            b'data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"enc_xyz"}}\n\n',
            b'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}\n\n',
            b'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.py\\"}"}}\n\n',
            b'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}\n\n',
            b'data: {"type":"message_stop"}\n\n',
        ]
        client = AnthropicMessagesClient(api_key="k", base_url="https://x/v1", model="claude-sonnet")
        client._post = lambda body, cancel=None: _FakeResp(lines)
        reasoning_chunks = []
        message = None
        for kind, payload in client.chat_stream([{"role": "user", "content": "hi"}]):
            if kind == "reasoning_delta":
                reasoning_chunks.append(payload)
            elif kind == "message":
                message = payload
        self.assertEqual("".join(reasoning_chunks), "step 1 step 2")
        self.assertEqual(message["thinking_blocks"], [
            {"type": "thinking", "thinking": "step 1 step 2", "signature": "sig_abc"},
            {"type": "redacted_thinking", "data": "enc_xyz"},
        ])
        self.assertEqual(len(message["tool_calls"]), 1)

        # 回放到下一轮请求：thinking / redacted_thinking 必须排在 text/tool_use 之前
        body = client._to_anthropic([
            {"role": "user", "content": "hi"},
            message,
            {"role": "tool", "tool_call_id": "toolu_1", "content": "ok"},
        ], tools=None)
        assistant_blocks = body["messages"][1]["content"]
        self.assertEqual([b["type"] for b in assistant_blocks],
                         ["thinking", "redacted_thinking", "tool_use"])
        self.assertEqual(assistant_blocks[0]["signature"], "sig_abc")
        self.assertEqual(assistant_blocks[1]["data"], "enc_xyz")

    def test_unsigned_thinking_is_not_replayed(self):
        """无 signature 的 thinking 块不能回放（Anthropic API 会拒收）。"""
        lines = [
            b'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
            b'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
            b'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"unsig"}}\n\n',
            b'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
            b'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hi"}}\n\n',
            b'data: {"type":"message_stop"}\n\n',
        ]
        client = AnthropicMessagesClient(api_key="k", base_url="https://x/v1", model="claude-sonnet")
        client._post = lambda body, cancel=None: _FakeResp(lines)
        message = [p for k, p in client.chat_stream([{"role": "user", "content": "hi"}]) if k == "message"][0]
        self.assertNotIn("thinking_blocks", message)
        self.assertEqual(message["content"], "hi")

    def test_from_anthropic_non_stream_preserves_thinking_blocks(self):
        msg, _ = AnthropicMessagesClient._from_anthropic({
            "content": [
                {"type": "thinking", "thinking": "deep", "signature": "sig_1"},
                {"type": "redacted_thinking", "data": "blob_1"},
                {"type": "text", "text": "done"},
            ],
            "usage": {"input_tokens": 10, "output_tokens": 5},
        })
        self.assertEqual(msg["content"], "done")
        self.assertEqual(msg["thinking_blocks"], [
            {"type": "thinking", "thinking": "deep", "signature": "sig_1"},
            {"type": "redacted_thinking", "data": "blob_1"},
        ])

    def test_cache_control_skips_thinking_blocks(self):
        """Anthropic 不允许在 thinking 块上打 cache_control。"""
        client = AnthropicMessagesClient(api_key="k", base_url="https://x/v1", model="claude-sonnet")
        body = client._to_anthropic([
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": None,
             "thinking_blocks": [{"type": "thinking", "thinking": "t", "signature": "s"}]},
        ], tools=None)
        last_blocks = body["messages"][-1]["content"]
        self.assertNotIn("cache_control", last_blocks[0])

    def test_openai_client_strips_anthropic_thinking_blocks(self):
        """会话中途从 Anthropic 切到 OpenAI 时，自动剥离 thinking_blocks 防止 400。"""
        sent = {}
        client = OpenAIChatClient(api_key="k", base_url="https://x/v1", model="gpt-4o")

        def fake_post(payload, cancel=None):
            sent["payload"] = payload
            return _FakeResp(_SSE_LINES)

        client._post = fake_post
        list(client.chat_stream([
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "ok",
             "thinking_blocks": [{"type": "thinking", "thinking": "t", "signature": "s"}]},
            {"role": "user", "content": "next"},
        ]))
        self.assertNotIn("thinking_blocks", sent["payload"]["messages"][1])

    def test_anthropic_thinking_enabled_by_default_and_disabled_with_temperature(self):
        client = AnthropicMessagesClient(api_key="k", base_url="https://x/v1", model="deepseek-v4.1-flash")
        body = client._to_anthropic([{"role": "user", "content": "hi"}], tools=None)
        self.assertEqual(body["thinking"], {"type": "enabled", "budget_tokens": 1024})
        self.assertGreater(body["max_tokens"], body["thinking"]["budget_tokens"])

        body_no_think = client._to_anthropic([{"role": "user", "content": "hi"}], tools=None, allow_thinking=False)
        self.assertNotIn("thinking", body_no_think)

    def test_anthropic_thinking_400_falls_back_gracefully(self):
        from llm_client import ApiHTTPError

        client = AnthropicMessagesClient(api_key="k", base_url="https://x/v1", model="legacy-model")
        seen_payloads = []

        def fake_post(payload, cancel=None):
            seen_payloads.append(dict(payload))
            if "thinking" in payload:
                raise ApiHTTPError(400, "thinking parameter is not supported by this model")
            return _FakeResp([
                b'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
                b'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
                b'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
                b'data: {"type":"message_stop"}\n\n',
            ])

        client._post = fake_post
        msgs = [p for k, p in client.chat_stream([{"role": "user", "content": "hi"}]) if k == "message"]
        self.assertEqual(msgs[0]["content"], "ok")
        self.assertEqual(len(seen_payloads), 2)
        self.assertIn("thinking", seen_payloads[0])
        self.assertNotIn("thinking", seen_payloads[1])
        self.assertTrue(client._thinking_disabled)


class TestCancelWatchdogCleanup(unittest.TestCase):
    """cancel watchdog 线程必须在流结束后自动退出，不能按轮次泄漏。"""

    @staticmethod
    def _watchdog_count() -> int:
        return sum(1 for t in threading.enumerate() if t.name == "llm-cancel-watchdog")

    def test_multi_round_streams_do_not_leak_watchdog_threads(self):
        cancel = threading.Event()
        oa = OpenAIChatClient(api_key="k", base_url="https://x/v1", model="m")
        oa._post = lambda payload, cancel=None: _FakeResp(_SSE_LINES)
        an = AnthropicMessagesClient(api_key="k", base_url="https://x/v1", model="m")
        an_lines = [
            b'data: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
            b'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
            b'data: {"type":"message_stop"}\n\n',
        ]
        an._post = lambda payload, cancel=None: _FakeResp(an_lines)

        for _ in range(5):
            list(oa.chat_stream([{"role": "user", "content": "hi"}], cancel=cancel))
            list(an.chat_stream([{"role": "user", "content": "hi"}], cancel=cancel))

        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline and self._watchdog_count() > 0:
            time.sleep(0.02)
        self.assertEqual(self._watchdog_count(), 0)

    def test_cancel_still_closes_active_response_promptly(self):
        closed = threading.Event()

        class _BlockingResp(_FakeResp):
            def __iter__(self):
                closed.wait(timeout=2.0)
                raise OSError("closed by watchdog")

            def close(self):
                closed.set()

        cancel = threading.Event()
        oa = OpenAIChatClient(api_key="k", base_url="https://x/v1", model="m")
        oa._post = lambda payload, cancel=None: _BlockingResp([])

        def trigger():
            time.sleep(0.03)
            cancel.set()

        threading.Thread(target=trigger, daemon=True).start()
        events = list(oa.chat_stream([{"role": "user", "content": "hi"}], cancel=cancel))
        self.assertTrue(closed.is_set())
        self.assertTrue(any(k == "message" for k, _ in events))


if __name__ == "__main__":
    unittest.main(verbosity=2)
