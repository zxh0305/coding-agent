"""回合图的状态面（P1 决策三：checkpointer 只存游标，历史走库重建）。

为什么 history 不进 state
--------------------------
把完整消息历史塞进图状态，每条节点边界都会把几十条大消息（含工具结果）
重新序列化一遍（checkpointer 落盘），且与 save_messages 的增量落盘形成
双写。所以本 state 只携带「循环游标与控制面」——约 1KB 级：

  * 循环游标：第几轮、软限还剩多少续轮额度、最近一次实质进展的轮号；
  * 循环标志：_completion_final / 是否已有 _final_candidate 候选；
  * 工具缓冲：权限 interrupt 后节点从头部重放时，已完成调用的结果从
    这里读回，防止工具重复执行；
  * checkpoint 版本号：游标 schema 演进的护栏。

崩溃一致性取向（迁移计划 M2 的验收基调）：**库为准、游标作参考**——
进程重启后历史按 Agent 构造时的既有机制从库重建，再叠加游标；游标行
丢失时退化为现状行为（标记 interrupted 重新执行），绝不更糟。
"""

from __future__ import annotations

from typing import Any, TypedDict

CHECKPOINT_VERSION = 1


class ToolCallRecord(TypedDict):
    """已完成/执行中的单个工具调用（execute_tools 节点幂等重放的依据）。"""

    call_id: str
    name: str
    arguments: str
    status: str          # done | error
    result: Any          # 回填历史用的工具结果载荷


class TurnGraphState(TypedDict, total=False):
    # ---- 游标面（进 checkpointer） ----
    checkpoint_version: int
    round_no: int                       # 当前轮次（1 起）
    soft_limit: int                     # 软限（含续轮扩展后的当前值）
    hard_limit: int                     # 硬顶（循环出口条件）
    extensions_left: int                # 剩余续轮次数
    last_progress_round: int            # 最近一次实质进展的轮号（0=尚无）
    completion_final: bool              # _completion_final：收尾轮已触发
    has_final_candidate: bool           # _final_candidate 是否已有候选
    budget_remind_rounds: list[int]     # 已注入过续轮提醒的轮号集合
    # ---- 工具缓冲（execute_tools 幂等重放的依据） ----
    tool_records: list[ToolCallRecord]
    # ---- 路由出口（route 条件边读取） ----
    assistant_msg: dict | None          # request 节点的产出（最终 assistant 消息）
    route: str                          # prepare|request|tools|wrap_up|stopping|answer|error
