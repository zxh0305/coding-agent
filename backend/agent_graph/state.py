"""回合图的状态面（P1 决策三：checkpointer 只存游标，历史走库重建）。

为什么 history 不进 state
--------------------------
把完整消息历史塞进图状态，每条节点边界都会把几十条大消息（含工具结果）
重新序列化一遍（checkpointer 落盘），且与 save_messages 的增量落盘形成
双写。所以本 state 只携带「循环游标与路由」——约 1KB 级：

  * 循环游标（CURSOR_KEYS）：第几轮、软限/续轮额度、进度轮、两个恢复预算；
  * 路由出口（route）：prepare|request|digest|tools|wrap_up|done。

大载荷不进 state：assistant_msg、工具结果缓冲挂在 agent 实例属性上
（_pending_msg），恢复时按 Agent 构造时的既有机制从库重建历史后，
由 run_turn_graph 的续跑入口（M2）重建这些属性。

崩溃一致性取向（迁移计划 M2 的验收基调）：**库为准、游标作参考**——
游标行丢失时退化为现状行为（标记 interrupted 重新执行），绝不更糟。
"""

from __future__ import annotations

from typing import TypedDict

CHECKPOINT_VERSION = 1

# 循环游标键（与 Agent._seg_turn_setup 初始化的 self._loop 一一对应）
CURSOR_KEYS = ("round_no", "soft_limit", "hard_limit", "extensions_left",
               "last_progress_round", "overflow_recoveries", "truncated_recoveries")


class TurnGraphState(TypedDict, total=False):
    # ---- 游标面（进 checkpointer） ----
    checkpoint_version: int
    round_no: int
    soft_limit: int
    hard_limit: int
    extensions_left: int
    last_progress_round: int
    overflow_recoveries: int
    truncated_recoveries: int
    # ---- 路由出口（条件边读取） ----
    route: str              # prepare|request|digest|tools|wrap_up|done
