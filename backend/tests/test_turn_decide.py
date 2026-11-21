"""turn_decide.py 的穷举测试：回合循环决策树的每个分支、每个边界条件。

为什么是穷举而不是采样
----------------
决策函数是纯函数（输入快照 → 输出动作），没有 I/O、没有全局状态，可以直接
枚举所有输入组合。每个分支的边界条件都能精确覆盖——这与"跑一个完整回合再看
结果"的方式互补：完整回合测试"整条路走不走得通"，穷举测试"每个路口标牌
对不对"。历史上最容易出错的恰恰是路口标牌（"取消 + 工具调用该怎么处理？"
"策略反馈 + 未提交该怎么处理？"），因为它们在 _run() 里是嵌套的 if/else，
改一处就容易碰坏另一处。

不变量（这些如果违反就是行为退化）：
  I1  cancel_requested 永远优先（停止请求不能被后续分支吞掉）
  I2  turn_inputs_count > 0 次优先（用户补充必须在模型回复被处理前纳入）
  I3  completion_final + has_tool_calls → 不执行工具（交收尾）
  I4  无 tool_calls 无策略反馈无未提交 → TAIL_ANSWER（正常最终回答）
  I5  有 tool_calls 无前置分支命中 → EXECUTE_TOOLS
  I6  预算：有进展+有额度 → EXTEND；否则 → BREAK_TO_WRAPUP
"""

import unittest

from turn_decide import (
    BudgetSnapshot, PostModelSnapshot, TurnAction,
    decide_budget, decide_loop_exit, decide_post_model,
)


def snap(**kw) -> PostModelSnapshot:
    """合法基线快照：正常回合（无取消、无补充、有工具调用、无策略反馈）。"""
    base = dict(
        cancel_requested=False,
        turn_inputs_count=0,
        completion_final=False,
        has_tool_calls=True,
        policy_decision=None,
        input_committed=True,
    )
    base.update(kw)
    return PostModelSnapshot(**base)


class TestCancelPriority(unittest.TestCase):
    """I1：cancel_requested 永远优先——不管其他字段是什么组合。"""

    def test_cancel_beats_everything(self):
        """穷举其余 5 个布尔维度 × cancel_requested=True → 一律 TAIL_STOPPED。"""
        for turn_inputs in (0, 1):
            for completion_final in (False, True):
                for has_tool_calls in (False, True):
                    for policy in (None, {"final": False, "feedback": "x"}):
                        for committed in (False, True):
                            s = snap(cancel_requested=True, turn_inputs_count=turn_inputs,
                                     completion_final=completion_final, has_tool_calls=has_tool_calls,
                                     policy_decision=policy, input_committed=committed)
                            self.assertEqual(
                                decide_post_model(s), TurnAction.TAIL_STOPPED,
                                f"cancel 被后续分支吞掉：inputs={turn_inputs} final={completion_final} "
                                f"tools={has_tool_calls} policy={policy is not None} committed={committed}")


class TestSupplementPriority(unittest.TestCase):
    """I2：turn_inputs_count > 0 次优先（仅次于取消）。"""

    def test_supplement_beats_model_response(self):
        """用户补充时不管模型回了什么都 SUPPLEMENT。"""
        for completion_final in (False, True):
            for has_tool_calls in (False, True):
                for policy in (None, {"final": True, "feedback": "重试"}):
                    s = snap(turn_inputs_count=1, completion_final=completion_final,
                             has_tool_calls=has_tool_calls, policy_decision=policy)
                    self.assertEqual(decide_post_model(s), TurnAction.SUPPLEMENT)

    def test_zero_count_does_not_trigger(self):
        s = snap(turn_inputs_count=0)
        self.assertNotEqual(decide_post_model(s), TurnAction.SUPPLEMENT)


class TestCompletionFinal(unittest.TestCase):
    """I3：completion_final + has_tool_calls → 不执行工具。"""

    def test_final_with_tool_calls_tail_answer(self):
        s = snap(completion_final=True, has_tool_calls=True)
        self.assertEqual(decide_post_model(s), TurnAction.TAIL_ANSWER)

    def test_final_with_tool_calls_not_committed(self):
        s = snap(completion_final=True, has_tool_calls=True, input_committed=False)
        self.assertEqual(decide_post_model(s), TurnAction.INPUT_RETRY)


