"""原生 async SSE：GET /api/sessions/<sid>/events（第一层改造）。

与 legacy 的 routes/sessions.py:_handle_session_events 逐条对齐（那份注释就是规范）：

  1) 先订阅、后快照（顺序是正确性的一部分），「seq ≤ 已写最大则跳过」去重；
  2) 按 replay_plan 补发；缺口补不齐发 resync（带当前 seq 作锚点）；
  3) caught_up 不带 id（不污染 Last-Event-ID）；
  4) 实时段 15 秒无事件写心跳注释行；
  5) Last-Event-ID 头优先于 ?since= 参数；since 非整数 → 400；
  6) 带 seq 的帧才有 id: 行；
  7) 连接数上限 SSE_SLOTS 抢槽（抢不到 503），收尾必还槽。

差别只有两处（都是传输层的收益，不改协议）：
  * 连接是一个协程而不是一个 OS 线程：`await sub.get(15)` 挂在 asyncio.Queue 上；
  * 实时段可选 30ms 合批（SSE_COALESCE_MS，默认 30，设 0 关闭）：只合并相邻同
    (type, mid) 的 answer_delta / reasoning_delta，合并后 seq 取末条 —— 与
    server/app.py:coalesce_deltas 同一规则，前端本就按 mid 归并，协议兼容。
"""

from __future__ import annotations

import asyncio
import os

from fastapi import Request
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.background import BackgroundTask

import db
import events
from events import SSE_HEARTBEAT, sse_frame
from routes import busref

# 实时段合批窗口（毫秒）。0 = 关闭（退回逐条发，与 legacy 完全一致）。
def _coalesce_ms() -> int:
    raw = os.environ.get("SSE_COALESCE_MS", "30")
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return 30


HEARTBEAT_S = 15.0   # 与 legacy 的 sub.get(timeout=15) 一致
_DELTA_TYPES = ("answer_delta", "reasoning_delta")


def _json(payload: dict, status: int = 200) -> JSONResponse:
    return JSONResponse(payload, status_code=status)


def _user_from_request(request: Request, *, allow_query_token: bool):
    """复刻 HandlerBase._require_auth 的 token 解析（events 端点允许 ?token=）。"""
    header = request.headers.get("authorization") or ""
    user = None
    if header.startswith("Bearer "):
        user = db.user_for_token(header[7:].strip())
    if user is None and allow_query_token:
        tok = request.query_params.get("token") or ""
        if tok:
            user = db.user_for_token(tok)
    return user


def _merge_run(items: list[tuple[int, dict]]) -> list[tuple[int, dict]]:
    """合并相邻同 (type, mid) 的流式 delta；合并后 seq 取末条。

    不修改传入的事件 dict（它同时还在环形缓冲里被其他连接读）。
    """
    out: list[tuple[int, dict]] = []
    for seq, ev in items:
        et = ev.get("type")
        if (et in _DELTA_TYPES and out
                and out[-1][1].get("type") == et
                and out[-1][1].get("mid") == ev.get("mid")):
            prev = out[-1][1]
            merged = dict(prev)
            merged["delta"] = str(prev.get("delta") or "") + str(ev.get("delta") or "")
            out[-1] = (seq, merged)
        else:
            out.append((seq, ev))
    return out


