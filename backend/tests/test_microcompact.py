"""两级压缩：逼近阈值时先做无损 microcompact（不等撞摘要线）。"""
import tempfile
import unittest
from unittest import mock

from agent import Agent, CLEARED_TOOL_RESULT_PLACEHOLDER
from tests.test_compact import tool_call_asst, tool_result, user


class MicrocompactTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.agent = Agent(llm=mock.Mock(), workspace=self.temp.name)
        self.agent.context_window = 1000  # 摘要线 = 800
        hist = [user("读几个文件")]
        for i in range(12):
            hist.append(tool_call_asst(f"c{i}"))
            hist.append(tool_result("x" * 2000, f"c{i}"))
        self.agent.history = hist

    def test_clears_early_at_ninety_percent_without_summary(self):
        # 760 tokens：介于 90%（720）与 100%（800）之间 → 只清旧结果，不摘要
        with mock.patch.object(self.agent, "context_stats", return_value={"total": 760}):
            out = self.agent._maybe_compact()
        self.assertIsNone(out)
        self.agent.llm.chat_stream.assert_not_called()
        tool_msgs = [m for m in self.agent.history if m.get("role") == "tool"]
        self.assertEqual(sum(1 for m in tool_msgs if m["content"] == CLEARED_TOOL_RESULT_PLACEHOLDER), 4)

    def test_below_early_line_does_nothing(self):
        with mock.patch.object(self.agent, "context_stats", return_value={"total": 500}):
            out = self.agent._maybe_compact()
        self.assertIsNone(out)
        self.agent.llm.chat_stream.assert_not_called()
        self.assertFalse(any(m.get("_tool_result_cleared") for m in self.agent.history
                             if m.get("role") == "tool"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
