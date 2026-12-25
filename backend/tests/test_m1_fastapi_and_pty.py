"""M1 验收测试：FastAPI 异步底座 + 30ms Delta 合批 + WebSocket 真 PTY + v2 事件库 + 诊断精确计时。"""

import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient

import diagnostics
from server.app import coalesce_deltas, create_app
from server.db_v2 import EventStoreV2


class TestM1FastAPIAndPTY(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "v2.db"
        self.app = create_app(db_path=self.db_path, workspace_root=Path(self.tmp.name))

    def tearDown(self):
        self.tmp.cleanup()

    def test_health_sessions_and_sse_coalescing(self):
        with TestClient(self.app) as client:
            r = client.get("/api/health")
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json()["engine"], "fastapi")

            r = client.post("/api/v2/sessions", json={"id": "s1", "title": "测试任务", "workspace": self.tmp.name})
            self.assertEqual(r.status_code, 200)

            store: EventStoreV2 = self.app.state.store
            store.start_turn("s1", "t1", "u1")
            store.append_event("s1", "t1", "answer_delta", {"mid": "m1", "delta": "你"})
            store.append_event("s1", "t1", "answer_delta", {"mid": "m1", "delta": "好"})
            store.append_event("s1", "t1", "answer_delta", {"mid": "m1", "delta": "！"})
            store.append_event("s1", "t1", "done", {"mid": "m1", "answer": "你好！"})
            store.finish_turn("t1", "done", rounds=1)

            r = client.get("/api/v2/sessions/s1/events?since=0")
            self.assertEqual(r.status_code, 200)
            frames = [
                json.loads(line[6:])
                for line in r.text.splitlines()
                if line.startswith("data: ")
            ]
            # 3 条相邻 answer_delta 被合并成 1 条，seq 取末条 3
            deltas = [f for f in frames if f.get("type") == "answer_delta"]
            self.assertEqual(len(deltas), 1)
            self.assertEqual(deltas[0]["delta"], "你好！")
            self.assertEqual(deltas[0]["seq"], 3)
            self.assertEqual(frames[-1]["type"], "caught_up")

    def test_orphaned_running_turns_recover_to_interrupted_on_startup(self):
        store = EventStoreV2(self.db_path)
        store.create_session("s2", 1, title="中断测试")
        store.start_turn("s2", "t_orphan", "u_orphan")
        self.assertEqual(store.get_turn("t_orphan")["state"], "running")

        # 模拟重启：create_app lifespan 触发 recover_orphaned_turns()
        app2 = create_app(db_path=self.db_path, workspace_root=Path(self.tmp.name))
        with TestClient(app2):
            turn = app2.state.store.get_turn("t_orphan")
            self.assertEqual(turn["state"], "interrupted")
            self.assertIsNotNone(turn["ended_at"])

    def test_websocket_true_pty_ctrl_c_preserves_shell_env_and_resize(self):
        with TestClient(self.app) as client:
            with client.websocket_connect(f"/ws/terminal?workspace={self.tmp.name}&rows=24&cols=80") as ws:
                # 1. 发送窗口 resize 控制帧不抛错
                ws.send_text(json.dumps({"type": "resize", "rows": 32, "cols": 120}))
                # 2. 在 shell 里设置环境变量并启动 sleep，随后发真正的 Ctrl+C (\x03)
                ws.send_text("export M1_PTY_KEEP=alive_ok\n")
                ws.send_text("sleep 10\n")
                time.sleep(0.25)
                ws.send_bytes(b"\x03")
                time.sleep(0.2)
                ws.send_text("echo CHECK:$M1_PTY_KEEP\n")
                ws.send_text("exit\n")

                buf = b""
                deadline = time.time() + 4.0
                while time.time() < deadline:
                    try:
                        chunk = ws.receive_bytes()
                        buf += chunk
                        if b"CHECK:alive_ok" in buf:
                            break
                    except Exception:
                        break
                self.assertIn(b"CHECK:alive_ok", buf)

    def test_coalesce_deltas_preserves_boundaries(self):
        events = [
            {"seq": 1, "type": "reasoning_delta", "mid": None, "delta": "想"},
            {"seq": 2, "type": "reasoning_delta", "mid": None, "delta": "一想"},
            {"seq": 3, "type": "tool_call", "name": "read_file"},
            {"seq": 4, "type": "answer_delta", "mid": "m1", "delta": "A"},
            {"seq": 5, "type": "answer_delta", "mid": "m1", "delta": "B"},
            {"seq": 6, "type": "answer_delta", "mid": "m2", "delta": "C"},
        ]
        got = coalesce_deltas(events)
        self.assertEqual(len(got), 4)
        self.assertEqual(got[0]["delta"], "想一想")
        self.assertEqual(got[2]["delta"], "AB")
        self.assertEqual(got[3]["delta"], "C")

    def test_diagnostics_parallel_call_id_and_llm_time_deducts_tools(self):
        rec = diagnostics.TurnRecorder("s_diag", "u_diag")
        rec.round_start(1)
        rec.tool_start("spawn_subagent", call_id="c1")
        rec.tool_start("spawn_subagent", call_id="c2")
        time.sleep(0.05)
        rec.tool_end("spawn_subagent", ok=True, call_id="c2")
        rec.tool_end("spawn_subagent", ok=True, call_id="c1")
        rec.round_end(1)
        ends = [e for e in rec._events if e["kind"] == "tool_end"]
        self.assertEqual(len(ends), 2)
        self.assertTrue(all(e["extra"]["duration_ms"] >= 40 for e in ends))
        # llm_total_s 不再把并发工具墙钟时间整段算进模型耗时
        self.assertLessEqual(rec._llm_total, rec._tool_total)


if __name__ == "__main__":
    unittest.main()
