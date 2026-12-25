"""LangGraph 编排适配层（P1 迁移 · 见 docs/langgraph-migration-plan-2026-12.md）。

对外只有两个入口：
  * orchestration.orchestration_mode() —— AGENT_ORCHESTRATION 开关；
  * graph.run_turn_graph(agent, ...)   —— 回合事件流的图路径（M1 落地）。

本包不得 import app/routes（分层红线同 services，test_architecture 会拦）；
对 agent.py 的依赖方向是 graph → Agent 器官方法，单向。
"""
