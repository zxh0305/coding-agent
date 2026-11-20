"""回合现场：进行中回合的可观测状态（唯一真相）+ 快照组装（纯函数）

为什么要单独一块
----------------
"切回一个仍在跑的会话"是前端故障最密集的一条路径：停止按钮停在发送态、
过程卡不展开/双卡、计时从 0 重数、卡在权限确认却显示"运行中"……根因是
**同一件事有多个来源**：前端本地旗标、事件流补发、历史接口里的
`running_started_at`、`_session_state` 的 waiting/stopping 判定。谁漏了一步
就是一次 bug。

这里把"进行中回合到底什么样"收敛成一个不可变快照 `TurnLive`，由事件总线
在每次 publish 时**顺带赋值**（不增加写入路径、不做额外 I/O），再由
`build_snapshot()` 把三样证据合成一个接口响应：

  · 总线现场   —— 是否在跑、起点、轮次、首个模型事件时刻、最近工具
  · 库里的账    —— session_turns 的终态（done/error/interrupted + 未读）、本轮检查
  · 调用方给的 —— 权限等待数、是否有权限卡内容、有无进行中快照轨迹

`build_snapshot` 不读库、不读全局，只吃参数：可以拿任意组合直接单测。

状态词汇与列表徽标（`app._session_state`）对齐，前端不必再学第二套。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

# 与 app._session_state 的取值保持一致（前端只认这一套）
IDLE = "idle"
RUNNING = "running"
WAITING = "waiting"          # 进行中，但卡在权限确认（比 running 更该提醒）
STOPPING = "stopping"        # 已请求停止，回合在退
DONE = "done"
ERROR = "error"
INTERRUPTED = "interrupted"


@dataclass(frozen=True)
class TurnLive:
    """进行中回合的现场。只在 turn_start 时创建、turn_end 时丢弃；期间由总线
    用 `dataclasses.replace` 生成新值（不可变 = 读方永远拿到自洽的一份）。"""

    user_mid: str
    started_at: float                 # 回合起点（秒，墙钟）
    nonce: str | None = None
    round_no: int = 0                 # 当前第几轮（round 事件更新）
    first_model_event_at: float | None = None   # 本轮第一个模型事件（含思考）的时刻
    round_started_at: float | None = None       # 当前轮开始的时刻
    last_tool: dict[str, Any] | None = None     # {"name": str, "at": float}

    # ---------- 派生量（纯计算，便于前端与服务端用同一套规则） ----------
    @property
    def progress_at(self) -> float:
        """"最近一次有进展"的时刻：优先首个模型事件，其次最近工具，最后回合起点。

        用途：前端据此判断"已 N 秒没有进展"，而不是拿"上次收到任何字节"——
        纯工具阶段也可能长时间无输出，但那时并非卡死。
        """
        candidates = [self.started_at, self.first_model_event_at, self.round_started_at]
        if self.last_tool:
            candidates.append(self.last_tool.get("at"))
        return max(c for c in candidates if isinstance(c, (int, float)))


def advance(live: TurnLive, event: dict, now: float) -> TurnLive:
    """按一条事件推进现场。总线上每发布一条就调一次；无相关字段时原样返回。

    `turn_start` 由调用方负责新建（需要 nonce/user_mid），这里只处理其后的：
      round             → 轮次 +1，重置"本轮首个模型事件"
      answer/reasoning  → 首个模型事件时间（只记第一次）
      tool_call         → 最近工具
    """
    from dataclasses import replace

    etype = event.get("type")
    if etype == "round":
        return replace(live, round_no=int(event.get("round") or live.round_no + 1),
                       round_started_at=now, first_model_event_at=None)
    if etype in ("answer_delta", "reasoning_delta"):
        if live.first_model_event_at is None:
            return replace(live, first_model_event_at=now)
        return live
    if etype == "tool_call":
        return replace(live, last_tool={"name": str(event.get("name") or ""), "at": now})
    return live


def derive_state(*, bus_running: bool, cancel_requested: bool, pending_permissions: int,
                 bus_started_at: float | None, db_turn: dict | None) -> str:
    """当前状态。顺序即优先级（与 app._session_state 的判定一致）：
    在跑时 stopping > waiting > running；不在跑时看库里的终态与"是否已看过"。"""
    if bus_running:
        if cancel_requested:
            return STOPPING
        if pending_permissions > 0:
            return WAITING
        return RUNNING
    if not db_turn:
        return IDLE
    state = db_turn.get("state") or ""
    seen = bool(db_turn.get("seen"))
    if state == "interrupted":
        return IDLE if seen else INTERRUPTED
    if state in ("done", "error"):
        return IDLE if seen else state
    # 库里还是 running 但总线不在跑：进程刚重启的边缘窗口，按中断处理，
    # 绝不谎报"运行中"。
    return IDLE if seen else INTERRUPTED


def build_snapshot(*, state: str, live: TurnLive | None, bus_started_at: float | None,
                   trace: list | None, checks: list | None,
                   pending_permission: dict | None, now: float) -> dict:
    """合成 `GET /api/sessions/<sid>/turn` 的响应体。

    字段刻意与前端已有的消费点同名（`running_trace` / `running_started_at` /
    `checks`），迁移期前端可以逐字段切换，不必一次改完。
    """
    running = state in (RUNNING, WAITING, STOPPING)
    started = live.started_at if live else bus_started_at
    body: dict[str, Any] = {
        "state": state,
        "running": running,
        "user_mid": live.user_mid if live else None,
        "started_at": started,
        "elapsed_s": round(now - started, 1) if (running and started) else None,
        "round_no": live.round_no if live else None,
        "progress_at": live.progress_at if live else None,
        # 前端用它划线显示"已 N 秒无进展"；不传"已工作 N 秒"——那会掩盖卡住
        "idle_s": round(now - live.progress_at, 1) if live else None,
        "last_tool": live.last_tool if live else None,
        "pending_permission": pending_permission,
    }
    # 快照式字段只在"在跑"时给：不在跑时前端应以历史为准（轨迹已按回答
    # 落库），给一份过期 trace 反而会画出重复的过程卡。
    if running:
        body["running_trace"] = trace
        body["checks"] = checks or []
    return body


if __name__ == "__main__":   # 手工冒烟：python3 backend/turn_live.py
    t0 = 1_000.0
    live = TurnLive(user_mid="m1", started_at=t0, nonce="n1")
    live = advance(live, {"type": "round", "round": 1}, t0 + 0.5)
    live = advance(live, {"type": "reasoning_delta"}, t0 + 2)
    live = advance(live, {"type": "tool_call", "name": "run_bash"}, t0 + 9)
    print(build_snapshot(state=WAITING, live=live, bus_started_at=t0,
                         trace=[{"type": "round"}, {"type": "tool_call", "name": "run_bash"}],
                         checks=[{"id": "c1"}],
                         pending_permission={"id": "p1", "tool": "run_bash"}, now=t0 + 20))
