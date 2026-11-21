"""回合循环的决策逻辑（纯函数，零 I/O、零副作用）

为什么需要单独一个文件
----------------
agent.py 的 _run() 是一个 240 行的 while 循环，分支决策与副作用（yield 事件、
history 变更、工具执行）交错在一起。这些**分支决策**是整个 agent 的大脑——
"拿到模型回复后走哪条路"——但它们与副作用混在一起，只能靠手点页面或
跑完整回合来验证。而恰恰是这些分支的边界条件（取消 + 工具调用、补充 + 收尾、
策略反馈 + 未提交……）最容易出错。

本文件把决策抽成**纯函数**：输入是当前快照（布尔值与枚举），输出是下一步动作
（TurnAction 枚举）。没有任何 I/O、不读任何全局变量——可以直接穷举测试。
_run() 的调用方拿到 TurnAction 后才去执行对应的副作用（yield from / return /
continue），行为路径与重构前逐分支一致。

设计约束（为什么不是完整 reducer）
--------------------------------
完整 reducer（reduce(state, event) → state + effects）理论上更"纯"，但 _run()
的 20+ 个 yield 点与 history 原位变更、工具结果回填、completion_policy 生成器
深度交织——硬抽意味着把 20+ 个 yield 拆成 effects 列表再逐个执行，改动面覆盖
整个回合生命周期，风险远超收益（详见 docs/refactor-tech-stack-2026-11.md R1 节）。
所以这里只抽**决策树**：不动执行路径，只让"走哪条路"变得可穷举测试。
"""

from __future__ import annotations

import enum
from dataclasses import dataclass, field


class TurnAction(enum.Enum):
    """_run() 在拿到模型回复（或循环边界条件变化）后的下一步动作。

    每个值对应 _run() 里的一段副作用代码——决策函数只负责"选哪段"，
    执行仍在 _run() 里（那里有 yield / history / 工具执行的上下文）。
    """
    #: 用户已请求停止 → _tail_stopped(assistant_msg) 并 return
    TAIL_STOPPED = "tail_stopped"
    #: 用户补充了输入 → 追加候选 + 合成 user 消息，continue 下一轮
    SUPPLEMENT = "supplement"
    #: 模型给出了最终回答 → _tail_answer 并 return
    TAIL_ANSWER = "tail_answer"
    #: 模型请求调用工具 → 执行工具后 continue 下一轮
    EXECUTE_TOOLS = "execute_tools"
    #: 完成策略给了反馈（回答不合格）→ 追加候选 + 反馈，continue 让模型重试
    POLICY_RETRY = "policy_retry"
    #: 输入控制器未提交（排队消息等）→ 追加候选，continue 等待
    INPUT_RETRY = "input_retry"
    #: 跑到软限且有实质进展 → 续轮（增加 soft_limit，注入提醒）
    EXTEND = "extend"
    #: 跑到软限且无进展 / 无续轮额度 → break 交收尾轮
    BREAK_TO_WRAPUP = "break_to_wrapup"
    #: 循环外：用户停止 → 发 done(stopped=True) 并 return
    DONE_STOPPED = "done_stopped"


# ------------------------------------------------------------------
# 决策 1：拿到模型回复后走哪条路
# ------------------------------------------------------------------

@dataclass(frozen=True)
class PostModelSnapshot:
    """模型回复后的决策输入快照。

    所有字段都是在 _run() 里即时采集的布尔值/枚举——不带任何可变对象引用，
    保证 decide_post_model 是真正的纯函数。

    字段按 _run() 里的判断顺序排列，方便对照阅读。
    """
    #: cancel_event.is_set()
    cancel_requested: bool
    #: _apply_turn_inputs() 的返回值：>0 表示用户补充了输入（已入 history）
    turn_inputs_count: int
    #: self._completion_final
    completion_final: bool
    #: assistant_msg.get("tool_calls") 非空
    has_tool_calls: bool
    #: completion_policy.before_answer() 的返回值（None = 无策略/无反馈/已被消费）
    #: 非 None 时包含 {"final": bool, "feedback": str}
    policy_decision: dict | None
    #: input_controller.commit() 的返回值（True = 已提交/无控制器）
    input_committed: bool


