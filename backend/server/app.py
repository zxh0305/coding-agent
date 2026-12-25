"""FastAPI 异步服务壳（v2 底座）。

职责：
1. 提供异步 REST + SSE（内置 30ms 同 mid delta 合批）+ WebSocket 真 PTY；
2. 启动生命周期自动将 v2 事件库里未终结的 running 回合归一化为 interrupted；
3. 双轨托管静态前端：优先托管 web/dist（M2+ React 新前端），未构建时回退 frontend/。
"""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator

from fastapi import FastAPI, HTTPException, Query, WebSocket
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from server.db_v2 import EventStoreV2
from server.pty_ws import handle_pty_websocket

ROOT_DIR = Path(__file__).resolve().parents[2]
WEB_DIST_DIR = ROOT_DIR / "web" / "dist"
LEGACY_FRONTEND_DIR = ROOT_DIR / "frontend"


def coalesce_deltas(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """合并相邻同 (type, mid) 的流式 delta（参照 ZCode 30ms coalesceConversationDeltas）。

    保证非 delta 事件顺序与边界完全不变，仅把连续的 answer_delta / reasoning_delta
    压缩成单帧，显著降低前端帧刷与重排次数。
    """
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


def create_app(db_path: Path | None = None, *, workspace_root: Path | None = None) -> FastAPI:
    store = EventStoreV2(db_path or (ROOT_DIR / "data" / "agent_v2.db"))
    default_ws = workspace_root or ROOT_DIR

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        store.recover_orphaned_turns()
        yield

    app = FastAPI(title="豆沙包 Coding Agent v2", version="2.0.0", lifespan=lifespan)
    app.state.store = store
    app.state.workspace_root = default_ws

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        return {"ok": True, "engine": "fastapi", "version": "2.0.0"}

    @app.get("/api/v2/sessions")
    async def list_sessions(user_id: int = Query(1), archived: int = Query(0)) -> list[dict[str, Any]]:
        return store.list_sessions(user_id, archived=archived)

    @app.post("/api/v2/sessions")
    async def create_session(req: CreateSessionReq) -> dict[str, Any]:
        return store.create_session(req.id, req.user_id, req.title, req.workspace, req.model_id)

    @app.get("/api/v2/sessions/{sid}/events")
    async def stream_session_events(sid: str, since: int = Query(0)) -> StreamingResponse:
        """回放指定 seq 之后的事件（按 30ms 合批语义输出标准 SSE 帧）。"""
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

        return StreamingResponse(_gen(), media_type="text/event-stream; charset=utf-8",
                                 headers={"Cache-Control": "no-cache"})

    @app.websocket("/ws/terminal")
    async def ws_terminal(websocket: WebSocket, workspace: str = "", rows: int = 28, cols: int = 100):
        target = Path(workspace).expanduser() if workspace else default_ws
        if not target.exists() or not target.is_dir():
            target = default_ws
        await handle_pty_websocket(websocket, target, rows=rows, cols=cols)

    # 双轨静态托管：优先 web/dist，未构建时回退旧 frontend/
    static_root = WEB_DIST_DIR if (WEB_DIST_DIR / "index.html").exists() else LEGACY_FRONTEND_DIR
    if static_root.exists():
        @app.get("/")
        async def index_page():
            idx = static_root / "index.html"
            if not idx.exists():
                raise HTTPException(404, "index.html not found")
            return FileResponse(idx)

        app.mount("/", StaticFiles(directory=str(static_root)), name="static")

    return app
