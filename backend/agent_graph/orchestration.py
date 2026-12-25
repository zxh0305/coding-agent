"""AGENT_ORCHESTRATION 双模式开关（P1 LangGraph 迁移 · M3 切默认）。

langgraph（M3 起默认）：回合循环走 agent_graph/graph.py 的状态图 + SqliteSaver
checkpointer（重启自动续跑）；
legacy（回退开关）：既有 agent._run 同步生成器循环，设置
`AGENT_ORCHESTRATION=legacy` 可一键回退；保留一个版本周期（30 天无回退）后移除。
"""

from __future__ import annotations

import os

LEGACY = "legacy"
LANGGRAPH = "langgraph"
_MODES = (LEGACY, LANGGRAPH)


def orchestration_mode() -> str:
    """读 AGENT_ORCHESTRATION（缺省 langgraph）；非法值按 legacy 保守兜底并告警。"""
    raw = (os.environ.get("AGENT_ORCHESTRATION") or "").strip().lower()
    if not raw:
        return LANGGRAPH
    if raw in _MODES:
        return raw
    import logging
    log = logging.getLogger("agent_graph")
    log.warning("AGENT_ORCHESTRATION=%r 非法（须为 %s），按 legacy 处理", raw, "/".join(_MODES))
    return LEGACY
