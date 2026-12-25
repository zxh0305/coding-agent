"""回合状态图（P1 LangGraph 迁移 · M1 节点实现）。

设计文档：docs/langgraph-migration-plan-2026-12.md。四条架构决策：
①循环骨架变图、器官保留——本模块只做调度，节点委托 Agent 的段方法
（_seg_round_head/_seg_request/_seg_digest/_seg_tools，见 agent.py），
器官一行不改；②粗粒度节点，内部循环留在段里；③状态面只有游标+路由
（state.py），大载荷挂 agent 属性；④同步图跑现有回合线程，事件经
收集器按序转发，事件契约零变化。

节点 → 段的对应：
    prepare  → _seg_round_head（取消 → wrap_up / 正常 → request）
    request  → _seg_request（固定 → digest）
    digest   → _seg_digest（"return"→done / "continue"→prepare / "tools"→tools）
    tools    → _seg_tools（"continue"→prepare / "break"→wrap_up）
    wrap_up  → 循环外收尾（取消 → 停止收尾；跑满 → wrap_up_round）→ done

M2 待落地：SqliteSaver checkpointer + 权限 interrupt（execute_tools 段内
闸门命中 ask 时暂停整图，Command(resume=decision) 续跑）。
"""

from __future__ import annotations

import queue
import threading
import time

from langgraph.graph import END, START, StateGraph

from agent_graph.state import CHECKPOINT_VERSION, CURSOR_KEYS, TurnGraphState


class _EventSink:
    """节点线程 → 消费者线程的事件通道（FIFO）。

    为什么是队列而不是"节点完成后再排空缓冲"：权限等待会阻塞在节点**内部**
    （闸门 wait），permission_request / tool_call 事件必须在该节点完成之前就
    到达前端（权限卡是必须看到的交互件）——按节点粒度转发会让 UI 在等待
    期间饿死（实测：卡不出现、过程显示"正在思考·0 步"）。队列按 yield 时序
    实时转发，None 哨兵收尾，异常对象作为队列项转发给消费者重抛。
    """

    def __init__(self):
        self.q: queue.Queue = queue.Queue()

    def append(self, ev) -> None:      # 段收集器的写入口（保持 append 形态）
        self.q.put(ev)

    def close(self) -> None:
        self.q.put(None)


def _collect(agent, gen):
    """驱动段生成器：事件写入 sink 队列，返回段的生成器返回值（动作）。"""
    ret = None
    try:
        while True:
            ev = next(gen)
            agent._event_collector.append(ev)
    except StopIteration as stop:
        ret = stop.value
    return ret


def _sync_in(state: TurnGraphState, agent) -> None:
    """状态游标 → agent._loop（M1 单次运行里是恒等回写；M2 断点恢复时
    这一步就是"从 checkpoint 恢复游标"）。"""
    lp = agent._loop
    for key in CURSOR_KEYS:
        if state.get(key) is not None:
            lp[key] = state[key]


def _sync_out(agent, route: str) -> dict:
    """agent._loop → 状态更新（游标面 + 路由）。"""
    out = {key: agent._loop[key] for key in CURSOR_KEYS}
    out["checkpoint_version"] = CHECKPOINT_VERSION
    out["route"] = route
    return out


