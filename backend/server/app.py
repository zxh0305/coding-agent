"""FastAPI 异步服务壳（v2 底座 + 全量业务路由桥接）。

职责：
1. 提供异步 REST + SSE（内置 30ms 同 mid delta 合批）+ WebSocket 真 PTY；
2. 启动生命周期自动将 v2 事件库里未终结的 running 回合归一化为 interrupted；
3. 可选在进程内拉起临时环回端口承载既有全量 /api/* 业务（鉴权/会话/模型/Git/文件/记忆/数据库），
   由 FastAPI 异步无缓冲透传（包括 SSE 实时事件流），实现零回退平滑切换；
4. 双轨托管静态前端：优先托管 web/dist（React 19 新前端），未构建时回退 frontend/。
"""

from __future__ import annotations

import asyncio
import json
import sys
import threading
from contextlib import asynccontextmanager
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any, AsyncIterator

import httpx
from fastapi import FastAPI, HTTPException, Query, Request, Response, WebSocket
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from server.db_v2 import EventStoreV2
from server.pty_ws import handle_pty_websocket

ROOT_DIR = Path(__file__).resolve().parents[2]
BACKEND_DIR = ROOT_DIR / "backend"
WEB_DIST_DIR = ROOT_DIR / "web" / "dist"
LEGACY_FRONTEND_DIR = ROOT_DIR / "frontend"

_HOP_BY_HOP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade", "host", "content-length",
}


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


def _start_legacy_loopback() -> tuple[ThreadingHTTPServer, str]:
    """在 127.0.0.1 随机空端口启动既有业务 Handler，供 FastAPI 进程内异步桥接。"""
    if str(BACKEND_DIR) not in sys.path:
        sys.path.insert(0, str(BACKEND_DIR))
    import app as legacy_app  # type: ignore
    import db  # type: ignore
    from logger import setup_logging  # type: ignore

    db.init_db()
    setup_logging(console=False)
    srv = ThreadingHTTPServer(("127.0.0.1", 0), legacy_app.Handler)
    srv.daemon_threads = True
    srv.request_queue_size = 256
    srv.block_on_close = False
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, name="legacy-api-loopback", daemon=True)
    t.start()
    return srv, f"http://127.0.0.1:{port}"


def create_app(
    db_path: Path | None = None,
    *,
    workspace_root: Path | None = None,
    enable_legacy_bridge: bool = False,
) -> FastAPI:
    store = EventStoreV2(db_path or (ROOT_DIR / "data" / "agent_v2.db"))
    default_ws = workspace_root or ROOT_DIR

    @asynccontextmanager
    async def lifespan(app_inst: FastAPI):
        store.recover_orphaned_turns()
        legacy_srv: ThreadingHTTPServer | None = None
        http_client: httpx.AsyncClient | None = None
        if enable_legacy_bridge:
            legacy_srv, base_url = _start_legacy_loopback()
            http_client = httpx.AsyncClient(base_url=base_url, timeout=None, trust_env=False)
            app_inst.state.legacy_base_url = base_url
            app_inst.state.http_client = http_client
        try:
            yield
        finally:
            if http_client is not None:
                await http_client.aclose()
            if legacy_srv is not None:
                legacy_srv.shutdown()
                legacy_srv.server_close()

    app = FastAPI(title="豆沙包 Coding Agent v2", version="2.0.0", lifespan=lifespan)
    app.state.store = store
    app.state.workspace_root = default_ws
    app.state.http_client = None

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        return {
            "ok": True,
            "engine": "fastapi",
            "version": "2.0.0",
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

    # 全量业务 /api/* 异步透传（支持普通 JSON 与 SSE 实时流）
    @app.api_route("/api/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"])
    async def proxy_legacy_api(path: str, request: Request):
        client: httpx.AsyncClient | None = app.state.http_client
        if client is None:
            raise HTTPException(404, f"/api/{path} not available (legacy bridge disabled)")

        target_url = f"/api/{path}"
        if request.url.query:
            target_url = f"{target_url}?{request.url.query}"

        req_headers = {
            k: v for k, v in request.headers.items() if k.lower() not in _HOP_BY_HOP
        }
        body = await request.body()

        is_sse = path.endswith("/events") or request.headers.get("accept", "").startswith("text/event-stream")
        if is_sse:
            upstream_req = client.build_request(
                request.method, target_url, headers=req_headers, content=body
            )
            upstream_resp = await client.send(upstream_req, stream=True)

            async def _stream_sse():
                try:
                    async for chunk in upstream_resp.aiter_bytes():
                        if chunk:
                            yield chunk
                finally:
                    await upstream_resp.aclose()

            resp_headers = {
                k: v for k, v in upstream_resp.headers.items() if k.lower() not in _HOP_BY_HOP
            }
            return StreamingResponse(
                _stream_sse(),
                status_code=upstream_resp.status_code,
                headers=resp_headers,
                media_type=upstream_resp.headers.get("content-type", "text/event-stream; charset=utf-8"),
            )

        upstream = await client.request(
            request.method, target_url, headers=req_headers, content=body
        )
        resp_headers = {
            k: v for k, v in upstream.headers.items() if k.lower() not in _HOP_BY_HOP
        }
        return Response(
            content=upstream.content,
            status_code=upstream.status_code,
            headers=resp_headers,
            media_type=upstream.headers.get("content-type"),
        )

    # 默认托管成熟完整的 frontend/（保留全部工作流与中文 Markdown 稳定性），
    # 同时在 /v2 下挂载实验性 React 前端（web/dist），绝不让未达 100% 对等的新前端破坏日常使用。
    if (WEB_DIST_DIR / "index.html").exists():
        app.mount("/v2", StaticFiles(directory=str(WEB_DIST_DIR), html=True), name="static_v2")

    if LEGACY_FRONTEND_DIR.exists():
        @app.get("/")
        async def index_page():
            idx = LEGACY_FRONTEND_DIR / "index.html"
            if not idx.exists():
                raise HTTPException(404, "index.html not found")
            return FileResponse(idx)

        app.mount("/", StaticFiles(directory=str(LEGACY_FRONTEND_DIR)), name="static")

    return app
