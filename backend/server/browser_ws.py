"""内置沙箱浏览器 WebSocket 通道（/ws/browser/{sid} · 异步直连 CDP + 无损 Retina 2× 静帧）。

架构升级：
1. FastAPI asyncio 事件循环通过 websockets 直接连接沙箱 Chromium 原生 CDP 端口
   （127.0.0.1:<ephemeral_port>），彻底绕开 Python 同步 Playwright 线程队列；
2. 画面流：CDP Page.startScreencast 事件实时直推二进制 JPEG（<1ms 转发），
   画面静止 150ms 后自动补发 1 帧无损 Retina 2× PNG（Page.captureScreenshot），
   兼顾 30-60fps 滚动流畅度与原生级小号中文锐利度；
3. 输入流：鼠标点击/双击/滚轮/键盘/中文输入直接走 CDP Input.dispatchMouseEvent /
   Input.dispatchKeyEvent / Input.insertText（1~3ms 直达，零锁竞争）；
4. 视口自适应：直接走 CDP Emulation.setDeviceMetricsOverride（deviceScaleFactor=2），
   侧栏拖拽与全屏切换瞬时 1:1 匹配。
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import struct
import time

import anyio
from fastapi import WebSocket, WebSocketDisconnect

import browser_tools
import db

log = logging.getLogger("browser_ws")

try:
    import websockets
except ImportError:
    websockets = None

_SPECIAL_KEYS: dict[str, tuple[str, int, str]] = {
    "Enter": ("Enter", 13, "\r"),
    "Backspace": ("Backspace", 8, ""),
    "Tab": ("Tab", 9, ""),
    "Escape": ("Escape", 27, ""),
    "ArrowLeft": ("ArrowLeft", 37, ""),
    "ArrowUp": ("ArrowUp", 38, ""),
    "ArrowRight": ("ArrowRight", 39, ""),
    "ArrowDown": ("ArrowDown", 40, ""),
    "Delete": ("Delete", 46, ""),
    "Home": ("Home", 36, ""),
    "End": ("End", 35, ""),
    "PageUp": ("PageUp", 33, ""),
    "PageDown": ("PageDown", 34, ""),
    "Space": ("Space", 32, " "),
    " ": ("Space", 32, " "),
}


class _DirectCDPBridge:
    """面向单个浏览器标签页的纯异步 CDP 客户端（零 Playwright 线程阻塞）。"""

    def __init__(self, ws_url: str, width: int, height: int, on_binary_frame, on_nav_dirty) -> None:
        self.ws_url = ws_url
        self.width = int(width)
        self.height = int(height)
        self._on_binary_frame = on_binary_frame
        self._on_nav_dirty = on_nav_dirty
        self._ws = None
        self._cmd_id = 0
        self._pending: dict[int, asyncio.Future] = {}
        self._reader_task: asyncio.Task | None = None
        self._settle_task: asyncio.Task | None = None
        self._closed = False
        self._last_frame_ts = 0.0
        self._last_png_ts = 0.0
        self._settled = True

    @property
    def connected(self) -> bool:
        return self._ws is not None and not self._closed

    async def start(self) -> bool:
        if websockets is None or not self.ws_url:
            return False
        try:
            self._ws = await websockets.connect(
                self.ws_url,
                max_size=16 * 1024 * 1024,
                ping_interval=20,
                ping_timeout=20,
            )
            self._reader_task = asyncio.create_task(self._read_loop())
            await self.send("Page.enable")
            await self.start_screencast()
            # 首帧立刻补一帧无损 Retina 2× PNG，保证刚打开即极致清晰
            self._schedule_settle(delay=0.12)
            return True
        except Exception as exc:
            log.debug("直连 CDP 启动失败，回退常规模式: %s", exc)
            await self.close()
            return False

    async def close(self) -> None:
        self._closed = True
        if self._settle_task:
            self._settle_task.cancel()
            self._settle_task = None
        if self._reader_task:
            self._reader_task.cancel()
            self._reader_task = None
        ws = self._ws
        self._ws = None
        if ws is not None:
            try:
                await ws.close()
            except Exception:
                pass
        for fut in list(self._pending.values()):
            if not fut.done():
                fut.cancel()
        self._pending.clear()

    async def send(self, method: str, params: dict | None = None, *, wait: bool = True, timeout: float = 5.0):
        ws = self._ws
        if ws is None or self._closed:
            raise RuntimeError("CDP not connected")
        self._cmd_id += 1
        cid = self._cmd_id
        payload = {"id": cid, "method": method}
        if params:
            payload["params"] = params
        fut = None
        if wait:
            fut = asyncio.get_running_loop().create_future()
            self._pending[cid] = fut
        await ws.send(json.dumps(payload, separators=(",", ":")))
        if not wait:
            return None
        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self._pending.pop(cid, None)

    async def start_screencast(self) -> None:
        max_w = min(2048, self.width * 2)
        max_h = min(1400, self.height * 2)
        await self.send("Page.startScreencast", {
            "format": "jpeg",
            "quality": 84,
            "maxWidth": max_w,
            "maxHeight": max_h,
            "everyNthFrame": 1,
        }, wait=False)

    async def set_viewport(self, w: int, h: int, mobile: bool = False) -> None:
        self.width = max(320, min(1920, int(w)))
        self.height = max(320, min(1400, int(h)))
        await self.send("Emulation.setDeviceMetricsOverride", {
            "width": self.width,
            "height": self.height,
            "deviceScaleFactor": 2,
            "mobile": bool(mobile),
        })
        await self.send("Page.stopScreencast", wait=False)
        await self.start_screencast()
        self._schedule_settle(delay=0.12)

    async def dispatch_mouse(self, action: str, x: float, y: float, button: str = "left", delta_y: float = 0.0) -> None:
        btn = button if button in ("left", "right", "middle") else "left"
        if action == "move":
            await self.send("Input.dispatchMouseEvent", {
                "type": "mouseMoved", "x": x, "y": y,
            }, wait=False)
            return
        if action == "wheel":
            await self.send("Input.dispatchMouseEvent", {
                "type": "mouseWheel", "x": x, "y": y, "deltaX": 0, "deltaY": delta_y,
            }, wait=False)
            self._schedule_settle(delay=0.18)
            return
        clicks = 2 if action == "dblclick" else 1
        await self.send("Input.dispatchMouseEvent", {
            "type": "mouseMoved", "x": x, "y": y,
        }, wait=False)
        await self.send("Input.dispatchMouseEvent", {
            "type": "mousePressed", "x": x, "y": y, "button": btn, "clickCount": clicks,
        }, wait=False)
        await self.send("Input.dispatchMouseEvent", {
            "type": "mouseReleased", "x": x, "y": y, "button": btn, "clickCount": clicks,
        }, wait=False)
        self._schedule_settle(delay=0.18)

    async def dispatch_text(self, text: str) -> None:
        if not text:
            return
        await self.send("Input.insertText", {"text": text}, wait=False)
        self._schedule_settle(delay=0.18)

    async def dispatch_key(self, raw_key: str) -> None:
        parts = str(raw_key or "").split("+")
        key_name = parts[-1] if parts else ""
        mods = 0
        for p in parts[:-1]:
            low = p.lower()
            if low == "alt":
                mods |= 1
            elif low in ("ctrl", "control"):
                mods |= 2
            elif low in ("meta", "cmd", "command"):
                mods |= 4
            elif low == "shift":
                mods |= 8
        if key_name in _SPECIAL_KEYS:
            code, vk, txt = _SPECIAL_KEYS[key_name]
            down = {
                "type": "keyDown", "key": " " if key_name == "Space" else key_name,
                "code": code, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
                "modifiers": mods,
            }
            if txt and mods == 0:
                down["text"] = txt
                down["unmodifiedText"] = txt
            await self.send("Input.dispatchKeyEvent", down, wait=False)
            await self.send("Input.dispatchKeyEvent", {
                "type": "keyUp", "key": down["key"], "code": code,
                "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
                "modifiers": mods,
            }, wait=False)
        elif len(key_name) == 1:
            vk = ord(key_name.upper())
            await self.send("Input.dispatchKeyEvent", {
                "type": "rawKeyDown", "key": key_name, "modifiers": mods,
                "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
            }, wait=False)
            await self.send("Input.dispatchKeyEvent", {
                "type": "keyUp", "key": key_name, "modifiers": mods,
                "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
            }, wait=False)
        self._schedule_settle(delay=0.18)

    def _schedule_settle(self, delay: float = 0.16, force: bool = False) -> None:
        self._settled = False
        # 如果已经排队了静帧任务且距上次 2× PNG 已超过 0.8s，不因光标闪烁无限推迟锐化
        if not force and self._settle_task and not self._settle_task.done():
            if (time.monotonic() - self._last_png_ts) > 0.8:
                return
            self._settle_task.cancel()
        elif self._settle_task and not self._settle_task.done():
            self._settle_task.cancel()
        self._settle_task = asyncio.create_task(self._run_settle(delay))

    async def _run_settle(self, delay: float) -> None:
        try:
            await asyncio.sleep(delay)
            if self._closed or self._ws is None:
                return
            res = await self.send("Page.captureScreenshot", {
                "format": "png",
                "fromSurface": True,
            }, timeout=3.0)
            data = (res or {}).get("data") if isinstance(res, dict) else ""
            if data and not self._closed:
                raw_png = base64.b64decode(data)
                # flags=1 表示无损 PNG（2× Retina）
                header = struct.pack(">BHH", 1, self.width, self.height)
                self._last_png_ts = time.monotonic()
                self._settled = True
                await self._on_binary_frame(header + raw_png)
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    async def _read_loop(self) -> None:
        try:
            async for raw_msg in self._ws:
                if self._closed:
                    break
                try:
                    msg = json.loads(raw_msg)
                except Exception:
                    continue
                if "id" in msg:
                    fut = self._pending.get(msg["id"])
                    if fut and not fut.done():
                        if "error" in msg:
                            fut.set_exception(RuntimeError(str(msg["error"])))
                        else:
                            fut.set_result(msg.get("result"))
                    continue
                method = msg.get("method")
                if method == "Page.screencastFrame":
                    params = msg.get("params") or {}
                    sid = params.get("sessionId")
                    if sid is not None:
                        asyncio.create_task(self.send("Page.screencastFrameAck", {"sessionId": sid}, wait=False))
                    data = params.get("data") or ""
                    if data:
                        self._last_frame_ts = time.monotonic()
                        raw_jpg = base64.b64decode(data)
                        # flags=0 表示高速 JPEG 流
                        header = struct.pack(">BHH", 0, self.width, self.height)
                        await self._on_binary_frame(header + raw_jpg)
                        self._schedule_settle(delay=0.16)
                elif method in ("Page.frameNavigated", "Page.loadEventFired", "Page.navigatedWithinDocument"):
                    self._on_nav_dirty()
        except asyncio.CancelledError:
            pass
        except Exception:
            pass
        finally:
            self._closed = True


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
    bridge: list[_DirectCDPBridge | None] = [None]
    desired_vp: list[tuple[int, int, bool] | None] = [None]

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

    async def _ensure_bridge() -> _DirectCDPBridge | None:
        cur = bridge[0]
        if cur is not None and cur.connected:
            return cur
        if cur is not None:
            await cur.close()
            bridge[0] = None
        if not manager.is_open():
            return None
        ws_url = await anyio.to_thread.run_sync(manager.cdp_page_ws_url)
        if not ws_url:
            return None
        w, h = manager.current_viewport()
        if desired_vp[0]:
            w, h, _ = desired_vp[0]
        b = _DirectCDPBridge(ws_url, w, h, _send_bytes, lambda: dirty.set())
        if await b.start():
            bridge[0] = b
            if desired_vp[0]:
                dw, dh, dmob = desired_vp[0]
                await b.set_viewport(dw, dh, mobile=dmob)
            return b
        return None

    async def _state_loop() -> None:
        last_open = None
        last_state_seq = -1
        while not stop_flag.is_set():
            try:
                await asyncio.wait_for(dirty.wait(), timeout=0.4)
                dirty.clear()
            except asyncio.TimeoutError:
                pass
            if stop_flag.is_set():
                break
            try:
                is_live = manager.is_open()
                if not is_live:
                    if bridge[0] is not None:
                        await bridge[0].close()
                        bridge[0] = None
                    if last_open is not False:
                        last_open = False
                        last_state_seq = -1
                        st = await anyio.to_thread.run_sync(manager.state)
                        await _send_json({"type": "state", **st})
                    continue
                b = await _ensure_bridge()
                meta = manager.fast_meta()
                if last_open is not True or meta["state_seq"] != last_state_seq:
                    last_open = True
                    last_state_seq = meta["state_seq"]
                    st = await anyio.to_thread.run_sync(manager.state)
                    await _send_json({
                        "type": "state",
                        **st,
                        "transport": "async-cdp" if (b and b.connected) else "poll",
                    })
                if b is None or not b.connected:
                    # 仅在 CDP 不可用时降级截图兜底
                    frame = await anyio.to_thread.run_sync(manager.capture_frame, 84)
                    if frame.get("open") and frame.get("b64"):
                        await _send_json({"type": "frame", **frame, "transport": "poll"})
            except Exception as exc:
                await _send_json({"type": "error", "message": str(exc)})
                await asyncio.sleep(0.4)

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
                        b = await _ensure_bridge()
                        await _send_json({"type": "state", **st, "transport": "async-cdp" if b else "poll"})
                        dirty.set()
                    elif mtype in ("back", "forward", "reload", "takeover", "release", "close"):
                        if mtype == "close" and bridge[0] is not None:
                            await bridge[0].close()
                            bridge[0] = None
                        st = await anyio.to_thread.run_sync(manager.control, mtype, None)
                        await _send_json({"type": "state", **st})
                        dirty.set()
                    elif mtype in ("click", "dblclick", "move", "wheel"):
                        x = float(msg.get("x") or 0)
                        y = float(msg.get("y") or 0)
                        btn = str(msg.get("button") or "left")
                        dy = float(msg.get("deltaY") or 0)
                        b = bridge[0]
                        if b is not None and b.connected:
                            await b.dispatch_mouse(mtype, x, y, button=btn, delta_y=dy)
                        else:
                            asyncio.create_task(anyio.to_thread.run_sync(
                                lambda: manager.user_mouse(mtype, x, y, button=btn, delta_y=dy)
                            ))
                    elif mtype == "type":
                        txt = str(msg.get("text") or "")
                        b = bridge[0]
                        if b is not None and b.connected:
                            await b.dispatch_text(txt)
                        else:
                            asyncio.create_task(anyio.to_thread.run_sync(
                                lambda: manager.user_keyboard("type", text=txt)
                            ))
                    elif mtype == "key":
                        k = str(msg.get("key") or "")
                        b = bridge[0]
                        if b is not None and b.connected:
                            await b.dispatch_key(k)
                        else:
                            asyncio.create_task(anyio.to_thread.run_sync(
                                lambda: manager.user_keyboard("key", key=k)
                            ))
                    elif mtype == "viewport":
                        vmode = msg.get("mode")
                        is_mob = (vmode == "mobile")
                        if is_mob:
                            w, h = 390, 844
                        elif msg.get("width") and msg.get("height"):
                            w, h = int(msg.get("width")), int(msg.get("height"))
                        else:
                            w, h = 1280, 800
                        desired_vp[0] = (w, h, is_mob)
                        manager.update_cached_viewport(w, h)
                        b = bridge[0]
                        if b is not None and b.connected:
                            await b.set_viewport(w, h, mobile=is_mob)
                        else:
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
                        frame = await anyio.to_thread.run_sync(manager.capture_frame, 90)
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

    state_task = asyncio.create_task(_state_loop())
    try:
        await _recv_loop()
    finally:
        stop_flag.set()
        state_task.cancel()
        if bridge[0] is not None:
            await bridge[0].close()
            bridge[0] = None
