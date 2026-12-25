"""M1 核心验收：AGENT_ORCHESTRATION 双模式事件流对拍。

同一份剧本 LLM、同形态工作区，分别以 legacy（agent._run 循环）与
langgraph（agent_graph 图路径，节点委托同一段方法）各跑一遍回合，
事件序列（kind + payload）逐条等价——时间类字段（elapsed_s/timing）
除外。任何一条路由分支漂移（图条件边漏分支、段动作映射错），这里先红。

路由矩阵（覆盖 legacy while 的全部出口）：
  1. simple_answer          无工具直接回答        → digest:"return"
  2. one_tool_then_answer   一轮工具后回答        → digest:"tools" → tools:"continue" → "return"
  3. multi_round_tools      两轮工具后回答        → 同上 ×2
  4. cancel_mid_stream      流后取消              → digest 取消分支 → 停止收尾
  5. rounds_exhausted       跑满软限              → tools:"break" → 循环外收尾轮
"""

import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from agent import Agent


class ScriptLLM:
    """按序吐剧本的 LLM；支持：
      * {"_cancel": True}   返回前触发取消事件（流中点停止）
      * {"_raise": exc}     抛出指定异常（瞬断重试 / 溢出恢复 / 参数截断）
      * {"_truncated": str} 标记输出截断（空回复续推）
    """

    def __init__(self, turns):
        self.turns = list(turns)
        self.requests = []

    def chat_stream(self, messages, tools=None, cancel=None):
        self.requests.append({"messages": messages, "tools": tools})
        if not self.turns:
            raise AssertionError("剧本耗尽后仍在调用 LLM")
        turn = self.turns.pop(0)
        if turn.get("_raise") is not None:
            raise turn["_raise"]
        if turn.get("_cancel") and cancel is not None:
            cancel.set()
        message = {"role": "assistant", "content": turn.get("content")}
        if turn.get("_truncated"):
            message["_truncated"] = turn["_truncated"]
        calls = [{"id": f"call_{i + 1}", "type": "function",
                  "function": {"name": c["name"],
                               "arguments": (c["arguments"] if isinstance(c["arguments"], str)
                                             else __import__("json").dumps(c.get("arguments") or {}, ensure_ascii=False))}}
                 for i, c in enumerate(turn.get("tool_calls") or [])]
        if calls:
            message["tool_calls"] = calls
        return iter([("message", message)])


def _norm(events):
    """剥离时间类与非确定性字段后的 (kind, payload) 序列——对拍的比较键。

    elapsed_s / timing：两次运行必然不同；context：上下文估算含工作区绝对
    路径长度（两种模式的临时目录名长度不同），属测试环境噪声而非行为差异。
    """
    out = []
    for kind, payload in events:
        p = {k: v for k, v in (payload or {}).items()
             if k not in ("elapsed_s", "timing", "context", "dur_s")}
        out.append((kind, p))
    return out


def _run_turn(mode, turns, *, workspace_files=None, max_rounds=40, setup_agent=None):
    old = os.environ.get("AGENT_ORCHESTRATION")
    old_ckpt = os.environ.get("AGENT_CHECKPOINT_DB")
    os.environ["AGENT_ORCHESTRATION"] = mode
    tmp = tempfile.TemporaryDirectory(prefix=f"graph_diff_{mode}_")
    try:
        ws = Path(tmp.name)
        os.environ["AGENT_CHECKPOINT_DB"] = str(ws / "_ckpt.sqlite")
        for name, content in (workspace_files or {}).items():
            (ws / name).write_text(content, encoding="utf-8")
        agent = Agent(llm=ScriptLLM(turns), verbose=False, workspace=str(ws),
                      max_rounds=max_rounds)
        if setup_agent is not None:
            setup_agent(agent)
        events = list(agent.run("测试任务"))
        return _norm(events)
    finally:
        from agent_graph.checkpointer import close_checkpointers
        close_checkpointers()
        tmp.cleanup()
        if old is None:
            os.environ.pop("AGENT_ORCHESTRATION", None)
        else:
            os.environ["AGENT_ORCHESTRATION"] = old
        if old_ckpt is None:
            os.environ.pop("AGENT_CHECKPOINT_DB", None)
        else:
            os.environ["AGENT_CHECKPOINT_DB"] = old_ckpt