def decide_post_model(s: PostModelSnapshot) -> TurnAction:
    """拿到模型回复后走哪条路（纯函数）。

    分支优先级与 _run() 的 if/else 顺序一一对应，**任何调序都会改变行为**。
    每个分支注释里标注了对应的 _run() 行号区间，方便对照。

    不变量：
      * cancel_requested 永远优先（安全侧：停止请求不能被后续分支吞掉）；
      * turn_inputs_count > 0 次优先（用户补充要在模型回复被处理前纳入）；
      * completion_final + has_tool_calls 是矛盾态 → 交收尾（不再执行工具）；
      * 无 tool_calls 时按 策略反馈 → 输入未提交 → 收尾 的顺序降级；
      * 有 tool_calls → 永远执行工具（除非前面的分支命中了）。
    """
    # _run(): "if self.cancel_event.is_set(): ... _tail_stopped ... return"
    if s.cancel_requested:
        return TurnAction.TAIL_STOPPED

    # _run(): "if (yield from self._apply_turn_inputs()): ... continue"
    if s.turn_inputs_count > 0:
        return TurnAction.SUPPLEMENT

    # _run(): "if self._completion_final and assistant_msg.get('tool_calls'): ..."
    if s.completion_final and s.has_tool_calls:
        # 收尾轮模型仍想调工具 → 不执行，交收尾
        if not s.input_committed:
            return TurnAction.INPUT_RETRY   # input_controller.commit() 失败
        return TurnAction.TAIL_ANSWER

    # _run(): "if not tool_calls: ..."
    if not s.has_tool_calls:
        # _run(): "if self.completion_policy is not None: decision = ..."
        if s.policy_decision is not None:
            # 策略给了反馈 → 模型重试（"final" 字段决定下轮是否收尾）
            return TurnAction.POLICY_RETRY
        # _run(): "if self.input_controller is not None and not self.input_controller.commit():"
        if not s.input_committed:
            return TurnAction.INPUT_RETRY
        # 正常最终回答
        return TurnAction.TAIL_ANSWER

    # _run(): 有 tool_calls → 执行工具
    return TurnAction.EXECUTE_TOOLS


# ------------------------------------------------------------------
# 决策 2：轮数预算——续轮还是交收尾
# ------------------------------------------------------------------

@dataclass(frozen=True)
class BudgetSnapshot:
    """轮数预算的决策输入快照。"""
    #: 当前轮号（从 1 起）
    round_no: int
    #: 当前软限（会随续轮增长）
    soft_limit: int
    #: 剩余续轮额度
    extensions_left: int
    #: 本轮是否发生了实质进展（_round_had_progress）
    had_progress: bool


def decide_budget(s: BudgetSnapshot) -> TurnAction:
    """跑到软限时续轮还是交收尾（纯函数）。

    与 _run() 的 if/else 一一对应：
      * round_no < soft_limit → 还没到软限，继续下一轮（不在本函数范围内，
        调用方只在 round_no >= soft_limit 时调它）；
      * extensions_left > 0 且 had_progress → EXTEND（续 ROUND_EXTEND_STEP 轮）；
      * 否则 → BREAK_TO_WRAPUP（立即 break 交收尾轮，绝不"无进展也硬撑"）。

    不变量：hard_limit 只作绝对兜底——理论上 soft 到不了它，因为每次续轮都在
    soft 处 break-or-grow，所以本函数不需要知道 hard_limit。
    """
    if s.extensions_left > 0 and s.had_progress:
        return TurnAction.EXTEND
    return TurnAction.BREAK_TO_WRAPUP


# ------------------------------------------------------------------
# 决策 3：循环外的终态判定
# ------------------------------------------------------------------

def decide_loop_exit(*, cancel_requested: bool) -> TurnAction:
    """while 循环退出后走哪条路。

    走到循环外只有两种情况：被用户停止，或跑满硬顶（含续轮后的 soft_limit）。
    """
    if cancel_requested:
        return TurnAction.DONE_STOPPED
    return TurnAction.BREAK_TO_WRAPUP   # 跑满上限 → 交收尾轮
