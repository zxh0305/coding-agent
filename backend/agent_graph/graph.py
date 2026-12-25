"""回合状态图（P1 LangGraph 迁移 · 骨架 M0 / 节点 M1 / checkpoint+interrupt M2）。

设计文档：docs/langgraph-migration-plan-2026-12.md。四条架构决策在那里，
这里只落结构：

  决策一  循环骨架变图、器官保留 —— 本模块只做调度，节点内部委托既有
          Agent 方法（_consume_stream/_execute_tool_calls/_maybe_compact/
          _wrap_up_round/_tail_*），agent.py 的器官一行不改；
  决策二  粗粒度 5 节点，退避重试/溢出恢复等内部循环留在 request 节点里；
  决策三  状态面见 state.py（游标面进 checkpointer，history 走库重建）；
  决策四  同步图跑现有回合线程（graph.stream），delta 由节点内同步生成器
          直推 SessionEvents，provider 层与事件契约零改动。

M0 范围：拓扑与节点占位（NotImplementedError），AGENT_ORCHESTRATION=
langgraph 时由 Agent._turn_events 触发、M1 落地前自动回退 legacy 循环。
"""

from __future__ import annotations

from langgraph.graph import END, START, StateGraph

from agent_graph.state import TurnGraphState


def _require_m1(node: str):
    raise NotImplementedError(f"agent_graph 节点 {node!r} 未实现（M1 落地）")


# ---------------------------------------------------------------------------
# 节点占位：签名与委托目标在 M1 落地，先钉拓扑
# ---------------------------------------------------------------------------

def node_prepare(state: TurnGraphState) -> dict:
    """轮首：_apply_turn_inputs（steer/补充注入）+ 取消检查 + in-loop 压缩判断。"""
    _require_m1("prepare")


def node_request(state: TurnGraphState) -> dict:
    """组装 messages → 消费 chat_stream（退避重试/溢出恢复/截断恢复的内部
    循环留在本节点内）；delta 直推事件总线，产出 assistant_msg 进 state。"""
    _require_m1("request")


def route_after_request(state: TurnGraphState) -> str:
    """条件边（纯函数）：cancel→stopping；无 tool_calls→answer/feedback；
    有 tool_calls→tools。legacy while 的 9 个出口逐一勾稽，一个不能少。"""
    _require_m1("route")


def node_execute_tools(state: TurnGraphState) -> dict:
    """_execute_tool_calls（权限闸门 M2 起 interrupt 化）+ _maybe_remind
    + 软限续轮判断（下一轮 or 交收尾）。入口必须幂等：已完成调用从
    state.tool_records 读回，防 interrupt 重放导致工具重复执行。"""
    _require_m1("execute_tools")


def route_after_tools(state: TurnGraphState) -> str:
    """软限续轮 → prepare；无可续 → wrap_up。"""
    _require_m1("route_after_tools")


def node_wrap_up(state: TurnGraphState) -> dict:
    """_wrap_up_round → _tail_answer（tools=None 的收尾轮）。"""
    _require_m1("wrap_up")


def node_stopping(state: TurnGraphState) -> dict:
    """停止收尾：_tail_stopped（半截文字直接作答 + 状态机 CANCELLING→DONE）。"""
    _require_m1("stopping")


def build_graph():
    """装配五节点回合图（M1 前各节点均为占位）。"""
    g = StateGraph(TurnGraphState)
    g.add_node("prepare", node_prepare)
    g.add_node("request", node_request)
    g.add_node("tools", node_execute_tools)
    g.add_node("wrap_up", node_wrap_up)
    g.add_node("stopping", node_stopping)
    g.add_edge(START, "prepare")
    g.add_edge("prepare", "request")
    g.add_conditional_edges("request", route_after_request,
                            {"prepare": "prepare", "tools": "tools",
                             "wrap_up": "wrap_up", "stopping": "stopping",
                             "answer": END, "error": END})
    g.add_conditional_edges("tools", route_after_tools,
                            {"prepare": "prepare", "wrap_up": "wrap_up",
                             "stopping": "stopping"})
    g.add_edge("wrap_up", END)
    g.add_edge("stopping", END)
    return g.compile()


def run_turn_graph(agent, user_input: str, user_message: dict | None):
    """回合事件流的图入口（Agent._turn_events 调用；yield 事件契约不变）。

    M0：占位——调用即抛 NotImplementedError，由调用方回退 legacy 循环。
    M1：graph.stream(state, config) 逐条转发节点产出的事件。
    M2：SqliteSaver checkpointer + 权限 interrupt（Command(resume=decision)）。
    """
    _require_m1("run_turn_graph")
