# 第一层改造：传输与运行时（FastAPI + uvicorn + 原生 async SSE）

> 状态：已实施（2026-12-25）。前端、Agent 循环、事件协议、数据库、工具实现均未改动。

## 改了什么

| 文件 | 变更 |
|---|---|
| `backend/server/app.py` | 重写：删掉环回 `ThreadingHTTPServer` + httpx 透传；FastAPI 直接承载全部 `/api/*`。新增纯 ASGI 中间件（请求体上限 413、缺省 `Cache-Control` 补 no-cache）、统一 `{error, code}` 异常处理、原生 SSE 路由、`/api/terminal` 流式路由、其余 `/api/*` 走 `LegacyShim`（`anyio.to_thread`） |
| `backend/server/legacy_shim.py` | 新增：继承 `app.Handler`，只覆盖传输层（`send_response/send_header/end_headers/send_error/log_message`）把输出收进内存；`StreamWriter` 供流式端点用 |
| `backend/server/sse.py` | 新增：原生 async SSE（`GET /api/sessions/<sid>/events`），语义与 legacy 逐条对齐（先订阅后快照 / replay_plan / resync / caught_up 无 id / 15s 心跳 / Last-Event-ID 优先 / SSE_SLOTS 闸门）；可选 30ms 实时合批（`SSE_COALESCE_MS`，默认 30，设 0 关闭） |
| `backend/events.py` | 新增 `AsyncSubscriber`（asyncio.Queue + `loop.call_soon_threadsafe` 跨线程投递、满队列丢最旧、close 哨兵）与 `SessionEvents.subscribe_async()`；`publish()`/`close()` 兼容两类订阅者，seq/缓冲/replay_plan 逻辑未动 |
| `backend/server/run.py` | 新入口：`boot()` → `create_app()` → uvicorn（单 worker 硬约束）；`AGENT_TRANSPORT=legacy` 回退旧运行时 |
| `backend/app.py` | 抽出 `boot(console=True)`（旧 `main()` 的启动准备 + `resume_submissions()`），供新入口复用；旧 `main()` 保留为回退路径 |
| `start.py` | 默认入口改指 `backend/server/run.py`；`AGENT_TRANSPORT=legacy` 回退 `backend/app.py` |
| `backend/routes/base.py` / `dispatch.py` | 抽出 `body_too_large_payload()`（413 文案单点，FastAPI 中间件与 legacy dispatch 共用） |
| `backend/tests/test_fastapi_transport.py` | 新增：异步订阅者、SSE 生成器（补发/合批/caught_up/release）、shim 405 JSON、应用级 401/405/404 与 no-cache |

## 怎么运行 / 回退

```bash
python start.py 8000                 # 默认：FastAPI + uvicorn（单 worker）
AGENT_TRANSPORT=legacy python start.py 8000   # 回退旧运行时（一个版本周期后删）
SSE_COALESCE_MS=0 python start.py 8000        # 关闭 30ms 实时合批
```

## 验收结果（2026-12-25）

- 新增/相关测试：`test_fastapi_transport + test_m1_fastapi_and_pty + test_sse + test_architecture +
  test_dispatch_errors + test_sidepane + test_experiments_web + test_static_names +
  test_turn_snapshot + test_session_list` → **132 tests OK**。
- 全量后端单测：1173 tests，**2 failures 为 HEAD 既有失败**（`test_subagent.test_cancel_propagation_shared_switch`、
  `test_usage_accounting.test_subagent_stopped_halfway_still_records`，stash 后在 HEAD 上复现，与本次改动无关）。
- 冒烟：`/api/health` 200 fastapi、`/` 200、未带 token 的 events 401 JSON、`PUT /api/health` 405 JSON、静态未知路径 404。

## 已知边界 / 留给第二层

- Agent 循环仍在后台线程里跑（本层只换传输与运行时）；SSE 已不再每连接占线程。
- 非 SSE 端点仍经 `LegacyShim` 在线程池执行；大文件下载（artifact/attachment/experiments）仍被收进内存
  —— 计划中的 Step 4「热路径原生化」尚未做（`FileResponse`/`StreamingResponse` + 原生 router）。
- `/api/terminal` 的流式分支走 `StreamWriter`（线程 + asyncio.Queue），命令执行线程仍在，但不再占 HTTP 线程。
- 单 worker 是硬约束（事件总线是进程内结构）；`run.py` 显式 `workers=1`。