def build_turn_graph(agent):
    """装配单回合的图（节点闭包绑定本回合的 agent；M2 起在此挂 checkpointer）。"""

    def node_prepare(state: TurnGraphState) -> dict:
        _sync_in(state, agent)
        # legacy 循环骨架的轮次自增在图路径由 prepare 节点承担（循环头 = 每次进入 prepare）
        agent._loop["round_no"] += 1
        ret = _collect(agent, agent._seg_round_head(
            agent._loop["round_no"], agent._turn_usage, agent._turn_metrics))
        return _sync_out(agent, "wrap_up" if ret == "break" else "request")

    def node_request(state: TurnGraphState) -> dict:
        _sync_in(state, agent)
        assistant_msg = _collect(agent, agent._seg_request(
            agent._loop["round_no"], agent._turn_usage, agent._turn_metrics))
        agent._pending_msg = assistant_msg  # 大载荷挂 agent，不进 state（决策三）
        return _sync_out(agent, "digest")

    def node_digest(state: TurnGraphState) -> dict:
        _sync_in(state, agent)
        action = _collect(agent, agent._seg_digest(
            agent._loop["round_no"], agent._pending_msg, agent._turn_usage, agent._turn_metrics))
        route = {"return": "done", "continue": "prepare", "tools": "tools"}.get(action, "done")
        return _sync_out(agent, route)

    def node_tools(state: TurnGraphState) -> dict:
        _sync_in(state, agent)
        action = _collect(agent, agent._seg_tools(
            agent._loop["round_no"], agent._pending_msg, agent._turn_usage, agent._turn_metrics))
        return _sync_out(agent, "wrap_up" if action == "break" else "prepare")

    def node_wrap_up(state: TurnGraphState) -> dict:
        """循环外收尾（与 legacy _run 的循环外段同一套逻辑）：取消 → 停止收尾；
        跑满 → 注入合成指令 + 收尾轮。终态 done 事件经收集器转发。"""
        _sync_in(state, agent)
        usage_total, metrics = agent._turn_usage, agent._turn_metrics
        if agent.cancel_event.is_set():
            import logging
            logging.getLogger("agent").info("生成被用户停止（未在流式阶段截住）")
            agent._event_collector.append(
                ("done", {"answer": "（已手动停止）",
                          "elapsed_s": round(time.time() - metrics["start"], 1),
                          "usage": usage_total, "cache_hit_rate": metrics["cache_hit_rate"],
                          "context": metrics["context"],
                          "context_tokens": metrics["context_tokens"], "stopped": True}))
            return _sync_out(agent, "done")
        if agent.completion_policy is not None:
            agent.completion_policy.exhausted(agent)
            agent.history.append({"role": "system", "content": agent.completion_policy.summary_text()})
        if agent.input_controller is not None:
            while not agent.input_controller.commit():
                if agent.cancel_event.is_set():
                    for ev in agent._tail_stopped(None, usage_total, metrics):
                        agent._event_collector.append(ev)
                    return _sync_out(agent, "done")
                for ev in agent._apply_turn_inputs():
                    agent._event_collector.append(ev)
        for ev in agent._wrap_up_round(usage_total, metrics, effective_max=agent._loop["soft_limit"]):
            agent._event_collector.append(ev)
        return _sync_out(agent, "done")

    g = StateGraph(TurnGraphState)
    g.add_node("prepare", node_prepare)
    g.add_node("request", node_request)
    g.add_node("digest", node_digest)
    g.add_node("tools", node_tools)
    g.add_node("wrap_up", node_wrap_up)
    g.add_edge(START, "prepare")
    g.add_edge("prepare", "request")
    g.add_edge("request", "digest")
    g.add_conditional_edges("digest", lambda s: s["route"],
                            {"prepare": "prepare", "tools": "tools", "done": END})
    g.add_conditional_edges("tools", lambda s: s["route"],
                            {"prepare": "prepare", "wrap_up": "wrap_up"})
    g.add_edge("wrap_up", END)
    return g.compile()


def run_turn_graph(agent, user_input: str, user_message: dict | None):
    """回合事件流的图入口（Agent._turn_events 调用；yield 事件契约不变）。

    图跑在专用线程（graph.stream 驱动节点），事件经 _EventSink 队列**实时**
    转发给本生成器的消费者——权限等待阻塞在节点内部时，permission_request
    / tool_call 已先一步到达前端（按节点粒度缓冲会让 UI 在等待期间饿死，
    实测教训）。异常经队列转发到消费者线程重抛，语义与 legacy 一致。
    M2 落地点：compile 时挂 SqliteSaver；权限 interrupt 从 tools 段内抛出，
    这里以 Command(resume=decision) 续跑。
    """
    sink = _EventSink()
    agent._event_collector = sink
    # 回合级初始化与 legacy 同一段方法：历史/记忆快照/提醒状态/游标一次就位
    agent._turn_usage, agent._turn_metrics = agent._seg_turn_setup(user_input, user_message)
    agent._pending_msg = None

    state: TurnGraphState = {key: agent._loop[key] for key in CURSOR_KEYS}
    state["route"] = "prepare"
    graph = build_turn_graph(agent)
    config = {"configurable": {"thread_id": agent.ctx.session_id or "turn"}}

    def _drive():
        try:
            for _ in graph.stream(state, config=config):
                pass  # 事件不经 stream 返回（实时性走队列）
        except BaseException as exc:      # 段内异常（剧本耗尽/网络错误…）转发给消费者
            sink.q.put(exc)
        finally:
            sink.close()                  # None 哨兵：FIFO 保证在所有事件之后

    threading.Thread(target=_drive, name="agent-graph", daemon=True).start()
    while True:
        item = sink.q.get()
        if item is None:
            break
        if isinstance(item, BaseException):
            raise item
        yield item
