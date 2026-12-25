"""FastAPI 异步服务（主运行时 · 第一层改造：传输与运行时）。

职责
----
1. 进程入口：uvicorn 单 worker、单 event loop（run.py 启动）；
2. 所有 /api/* 由本进程直接承载：
   * SSE（GET /api/sessions/<sid>/events）走原生 async（server/sse.py）；
   * POST /api/terminal 的流式分支走流式 shim（边跑边推 chunk）；
   * 其余 /api/* 由 LegacyShim 适配器在进程内调用既有 routes/* mixin
     （anyio.to_thread，不阻塞事件循环）——**不再经环回端口**、不再有第二层 HTTP；
3. 鉴权 / 请求体上限 / 错误 JSON / Cache-Control 与 legacy Handler 逐条对齐；
4. 静态托管 frontend/（/v2 仍挂 web/dist 实验前端）；
5. v2 事件库 + WebSocket 真 PTY 保留（/api/v2/*、/ws/terminal）。

与旧版（v2 壳）的区别：旧版在进程内起一个 ThreadingHTTPServer 环回端口、用 httpx
把 /api/* 透传过去——SSE 上游仍是「每连接一线程」，还多一跳代理。这里把环回彻底
拆掉，FastAPI 直接跑业务。
"""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator, Callable

import anyio
from fastapi import FastAPI, Query, Request, Response, WebSocket
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.datastructures import Headers
from fastapi.exception_handlers import http_exception_handler
from starlette.exceptions import HTTPException as StarletteHTTPException

from server.db_v2 import EventStoreV2
from server.legacy_shim import LegacyShim, StreamWriter
from server.pty_ws import handle_pty_websocket
from server.sse import handle_session_events

ROOT_DIR = Path(__file__).resolve().parents[2]
BACKEND_DIR = ROOT_DIR / "backend"
WEB_DIST_DIR = ROOT_DIR / "web" / "dist"
LEGACY_FRONTEND_DIR = ROOT_DIR / "frontend"

# 请求体上限：与 legacy 的 MAX_BODY_BYTES 同源（routes/base.py 判、dispatch 回 413）
from services.messages import MAX_BODY_BYTES  # noqa: E402
from routes.base import body_too_large_payload  # noqa: E402


def coalesce_deltas(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """合并相邻同 (type, mid) 的流式 delta（参照 ZCode 30ms coalesceConversationDeltas）。"""
    out: list[dict[str, Any]] = []
    for ev in events:
        et = ev.get("type")
        if (
            et in ("answer_delta", "reasoning_delta")
            and out
            and out[-1].get("type") == et
            and out[-1].get("mid") == ev.get("mid")
        ):
            merged = dict(out[-1])
            merged["delta"] = str(merged.get("delta") or "") + str(ev.get("delta") or "")
            if "seq" in ev:
                merged["seq"] = ev["seq"]
            out[-1] = merged
        else:
            out.append(dict(ev))
    return out


class CreateSessionReq(BaseModel):
    id: str
    user_id: int = 1
    title: str = ""
    workspace: str = ""
    model_id: str | None = None


# ---------------------------------------------------------------------------
# 纯 ASGI 中间件（不用 BaseHTTPMiddleware：那会缓冲 SSE 流）
# ---------------------------------------------------------------------------

class _BodyLimitMiddleware:
    """请求体超 MAX_BODY_BYTES 在进业务前就回 413（同 legacy 文案与 code）。

    为什么在 ASGI 层先拦：legacy 的 _body() 是在 Handler 里判的，等走到那儿
    body 已经被读进内存了。这里按 Content-Length 提前拒，13MB 的日志包不会
    先被完整读进来。
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and str(scope.get("path", "")).startswith("/api/"):
            cl = Headers(scope=scope).get("content-length")
            if cl is not None:
                try:
                    length = int(cl)
                except ValueError:
                    length = 0
                if length > MAX_BODY_BYTES:
                    resp = JSONResponse(body_too_large_payload(length), status_code=413)
                    await resp(scope, receive, send)
                    return
        await self.app(scope, receive, send)


class _NoCacheMiddleware:
    """没显式声明 Cache-Control 的响应一律补 no-cache, must-revalidate。

    对齐 HandlerBase.end_headers 的既有行为（新 index.html 配旧 app.js 的
    版本错配教训）；SSE 等自己发过 Cache-Control 的不覆盖。
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def send_wrapper(message):
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                if not any(k.lower() == b"cache-control" for k, _ in headers):
                    headers.append((b"cache-control", b"no-cache, must-revalidate"))
                    message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_wrapper)


# ---------------------------------------------------------------------------
# shim 调用：进程内驱动 legacy Handler
# ---------------------------------------------------------------------------

