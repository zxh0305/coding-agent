"""AGENT_ORCHESTRATION 双模式开关（P1 LangGraph 迁移 · M0）。

legacy（默认）：既有 agent._run 同步生成器循环，行为与迁移前逐字节一致；
langgraph：回合循环走 agent_graph/graph.py 的状态图（M1 起逐步落地）。

与 AGENT_TRANSPORT 同一回退纪律：默认保守，图路径未达事件流逐条等价的
验收前绝不切默认；legacy 保留一个版本周期后按退出标准移除。
"""

from __future__ import annotations

import os

LEGACY = "legacy"
LANGGRAPH = "langgraph"
_MODES = (LEGACY, LANGGRAPH)


def orchestration_mode() -> str:
    """读 AGENT_ORCHESTRATION（缺省 legacy）；非法值按 legacy 处理并告警一次。"""
    raw = (os.environ.get("AGENT_ORCHESTRATION") or "").strip().lower()
    if not raw:
        return LEGACY
    if raw in _MODES:
        return raw
    import logging
    log = logging.getLogger("agent_graph")
    log.warning("AGENT_ORCHESTRATION=%r 非法（须为 %s），按 legacy 处理", raw, "/".join(_MODES))
    return LEGACY
