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
    """按序吐剧本的 LLM；支持条目内嵌 cancel 动作（{"_cancel": True} 在
    返回该条前置位取消事件，模拟"用户在流中点停止"）。"""

    def __init__(self, turns):
        self.turns = list(turns)
        self.requests = []

    def chat_stream(self, messages, tools=None, cancel=None):
        self.requests.append({"messages": messages, "tools": tools})
        if not self.turns:
            raise AssertionError("剧本耗尽后仍在调用 LLM")
        turn = self.turns.pop(0)
        if turn.get("_cancel") and cancel is not None:
            cancel.set()
        message = {"role": "assistant", "content": turn.get("content")}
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


def _run_turn(mode, turns, *, workspace_files=None, max_rounds=40):
    old = os.environ.get("AGENT_ORCHESTRATION")
    os.environ["AGENT_ORCHESTRATION"] = mode
    tmp = tempfile.TemporaryDirectory(prefix=f"graph_diff_{mode}_")
    try:
        ws = Path(tmp.name)
        for name, content in (workspace_files or {}).items():
            (ws / name).write_text(content, encoding="utf-8")
        agent = Agent(llm=ScriptLLM(turns), verbose=False, workspace=str(ws),
                      max_rounds=max_rounds)
        events = list(agent.run("测试任务"))
        return _norm(events)
    finally:
        tmp.cleanup()
        if old is None:
            os.environ.pop("AGENT_ORCHESTRATION", None)
        else:
            os.environ["AGENT_ORCHESTRATION"] = old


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


if __name__ == "__main__":
    unittest.main()