class TestRouteMatrixDiff(unittest.TestCase):
    maxDiff = None

    def assert_modes_equal(self, turns, **kw):
        legacy = _run_turn("legacy", turns, **kw)
        graph = _run_turn("langgraph", turns, **kw)
        self.assertEqual(graph, legacy,
                         "langgraph 图路径与 legacy 的事件序列不一致（见 assertEqual diff）")
        return legacy

    def test_1_simple_answer(self):
        events = self.assert_modes_equal([{"content": "直接回答"}])
        self.assertEqual([k for k, _ in events][-1], "done")
        self.assertFalse([p for k, p in events if k == "done"][-1].get("stopped"))

    def test_2_one_tool_then_answer(self):
        events = self.assert_modes_equal(
            [{"tool_calls": [{"name": "read_file", "arguments": {"path": "a.txt"}}]},
             {"content": "读完了：hello subagent"}],
            workspace_files={"a.txt": "hello subagent"})
        kinds = [k for k, _ in events]
        self.assertIn("tool_call", kinds)
        self.assertEqual(kinds[-1], "done")

    def test_3_multi_round_tools(self):
        events = self.assert_modes_equal(
            [{"tool_calls": [{"name": "read_file", "arguments": {"path": "a.txt"}}]},
             {"tool_calls": [{"name": "read_file", "arguments": {"path": "b.txt"}}]},
             {"content": "两个文件都看过了"}],
            workspace_files={"a.txt": "A", "b.txt": "B"})
        self.assertEqual([k for k, _ in events].count("round"), 3)  # 2 工具轮 + 1 回答轮

    def test_4_cancel_mid_stream(self):
        events = self.assert_modes_equal(
            [{"_cancel": True, "content": "半截话"}])
        done = [p for k, p in events if k == "done"][-1]
        self.assertTrue(done.get("stopped"))
        self.assertIn("已手动停止", done.get("answer") or "")

    def test_5_rounds_exhausted_wrap_up(self):
        # max_rounds=2：两轮工具后软限到顶 → tools:"break" → 循环外收尾轮
        # （收尾轮 tools=None，消费剧本第 3 条作为总结）
        events = self.assert_modes_equal(
            [{"tool_calls": [{"name": "read_file", "arguments": {"path": "a.txt"}}]},
             {"tool_calls": [{"name": "read_file", "arguments": {"path": "a.txt"}}]},
             {"content": "总结：a.txt 无异常"}],
            workspace_files={"a.txt": "hello"}, max_rounds=2)
        kinds = [k for k, _ in events]
        self.assertEqual(kinds[-1], "done")
        # 收尾轮也是一轮：round 事件数 = 2 工具轮 + 1 收尾轮
        self.assertGreaterEqual(kinds.count("round"), 3)

    def test_6_steer_supplement_injection(self):
        """M3 补全：steer 补充输入在第 1 轮流后到达 → digest:'continue' → 第 2 轮按补充重答。"""
        def _setup(agent):
            class _FakeInputs:
                mid = "m_steer"
                def __init__(self):
                    self.calls = 0
                    self.injected = False
                def apply(self, ag):
                    self.calls += 1
                    # 第 1 次在 _seg_round_head 调用（无补充）；第 2 次在 _seg_digest 调用（补充到达）
                    if self.calls == 2 and not self.injected:
                        self.injected = True
                        ag.history.append({"role": "user", "content": "顺便加上版本号"})
                        return 1
                    return 0
                def commit(self):
                    return True
                def seal(self):
                    pass
            agent.input_controller = _FakeInputs()

        events = self.assert_modes_equal(
            [{"content": "初版候选答复"}, {"content": "含版本号的最终答复"}],
            setup_agent=_setup,
        )
        self.assertEqual([k for k, _ in events].count("round"), 2)
        self.assertEqual([p for k, p in events if k == "done"][-1]["answer"], "含版本号的最终答复")

    def test_7_context_overflow_reactive_compaction(self):
        """M3 补全：400 上下文溢出 → 反应式清理旧工具结果并同轮重试。"""
        big = "X" * 2000
        events = self.assert_modes_equal(
            [
                {"tool_calls": [{"name": "read_file", "arguments": {"path": "a.txt"}}]},
                {"tool_calls": [{"name": "read_file", "arguments": {"path": "b.txt"}}]},
                {"tool_calls": [{"name": "read_file", "arguments": {"path": "c.txt"}}]},
                {"_raise": RuntimeError("maximum context length exceeded")},
                {"content": "溢出自愈后回答"},
            ],
            workspace_files={"a.txt": big, "b.txt": big, "c.txt": big},
        )
        self.assertEqual([p for k, p in events if k == "done"][-1]["answer"], "溢出自愈后回答")

    def test_8_truncated_tool_error_recovery(self):
        """M3 补全：工具参数 max_tokens 截断 → 同轮注入提醒并重试。"""
        events = self.assert_modes_equal([
            {"_raise": RuntimeError("工具调用参数未输出完（达到 max_tokens 上限）")},
            {"content": "拆分后正常完成"},
        ])
        self.assertEqual([k for k, _ in events].count("round"), 1)
        self.assertEqual([p for k, p in events if k == "done"][-1]["answer"], "拆分后正常完成")

    def test_9_truncated_empty_reply_recovery(self):
        """M3 补全：思考阶段截断返回空正文 → digest 注入续推提醒 → 'continue' 下一轮完成。"""
        events = self.assert_modes_equal([
            {"content": "", "_truncated": "max_tokens"},
            {"content": "精简思考后给出结论"},
        ])
        self.assertEqual([k for k, _ in events].count("round"), 2)
        self.assertEqual([p for k, p in events if k == "done"][-1]["answer"], "精简思考后给出结论")

    def test_10_transient_stream_retry_visible(self):
        """M3 补全：流式瞬断退避重试 → 产出符合契约的 api_retry 事件并同轮恢复。"""
        import agent as agent_mod
        orig = agent_mod.STREAM_RETRY_BACKOFFS
        agent_mod.STREAM_RETRY_BACKOFFS = (0.01, 0.01)
        try:
            events = self.assert_modes_equal([
                {"_raise": RuntimeError("connection reset by peer")},
                {"content": "重连后成功"},
            ])
        finally:
            agent_mod.STREAM_RETRY_BACKOFFS = orig
        retries = [p for k, p in events if k == "api_retry"]
        self.assertEqual(len(retries), 1)
        self.assertEqual(retries[0]["attempt"], 1)
        self.assertEqual([p for k, p in events if k == "done"][-1]["answer"], "重连后成功")

    def test_11_completion_policy_feedback_repair(self):
        """M3 补全：completion_policy 首次验收驳回 → digest:'continue' → 补齐后收尾。"""
        def _setup(agent):
            class _FakePolicy:
                def __init__(self):
                    self.fired = False
                def before_answer(self, ag, msg, *, can_repair=True):
                    if not self.fired and can_repair:
                        self.fired = True
                        return {"feedback": "请补充测试结果", "final": True}
                    return None
                    yield  # pragma: no cover
                def summary_text(self):
                    return ""
            agent.completion_policy = _FakePolicy()

        events = self.assert_modes_equal(
            [{"content": "草稿"}, {"content": "已补充测试结果的最终答复"}],
            setup_agent=_setup,
        )
        self.assertEqual([k for k, _ in events].count("round"), 2)
        self.assertEqual([p for k, p in events if k == "done"][-1]["answer"], "已补充测试结果的最终答复")


if __name__ == "__main__":
    unittest.main()