_HOP_BY_HOP = {"content-length", "connection", "transfer-encoding", "keep-alive"}


def _response_from_shim(status: int, resp_headers: list[tuple[str, str]],
                        content: bytes) -> Response:
    hdrs: dict[str, str] = {}
    for k, v in resp_headers:
        if k.lower() in _HOP_BY_HOP:
            continue
        hdrs[k] = v
    return Response(content=content, status_code=status, headers=hdrs)


async def _run_legacy(request: Request, path_with_query: str) -> Response:
    """在事件循环外（线程池）跑 legacy 分发链，把结果组装成 Starlette Response。"""
    body = await request.body()
    shim = LegacyShim(request.method, path_with_query, request.headers, body)
    await anyio.to_thread.run_sync(shim.run)
    status, resp_headers, content = shim.result()
    return _response_from_shim(status, resp_headers, content)


# 流式 shim 的后台线程任务：持有引用防被 GC（asyncio 只弱引用 task）
_BG_TASKS: set = set()


async def _run_legacy_streaming(request: Request, path_with_query: str) -> Response:
    """POST /api/terminal 的流式分支：边跑边把 wfile.write 的字节推给客户端。

    legacy 的 _terminal_stream 往 self.wfile.write + flush 增量写；若走缓冲
    shim 会等命令跑完才一次性返回（终端进度条/长输出全变"卡住"）。这里把
    wfile 换成 StreamWriter（写进 asyncio.Queue），响应等 end_headers 就绪后
    以 StreamingResponse 逐块吐。
    """
    loop = asyncio.get_running_loop()
    q: asyncio.Queue = asyncio.Queue()
    ready = asyncio.Event()
    body = await request.body()

    def _put(data: bytes) -> None:
        loop.call_soon_threadsafe(q.put_nowait, data)

    def _ready() -> None:
        loop.call_soon_threadsafe(ready.set)

    def _finish() -> None:
        ready.set()
        q.put_nowait(None)

    shim = LegacyShim(request.method, path_with_query, request.headers, body,
                      writer=StreamWriter(_put), on_headers=_ready)

    def _run() -> None:
        try:
            shim.run()
        finally:
            loop.call_soon_threadsafe(_finish)

    task = asyncio.create_task(asyncio.to_thread(_run))
    _BG_TASKS.add(task)
    task.add_done_callback(_BG_TASKS.discard)

    await ready.wait()
    status, resp_headers, _ = shim.result()
    hdrs: dict[str, str] = {}
    ctype = ""
    for k, v in resp_headers:
        lk = k.lower()
        if lk in _HOP_BY_HOP:
            continue
        if lk == "content-type":
            ctype = v
        hdrs[k] = v

    if ctype.startswith("text/event-stream"):
        async def _gen() -> AsyncIterator[bytes]:
            while True:
                chunk = await q.get()
                if chunk is None:
                    break
                yield chunk

        return StreamingResponse(_gen(), status_code=status, headers=hdrs)

    # 非流式分支（_json）：把已写出的字节收齐后按普通响应返回
    chunks: list[bytes] = []
    while True:
        chunk = await q.get()
        if chunk is None:
            break
        chunks.append(chunk)
    return Response(content=b"".join(chunks), status_code=status, headers=hdrs)