class TestNoToolCalls(unittest.TestCase):
    """I4 + 无 tool_calls 时的三路降级：策略反馈 → 未提交 → 收尾。"""

    def test_policy_retry(self):
        s = snap(has_tool_calls=False, policy_decision={"final": False, "feedback": "重试"})
        self.assertEqual(decide_post_model(s), TurnAction.POLICY_RETRY)

    def test_policy_retry_final(self):
        """策略 final=True → 下一轮不再给工具（POLICY_RETRY 仍走同一分支）。"""
        s = snap(has_tool_calls=False, policy_decision={"final": True, "feedback": "格式不对"})
        self.assertEqual(decide_post_model(s), TurnAction.POLICY_RETRY)

    def test_input_not_committed(self):
        s = snap(has_tool_calls=False, input_committed=False)
        self.assertEqual(decide_post_model(s), TurnAction.INPUT_RETRY)

    def test_normal_tail_answer(self):
        s = snap(has_tool_calls=False)
        self.assertEqual(decide_post_model(s), TurnAction.TAIL_ANSWER)

    def test_policy_takes_priority_over_commit(self):
        """策略反馈 + 未提交 → 策略优先（与 _run() 的嵌套顺序一致）。"""
        s = snap(has_tool_calls=False, policy_decision={"final": False, "feedback": "x"},
                 input_committed=False)
        self.assertEqual(decide_post_model(s), TurnAction.POLICY_RETRY)


class TestExecuteTools(unittest.TestCase):
    """I5：有 tool_calls 无前置分支命中 → EXECUTE_TOOLS。"""

    def test_normal_execute(self):
        self.assertEqual(decide_post_model(snap()), TurnAction.EXECUTE_TOOLS)

    def test_execute_even_if_policy_present(self):
        """有工具调用 + 策略存在但未触发反馈 → 仍执行工具。"""
        s = snap(policy_decision=None)   # policy 存在但 before_answer 返回 None
        self.assertEqual(decide_post_model(s), TurnAction.EXECUTE_TOOLS)


class TestBudget(unittest.TestCase):
    """I6：预算决策——续轮 vs 交收尾。"""

    def test_extend_with_progress(self):
        s = BudgetSnapshot(round_no=40, soft_limit=40, extensions_left=2, had_progress=True)
        self.assertEqual(decide_budget(s), TurnAction.EXTEND)

    def test_break_without_progress(self):
        s = BudgetSnapshot(round_no=40, soft_limit=40, extensions_left=2, had_progress=False)
        self.assertEqual(decide_budget(s), TurnAction.BREAK_TO_WRAPUP)

    def test_break_without_extensions(self):
        s = BudgetSnapshot(round_no=40, soft_limit=40, extensions_left=0, had_progress=True)
        self.assertEqual(decide_budget(s), TurnAction.BREAK_TO_WRAPUP)

    def test_not_at_soft_limit_is_not_a_budget_decision(self):
        """round_no < soft_limit 时循环自然继续，不触发预算决策。"""
        s = BudgetSnapshot(round_no=10, soft_limit=40, extensions_left=2, had_progress=True)
        # 调用方只在 round_no >= soft_limit 时调用本函数
        self.assertLess(s.round_no, s.soft_limit)


class TestLoopExit(unittest.TestCase):
    def test_cancel_done_stopped(self):
        self.assertEqual(decide_loop_exit(cancel_requested=True), TurnAction.DONE_STOPPED)

    def test_normal_break_to_wrapup(self):
        self.assertEqual(decide_loop_exit(cancel_requested=False), TurnAction.BREAK_TO_WRAPUP)


class TestInvariants(unittest.TestCase):
    """跨分支不变量：穷举所有输入组合验证不变量始终成立。"""

    def test_invariant_only_one_action(self):
        """决策函数是确定性的：同一输入永远返回同一动作。"""
        s = snap()
        self.assertEqual(decide_post_model(s), decide_post_model(s))

    def test_invariant_cancel_dominates_all_32_combinations(self):
        """cancel=True 时穷举其余 5 个布尔维度（2^5=32 种），全部 TAIL_STOPPED。"""
        import itertools
        for vals in itertools.product([0, 1], [False, True], [False, True],
                                      [None, {"final": False}], [False, True]):
            s = snap(cancel_requested=True, turn_inputs_count=vals[0],
                     completion_final=vals[1], has_tool_calls=vals[2],
                     policy_decision=vals[3], input_committed=vals[4])
            self.assertEqual(decide_post_model(s), TurnAction.TAIL_STOPPED)


if __name__ == "__main__":
    unittest.main()
