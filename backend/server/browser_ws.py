"""内置沙箱浏览器 WebSocket 通道（/ws/browser/{sid}）。

职责：
1. 鉴权（token + 会话归属校验），防止越权窥视或操作他人沙箱浏览器；
2. 定时 + 动作触发推送沙箱 Chromium 的实时 JPEG 画面帧（~8fps），
   前端渲染在 Side Pane 的交互式 <canvas> 上，零 iframe CSP 拦截；
3. 接收前端鼠标/滚轮/键盘/导航/视口/元素拾取指令并安全转发至
   BrowserManager 的独立 Playwright 线程（全程 headless 沙箱，永不弹桌面窗）。
"""

from __future__ import annotations

import asyncio
import json
import logging

import anyio
from fastapi import WebSocket, WebSocketDisconnect

import browser_tools
import db

log = logging.getLogger("browser_ws")

_FRAME_INTERVAL_S = 0.14   # ~7fps 实时预览，兼顾丝滑度与 CPU 占用


async def handle_browser_websocket(websocket: WebSocket, sid: str, token: str = "") -> None:
    user = db.user_for_token(token) if token else None
    if user is None or db.session_owner(sid) != user["id"]:
        await websocket.close(code=4401)
        return

    await websocket.accept()
    manager = browser_tools.manager_for(sid)
    archived = db.session_archived(sid)
    dirty = asyncio.Event()
    dirty.set()
    stop_flag = asyncio.Event()
    ev_loop = asyncio.get_running_loop()
    manager.set_frame_callback(lambda: ev_loop.call_soon_threadsafe(dirty.set))

    async def _send_json(payload: dict) -> None:
        try:
            await websocket.send_text(json.dumps(payload, ensure_ascii=False))
        except Exception:
            stop_flag.set()

    async def _send_bytes(payload: bytes) -> None:
        try:
            await websocket.send_bytes(payload)
        except Exception:
            stop_flag.set()

    async def _frame_loop() -> None:
        import struct
        last_open = None
        last_b64 = None
        last_seq = 0
        last_state_seq = -1
        sc_started = False
        idle_ticks = 0
        while not stop_flag.is_set():
            try:
                await asyncio.wait_for(dirty.wait(), timeout=0.025 if sc_started else _FRAME_INTERVAL_S)
                dirty.clear()
                forced = True
            except asyncio.TimeoutError:
                forced = False
            if stop_flag.is_set():
                break
            try:
                is_live = manager.is_open()
                if not is_live:
                    sc_started = False
                    last_seq = 0
                    if last_open is not False:
                        last_open = False
                        last_b64 = None
                        last_state_seq = -1
                        st = await anyio.to_thread.run_sync(manager.state)
                        await _send_json({"type": "state", **st})
                    continue
                if not sc_started:
                    sc_started = await anyio.to_thread.run_sync(manager.ensure_screencast, 82)
                # 仅当状态版本号变更时下发完整 state，绝不每帧阻塞 Playwright 线程
                meta = manager.fast_meta()
                if meta["state_seq"] != last_state_seq:
                    last_state_seq = meta["state_seq"]
                    st = await anyio.to_thread.run_sync(manager.state)
                    await _send_json({"type": "state", **st, "transport": "cdp" if sc_started else "poll"})
                # 二进制帧直推：[4 字节 big-endian width, height (HH)] + 原始 JPEG 字节，
                # 零 base64 膨胀、零 JSON.parse 主线程阻塞，配合前端 createImageBitmap 硬件解码
                sc_frame = manager.latest_screencast_frame(last_seq) if sc_started else None
                if sc_frame and sc_frame.get("bytes"):
                    last_seq = sc_frame["seq"]
                    last_open = True
                    idle_ticks = 0
                    header = struct.pack(">HH", int(sc_frame["width"]), int(sc_frame["height"]))
                    await _send_bytes(header + sc_frame["bytes"])
                    continue
                idle_ticks += 1
                if last_open is not True or (not sc_started and (forced or idle_ticks >= 2)):
                    idle_ticks = 0
                    frame = await anyio.to_thread.run_sync(manager.capture_frame, 82)
                    if not frame.get("open"):
                        if last_open is not False:
                            last_open = False
                            last_b64 = None
                            await _send_json({"type": "state", **frame})
                        continue
                    last_open = True
                    b64 = frame.get("b64") or ""
                    if b64 and (b64 != last_b64 or forced):
                        last_b64 = b64
                        await _send_json({"type": "frame", **frame, "transport": "cdp" if sc_started else "poll"})
            except Exception as exc:
                await _send_json({"type": "error", "message": str(exc)})
                await asyncio.sleep(0.5)
                continue

    async def _recv_loop() -> None:
        try:
            while not stop_flag.is_set():
                raw = await websocket.receive_text()
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue
                mtype = msg.get("type")
                if mtype == "ping":
                    await _send_json({"type": "pong"})
                    continue
                if archived and mtype not in ("inspect_hover", "inspect_pick", "screenshot"):
                    await _send_json({"type": "error", "message": "归档会话只可查看"})
                    continue
                try:
                    if mtype == "open":
                        url = str(msg.get("url") or "").strip()
                        if url and not url.startswith(("http://", "https://")):
                            url = "http://" + url
                        st = await anyio.to_thread.run_sync(manager.user_navigate, url)
                        await _send_json({"type": "state", **st})
                        dirty.set()
                    elif mtype in ("back", "forward", "reload", "takeover", "release", "close"):
                        st = await anyio.to_thread.run_sync(manager.control, mtype, None)
                        await _send_json({"type": "state", **st})
                        dirty.set()
                    elif mtype in ("click", "dblclick", "move", "wheel"):
                        # 异步投递输入事件，不阻塞 _recv_loop 接收后续连续按键/滚轮
                        x = float(msg.get("x") or 0)
                        y = float(msg.get("y") or 0)
                        btn = str(msg.get("button") or "left")
                        dy = float(msg.get("deltaY") or 0)
                        asyncio.create_task(anyio.to_thread.run_sync(
                            lambda: manager.user_mouse(mtype, x, y, button=btn, delta_y=dy)
                        ))
                    elif mtype == "type":
                        txt = str(msg.get("text") or "")
                        asyncio.create_task(anyio.to_thread.run_sync(
                            lambda: manager.user_keyboard("type", text=txt)
                        ))
                    elif mtype == "key":
                        k = str(msg.get("key") or "")
                        asyncio.create_task(anyio.to_thread.run_sync(
                            lambda: manager.user_keyboard("key", key=k)
                        ))
                    elif mtype == "viewport":
                        vmode = msg.get("mode")
                        if vmode == "mobile":
                            w, h = 390, 844
                        elif msg.get("width") and msg.get("height"):
                            w, h = int(msg.get("width")), int(msg.get("height"))
                        else:
                            w, h = 1280, 800
                        st = await anyio.to_thread.run_sync(manager.user_viewport, w, h)
                        await _send_json({"type": "state", **st})
                        dirty.set()
                    elif mtype in ("inspect_hover", "inspect_pick"):
                        hit = await anyio.to_thread.run_sync(
                            manager.inspect_at,
                            float(msg.get("x") or 0),
                            float(msg.get("y") or 0),
                        )
                        await _send_json({
                            "type": "inspect_picked" if mtype == "inspect_pick" else "inspect_hit",
                            **hit,
                        })
                    elif mtype == "screenshot":
                        frame = await anyio.to_thread.run_sync(manager.capture_frame, 85)
                        await _send_json({"type": "screenshot_data", **frame})
                    elif mtype == "clear_logs":
                        manager.clear_logs()
                        dirty.set()
                except Exception as exc:
                    await _send_json({"type": "error", "message": str(exc)})
        except WebSocketDisconnect:
            pass
        finally:
            stop_flag.set()

    frame_task = asyncio.create_task(_frame_loop())
    try:
        await _recv_loop()
    finally:
        stop_flag.set()
        frame_task.cancel()
        manager.set_frame_callback(None)
        try:
            await anyio.to_thread.run_sync(manager.stop_screencast)
        except Exception:
            pass
        try:
            await frame_task
        except asyncio.CancelledError:
            pass
