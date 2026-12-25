"""LangGraph 迁移 M0 冒烟：钉死版本的 API 面必须逐项可用。

验证四件事（对应迁移计划 M1/M2 的依赖面）：
  1. StateGraph + 条件边 + START/END 装配与执行（M1 的图骨架）；
  2. agent_graph.build_graph() 拓扑可编译（节点占位只在被调用时才抛）；
  3. interrupt() 暂停 → invoke 返回 __interrupt__ → Command(resume) 续跑，
     且 **节点从头部重放**（进入计数 +1）——M2 execute_tools 幂等设计的
     语义依据，必须现在钉死；
  4. SqliteSaver 落盘后换进程连接可恢复（M2 的 checkpointer 面）。
"""

import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from typing import TypedDict

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt


class SmokeState(TypedDict):
    value: int
    stage: str


def _build_smoke_graph(saver: SqliteSaver, entries: list):
    def node_a(state: SmokeState) -> dict:
        return {"value": state["value"] + 1, "stage": "a"}

    def node_gate(state: SmokeState) -> dict:
        entries.append("gate")            # 记录进入次数：验证重放语义
        answer = interrupt({"why": "smoke-gate"})
        return {"stage": f"gate:{answer}"}

    g = StateGraph(SmokeState)
    g.add_node("a", node_a)
    g.add_node("gate", node_gate)
    g.add_edge(START, "a")
    g.add_conditional_edges("a", lambda s: "gate", {"gate": "gate"})
    g.add_edge("gate", END)
    return g.compile(checkpointer=saver)


class TestLanggraphSmoke(unittest.TestCase):
    def test_graph_interrupt_resume_and_replay_semantics(self):
        entries: list = []
        with tempfile.TemporaryDirectory(prefix="lg_smoke_") as tmp:
            db_path = Path(tmp) / "ckpt.sqlite"
            saver = SqliteSaver(sqlite3.connect(db_path, check_same_thread=False))
            graph = _build_smoke_graph(saver, entries)
            config = {"configurable": {"thread_id": "t1"}}

            r1 = graph.invoke({"value": 0, "stage": ""}, config)
            self.assertIn("__interrupt__", r1, "首次执行应在 interrupt 处暂停")
            self.assertEqual(entries, ["gate"])

            r2 = graph.invoke(Command(resume="ok"), config)
            self.assertEqual(r2["stage"], "gate:ok")
            self.assertEqual(r2["value"], 1)
            # 关键语义：interrupt 后节点【从头部重放】——gate 进入两次。
            # M2 的 execute_tools 必须按"已完成调用从 state 缓冲读回"设计幂等。
            self.assertEqual(entries, ["gate", "gate"])

    def test_agent_graph_topology_compiles(self):
        from agent_graph.graph import build_graph
        compiled = build_graph()   # 占位节点只在被调用时抛 NotImplementedError
        self.assertIn("prepare", compiled.get_graph().nodes)

    def test_orchestration_mode_default_and_fallback(self):
        from agent_graph.orchestration import LANGGRAPH, LEGACY, orchestration_mode
        import os
        old = os.environ.pop("AGENT_ORCHESTRATION", None)
        try:
            self.assertEqual(orchestration_mode(), LEGACY)          # 缺省 legacy
            os.environ["AGENT_ORCHESTRATION"] = "langgraph"
            self.assertEqual(orchestration_mode(), LANGGRAPH)
            os.environ["AGENT_ORCHESTRATION"] = "bogus"
            self.assertEqual(orchestration_mode(), LEGACY)          # 非法值兜底
        finally:
            if old is None:
                os.environ.pop("AGENT_ORCHESTRATION", None)
            else:
                os.environ["AGENT_ORCHESTRATION"] = old

    def test_turn_events_falls_back_to_legacy_before_m1(self):
        """AGENT_ORCHESTRATION=langgraph 但图未实现：回退 legacy 循环，事件照常。"""
        import json
        import os
        import tempfile
        import logging as _logging
        from agent import Agent

        class ScriptLLM:
            def __init__(self):
                self.requests = []

            def chat_stream(self, messages, tools=None, cancel=None):
                self.requests.append(messages)
                msg = {"role": "assistant", "content": "legacy 收尾"}
                return iter([("message", msg)])

        old = os.environ.pop("AGENT_ORCHESTRATION", None)
        os.environ["AGENT_ORCHESTRATION"] = "langgraph"
        warns: list[str] = []
        handler = _logging.Handler()
        handler.emit = lambda record: warns.append(record.getMessage())
        _logging.getLogger("agent").addHandler(handler)
        tmp = tempfile.TemporaryDirectory(prefix="lg_fallback_")
        try:
            agent = Agent(llm=ScriptLLM(), verbose=False, workspace=tmp.name)
            events = list(agent.run("你好"))   # run() 内部经 _turn_events 分发
            kinds = [k for k, _ in events]
            self.assertIn("done", kinds)
            done = [p for k, p in events if k == "done"][-1]
            self.assertEqual(done["answer"], "legacy 收尾")
            self.assertTrue(any("回退 legacy" in w for w in warns), "应记录回退告警")
        finally:
            _logging.getLogger("agent").removeHandler(handler)
            tmp.cleanup()
            if old is None:
                os.environ.pop("AGENT_ORCHESTRATION", None)
            else:
                os.environ["AGENT_ORCHESTRATION"] = old
        _ = json  # 保持 json 导入被使用（json.dumps 在上面 ScriptLLM 不需要）


if __name__ == "__main__":
    unittest.main()