async def _stream(sid: str, bus, sub, position, mode: str, items: list,
                  coalesce_ms: int, release):
    """SSE 生成器：补发段 → caught_up → 实时段（+ 心跳 / 合批）。"""
    loop = asyncio.get_running_loop()
    try:
        if mode == "resync":
            # 带当前 seq 作锚点：客户端刷新后以它重连，重连与刷新之间新发生
            # 的事件仍在缓冲里，可从锚点补回
            yield sse_frame(None, {"type": "resync", "seq": bus.current_seq})

        merged = _merge_run(items) if coalesce_ms > 0 else items
        # last_written 取实际写出的第一条 seq-1（与 legacy 同口径）
        last_written = (merged[0][0] - 1) if merged else (position if position is not None else 0)
        for seq, event in merged:
            yield sse_frame(seq, event)
            last_written = seq

        # live 与 running 分两次读，中间最多差「回合刚结束」的微秒级窗口；
        # 前端以 running 为准，live 只用来带回合身份，取到 None 也无害。
        live = bus.live
        yield sse_frame(None, {
            "type": "caught_up",
            "running": bus.running,
            "started_at": bus.round_started_at,
            "user_mid": (live.user_mid if live else None),
            "mid_turn_start": bus.replay_starts_mid_turn(position),
        })

        closed = False
        while not closed:
            try:
                item = await sub.get(HEARTBEAT_S)
            except asyncio.TimeoutError:
                yield SSE_HEARTBEAT   # 心跳只在网络连接上（见 events.py）
                continue
            if item is None:
                break                 # 会话被删除（bus.close 的哨兵）：结束连接

            batch = [item]
            if coalesce_ms > 0 and item[1].get("type") in _DELTA_TYPES:
                # 合批窗口：把窗口内已到的事件一起取出来再合并，顺序不变
                deadline = loop.time() + coalesce_ms / 1000.0
                while True:
                    remaining = deadline - loop.time()
                    if remaining <= 0:
                        break
                    try:
                        nxt = await sub.get(remaining)
                    except asyncio.TimeoutError:
                        break
                    if nxt is None:
                        closed = True
                        break
                    batch.append(nxt)

            for seq, event in (_merge_run(batch) if coalesce_ms > 0 else batch):
                if seq <= last_written:
                    continue          # 订阅队列与补发快照的重叠段
                yield sse_frame(seq, event)
                last_written = seq
    finally:
        release()


async def handle_session_events(sid: str, request: Request):
    """GET /api/sessions/<sid>/events —— 常驻事件流（SSE）。"""
    user = _user_from_request(request, allow_query_token=True)
    if user is None:
        return _json({"error": "未登录或登录已失效", "code": "unauthorized"}, 401)
    if db.session_owner(sid) != user["id"]:
        return _json({"error": "任务不存在或不属于当前用户"}, 404)

    # position：Last-Event-ID 头优先于 ?since=（与 legacy 同序）
    position = None
    header_id = (request.headers.get("last-event-id") or "").strip()
    if header_id:
        try:
            position = int(header_id)
        except ValueError:
            position = None
    if position is None:
        raw = request.query_params.get("since")
        if raw not in ("", None):
            try:
                position = int(raw)
            except ValueError:
                return _json({"error": "since 须为整数"}, 400)

    # 【并发闸门】连接数上限：抢不到立即 503 收工（EventSource 会自动重连）
    if not events.SSE_SLOTS.acquire(blocking=False):
        busref.log.warning("SSE 连接数已达上限 %d，拒绝新连接（sid=%s）",
                           events.MAX_SSE_CONNECTIONS, sid)
        return _json({"error": "事件流连接数已达上限，请稍后自动重连",
                      "code": "too_many_streams"}, 503)

    bus = None
    sub = None
    try:
        bus = busref._event_bus(sid)
        loop = asyncio.get_running_loop()
        sub = bus.subscribe_async(loop)   # 先订阅、后快照（见模块 docstring）
        mode, items = bus.replay_plan(position)
    except BaseException:
        if sub is not None and bus is not None:
            bus.unsubscribe(sub)
        events.SSE_SLOTS.release()        # 订阅失败也要还槽
        raise

    released = False

    def release() -> None:
        nonlocal released
        if released:
            return
        released = True
        try:
            bus.unsubscribe(sub)
        finally:
            events.SSE_SLOTS.release()

    gen = _stream(sid, bus, sub, position, mode, items, _coalesce_ms(), release)
    # background 兜底：若客户端在生成器开始迭代前就断开（生成器 finally 不跑），
    # Starlette 仍会在响应收尾时执行 background —— 保证槽与订阅一定归还。
    return StreamingResponse(
        gen,
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        background=BackgroundTask(release),
    )