def create_app(
    db_path: Path | None = None,
    *,
    workspace_root: Path | None = None,
) -> FastAPI:
    store = EventStoreV2(db_path or (ROOT_DIR / "data" / "agent_v2.db"))
    default_ws = workspace_root or ROOT_DIR

    @asynccontextmanager
    async def lifespan(app_inst: FastAPI):
        store.recover_orphaned_turns()
        yield

    app = FastAPI(title="豆沙包 Coding Agent", version="3.0.0", lifespan=lifespan)
    app.state.store = store
    app.state.workspace_root = default_ws

    app.add_middleware(_BodyLimitMiddleware)
    app.add_middleware(_NoCacheMiddleware)

    @app.exception_handler(StarletteHTTPException)
    async def _http_exception_handler(request: Request, exc: StarletteHTTPException):
        """API 路径的框架级错误（404/405/413…）统一成 {error, code} JSON。

        前端按 res.json().error 取文案：FastAPI 默认的 {"detail": ...} 会让
        前端拿到 undefined，只剩一句笼统的"请求失败"（dispatch.py 的 405
        注释里记过同类教训）。非 /api/ 路径保持框架默认（静态资源）。
        """
        if request.url.path.startswith("/api/"):
            if exc.status_code == 405:
                payload = {"error": f"该接口不支持 {request.method} 方法",
                           "code": "method_not_allowed"}
            elif exc.status_code == 404:
                payload = {"error": "未知接口", "code": "not_found"}
            elif exc.status_code == 413:
                payload = body_too_large_payload(0)
            else:
                payload = {"error": str(exc.detail) if exc.detail else "请求失败"}
            return JSONResponse(payload, status_code=exc.status_code)
        return await http_exception_handler(request, exc)

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        return {
            "ok": True,
            "engine": "fastapi",
            "version": "3.0.0",
            "frontend": "react-v2" if (WEB_DIST_DIR / "index.html").exists() else "legacy",
        }

    @app.get("/api/v2/sessions")
    async def list_sessions(user_id: int = Query(1), archived: int = Query(0)) -> list[dict[str, Any]]:
        return store.list_sessions(user_id, archived=archived)

    @app.post("/api/v2/sessions")
    async def create_session(req: CreateSessionReq) -> dict[str, Any]:
        return store.create_session(req.id, req.user_id, req.title, req.workspace, req.model_id)

    @app.get("/api/v2/sessions/{sid}/events")
    async def stream_session_events(sid: str, since: int = Query(0)) -> StreamingResponse:
        raw = store.list_events(sid, since_seq=since)
        flat = [{"seq": e["seq"], "turn_id": e["turn_id"], "type": e["type"], **e["payload"]} for e in raw]
        coalesced = coalesce_deltas(flat)

        async def _gen() -> AsyncIterator[str]:
            for item in coalesced:
                seq = item.get("seq")
                if seq is not None:
                    yield f"id: {seq}\ndata: {json.dumps(item, ensure_ascii=False)}\n\n"
                else:
                    yield f"data: {json.dumps(item, ensure_ascii=False)}\n\n"
            yield f"data: {json.dumps({'type': 'caught_up', 'seq': raw[-1]['seq'] if raw else since}, ensure_ascii=False)}\n\n"
            await asyncio.sleep(0)

        return StreamingResponse(
            _gen(),
            media_type="text/event-stream; charset=utf-8",
            headers={"Cache-Control": "no-cache"},
        )

    @app.websocket("/ws/terminal")
    async def ws_terminal(websocket: WebSocket, workspace: str = "", rows: int = 28, cols: int = 100):
        target = Path(workspace).expanduser() if workspace else default_ws
        if not target.exists() or not target.is_dir():
            target = default_ws
        await handle_pty_websocket(websocket, target, rows=rows, cols=cols)

    @app.websocket("/ws/browser/{sid}")
    async def ws_browser(websocket: WebSocket, sid: str, token: str = Query("")):
        from server.browser_ws import handle_browser_websocket
        await handle_browser_websocket(websocket, sid, token=token)

    # ---- 原生 async SSE（不走 shim）----
    @app.get("/api/sessions/{sid}/events")
    async def session_events(sid: str, request: Request):
        return await handle_session_events(sid, request)

    # ---- 流式 shim：/api/terminal（边跑边推 chunk）----
    @app.post("/api/terminal")
    async def terminal_stream(request: Request):
        return await _run_legacy_streaming(request, "/api/terminal")

    # ---- 热路径原生化（Step 4）：下载与高频 JSON 不再过 shim ----
    # 必须在 catch-all 之前注册（FastAPI 按注册顺序匹配）；每条路由都有
    # legacy diff 测试守护（tests/test_native_hotpath.py）。
    from server.native import install_native_routes
    install_native_routes(app)

    # ---- 其余全量 /api/* 由 LegacyShim 在进程内驱动既有 routes/* ----
    @app.api_route(
        "/api/{path:path}",
        methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"],
    )
    async def legacy_api(path: str, request: Request):
        raw_path = str(request.url.path)
        if request.url.query:
            raw_path = f"{raw_path}?{request.url.query}"
        return await _run_legacy(request, raw_path)

    # 默认托管成熟完整的 frontend/（保留全部工作流与中文 Markdown 稳定性），
    # 同时在 /v2 下挂载实验性 React 前端（web/dist），绝不让未达 100% 对等的新前端破坏日常使用。
    if (WEB_DIST_DIR / "index.html").exists():
        app.mount("/v2", StaticFiles(directory=str(WEB_DIST_DIR), html=True), name="static_v2")

    if LEGACY_FRONTEND_DIR.exists():
        @app.get("/")
        async def index_page():
            idx = LEGACY_FRONTEND_DIR / "index.html"
            if not idx.exists():
                raise StarletteHTTPException(status_code=404, detail="index.html not found")
            return FileResponse(idx)

        app.mount("/", StaticFiles(directory=str(LEGACY_FRONTEND_DIR)), name="static")

    return app
