"""Shared, interactive Chromium window with per-session persistent storage.

A dedicated actor thread owns every Playwright object. The UI can take control,
then return it to the agent. Screenshots are only collected for explicit visual
analysis, never used as the interactive surface. New profiles are isolated;
system Chrome data is not copied. Windows stay open across turns and can be
closed explicitly; unattended actor threads reclaim their browser after idle.
"""

import json
import logging
import queue
from concurrent.futures import Future
from functools import wraps
import shutil
import threading
import time
from pathlib import Path

import config

log = logging.getLogger("browser_tools")

# playwright 是可选依赖
# 注意：本模块绝不 import tools（tools.py 反向导入本模块，循环导入会炸）。
# 失败信封用本文件自带的 _err/_ok，与 doc_tools 同一自足模式。：导入失败不炸模块，工具调用时给出可读指引
try:
    from playwright.sync_api import sync_playwright, TimeoutError as PWTimeout
    _PW_AVAILABLE = True
except ImportError:
    sync_playwright = None
    PWTimeout = Exception
    _PW_AVAILABLE = False

PW_INSTALL_HINT = "后端未安装 playwright：pip install playwright && playwright install chromium（约 300MB，一次性）"

# ---------------------------------------------------------------------------
# 浏览器运行时自检
#
# 历史教训："未安装 playwright" 这一句话曾被用来覆盖三种完全不同的故障——
# 模块没装、模块装了但内核没下、内核版本与 playwright 对不上（缓存里有
# chromium-1248 而这一版要 chromium-1200）。用户照着提示装了一遍又一遍，
# 真正原因是版本不匹配，白折腾一轮。所以这里按"真实原因"分型，每种给
# 独立的错误码与可执行的下一步。
#
# 隔离原则：默认使用 playwright 自带内核 + 无头模式 + 会话独立 profile，
# 与用户日常使用的 Chrome 完全隔离（不共享 profile/扩展/登录态，不弹窗抢焦点）。
# 唯一的降级配置项（不鼓励模型在脚本里临时绕过）：
#   BROWSER_CHROME_PATH=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome
# 只从环境变量（.env 由 app.py 的 load_env_file 读入）取，不进工具参数——
# 模型不该有"随手指定任意可执行文件"的能力。原先的 BROWSER_CHANNEL 已移除：
# 它会直接驱动用户日常 Chrome，把 agent 操作混进用户工作环境。
# ---------------------------------------------------------------------------

BROWSER_UNAVAILABLE_HINT = "浏览器不可用（服务级故障，不是目标站点的问题）：先看 error_code 分类按 hint 修复；" \
                           "在修好之前不要用 browser_* 排查网站可达性，也别去查 DNS/网络。"


class BrowserUnavailable(RuntimeError):
    """浏览器服务级不可用：整条 browser_* 链路都不可用，而非本次动作失败。

    与普通 RuntimeError 的区别是 error_code 与 unavailable 标记——上层据此
    告诉模型"修工具环境"，而不是让它误判成"目标站点打不开"。
    """

    def __init__(self, code: str, message: str, hint: str = ""):
        super().__init__(message)
        self.code = code
        self.hint = hint


def _browser_launch_options() -> dict:
    """launch 参数。默认用 playwright 自带内核（与用户本机 Chrome 完全隔离）。

    只保留 BROWSER_CHROME_PATH 这一条显式降级路径，且**不再支持 channel=chrome**：
    channel 会直接驱动用户日常使用的 Chrome，共享其 profile 与已装扩展，
    等于把 agent 的操作混进用户自己的工作环境——实测会打断用户工作。自带内核
    （chromium-1255，随 start.py 安装）在本机 Chrome 出问题时才需要显式指定。
    """
    import os
    exe = (os.environ.get("BROWSER_CHROME_PATH") or "").strip()
    if exe:
        if not Path(exe).is_file():
            raise BrowserUnavailable(
                "BROWSER_CHROME_PATH_INVALID",
                f"BROWSER_CHROME_PATH 指向的文件不存在：{exe}",
                "改正 .env 里的路径（macOS 一般是 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome），"
                "或删掉该项改用 playwright 自带内核")
        return {"executable_path": exe}
    return {}


def _classify_launch_error(e: Exception) -> BrowserUnavailable:
    """把 playwright 的启动异常归类成可行动的 BrowserUnavailable。

    判据只用异常文本 + 现状探测，不引入任何新依赖：pyppeteer 时代的
    "Executable doesn't exist at .../chromium-XXXX" 与版本不匹配共用同一句
    文案，所以这里把后者也归到 INSTALL_REQUIRED，并在 hint 里点名"版本不匹配"
    这个最常见原因，避免用户反复重装却始终对不上号。
    """
    import os
    import sys
    text = str(e)
    low = text.lower()
    hint_install = ("在部署机上执行 python -m playwright install chromium 后重试；"
                    "若本机已有 Chrome，也可以设 BROWSER_CHROME_PATH 指向它，免装内核")
    if "executable doesn't exist" in low or "please run the following command" in low:
        return BrowserUnavailable("BROWSER_KERNEL_MISSING",
                                  "playwright 找不到浏览器内核（常见原因：内核未安装，或缓存里的版本与当前 "
                                  "playwright 要求的不一致）", hint_install)
    if "is not found" in low or "no such file" in low and "chrome" in low:
        return BrowserUnavailable("BROWSER_KERNEL_MISSING", f"浏览器内核不可用：{text}", hint_install)
    if "permission" in low or "denied" in low or "eacces" in low:
        return BrowserUnavailable("BROWSER_PERMISSION",
                                  f"启动浏览器被拒绝（权限问题）：{text}",
                                  "检查内核可执行文件与 profile 目录（data/browser-profiles）的读写权限")
    if isinstance(e, PermissionError):
        return BrowserUnavailable("BROWSER_PERMISSION", f"启动浏览器被拒绝：{text}",
                                  "检查内核与 profile 目录的读写权限")
    if "profile" in low and ("lock" in low or "in use" in low):
        return BrowserUnavailable("BROWSER_PROFILE_LOCKED",
                                  f"浏览器 profile 被占用：{text}",
                                  "先 browser_open 会让旧实例退出；仍失败则删除该会话的 "
                                  "data/browser-profiles/<会话> 目录后重试（会丢该会话的登录态）")
    return BrowserUnavailable("BROWSER_LAUNCH_FAILED", f"浏览器启动失败：{text}",
                              f"Python {sys.version.split()[0]}，模块路径取决于部署环境；"
                              "重试一次，持续失败请把该错误原文交给部署者")

# 每个 agent 实例（会话）一个浏览器管理器；同一会话内的多次工具调用复用
_MANAGERS: dict = {}
_MANAGERS_LOCK = threading.Lock()

VIEWPORT = {"width": 1280, "height": 800}
NAV_TIMEOUT_MS = 20000
ACTION_TIMEOUT_MS = 8000


def browser_scope_for(sid: str) -> tuple[str, str, str]:
    """解析沙箱浏览器的隔离作用域，返回 (manager_key, scope, workspace_name)。

    规则：
    - 同一用户、同一项目工作区下的多个会话共享同一个浏览器实例与登录态
      （key = ws-<sha256(user_id + '\\0' + realpath(workspace))[:16]>）；
    - 不同用户之间、不同工作区之间严格隔离；
    - 未绑定工作区的独立会话按 sid 隔离。
    """
    try:
        import db
        uid, ws = db.session_owner_workspace(sid)
    except Exception:
        uid, ws = None, None
    ws_clean = (ws or "").strip()
    if uid is not None and ws_clean:
        import hashlib
        import os
        norm = os.path.realpath(ws_clean)
        digest = hashlib.sha256(f"{uid}\0{norm}".encode("utf-8")).hexdigest()[:16]
        return f"ws-{digest}", "workspace", Path(norm).name or norm
    return sid, "session", ""


def manager_for(sid: str) -> "BrowserManager":
    """取（或创建）会话对应的浏览器管理器。同一用户同一工作区共享同一实例与登录态。"""
    key, scope, ws_name = browser_scope_for(sid)
    with _MANAGERS_LOCK:
        mgr = _MANAGERS.get(key)
        if mgr is None:
            mgr = BrowserManager(key, scope=scope, workspace_name=ws_name)
            _MANAGERS[key] = mgr
        mgr._bound_sids.add(sid)
        return mgr


PROFILES_BASE = config.DATA_DIR / "browser-profiles"


def cleanup_stale_profiles(keep_days: int) -> int:
    """启动时清理陈旧的浏览器 profile 副本：目录 mtime 超过 keep_days 天的整棵删除。

    背景：每个用过浏览器工具的会话都会复制一份系统 Chrome profile（~90MB），
    回合结束只关进程、目录永不清理，长期使用会无限线性增长。登录态价值
    （cookies/localStorage）只对近期活跃会话有意义，陈旧副本直接回收。
    keep_days<=0 表示关闭清理。返回删除的目录数。
    """
    if keep_days <= 0 or not PROFILES_BASE.is_dir():
        return 0
    deadline = time.time() - keep_days * 86400
    removed = 0
    for d in PROFILES_BASE.iterdir():
        if not d.is_dir():
            continue
        try:
            if d.stat().st_mtime >= deadline:
                continue
            shutil.rmtree(d, ignore_errors=True)
            removed += 1
        except OSError:
            continue  # 单个目录失败不阻断其余清理
    return removed


def close_session(sid: str) -> None:
    """Close per-session Chromium when a session is deleted.

    For workspace-shared browsers, only unbind this session so other sessions
    in the same workspace keep their live browser and login state.
    """
    key, scope, _ = browser_scope_for(sid)
    with _MANAGERS_LOCK:
        mgr = _MANAGERS.get(key)
    if not mgr:
        return
    mgr._bound_sids.discard(sid)
    if scope == "session":
        mgr.close()


def _ok(payload: dict) -> str:
    return json.dumps({"ok": True, **payload}, ensure_ascii=False)


def _err(msg: str, hint: str = "", *, code: str = "", unavailable: bool = False) -> str:
    """失败信封。code 区分故障类型；unavailable=True 表示「服务不可用」
    （整条 browser_* 链路都不可用），False 表示「本次动作失败」（页面/selector
    的问题）——模型靠这两个字段分开"修工具环境"与"换选择器重试"。"""
    payload = {"ok": False, "error": msg}
    if code:
        payload["error_code"] = code
    if unavailable:
        payload["unavailable"] = True
    if hint:
        payload["hint"] = hint
    return json.dumps(payload, ensure_ascii=False)


def _unavailable_err(e: "BrowserUnavailable") -> str:
    """服务级不可用 → 统一信封（带 error_code + unavailable=true）。"""
    return _err(str(e), (e.hint + "。") if e.hint else BROWSER_UNAVAILABLE_HINT,
                code=e.code, unavailable=True)


def _serialized(method):
    @wraps(method)
    def wrapper(self,*args,**kwargs):
        def invoke():
            if self._manual:
                return _err("用户正在手动操作浏览器，请等待交回 Agent")
            self._last_action=time.monotonic()
            return method(self,*args,**kwargs)
        return invoke() if threading.current_thread() is self._worker else self._call(invoke)
    return wrapper


class BrowserManager:
    """一个会话的 Chromium 生命周期。惰性启动（第一次工具调用才拉起浏览器）。"""

    def __init__(self, sid: str, *, headless=True, scope: str = "session", workspace_name: str = ""):
        # 默认无头：agent 操作浏览器时**不得**在任何情况下弹出可见窗口抢占用户
        # 的焦点（用户明确表示不要可见窗口模式）。曾经默认 headless=False，
        # 结果每开一次浏览器就在用户桌面上弹一个 Chrome，打断正常工作。
        # 确实需要人眼观察时，由用户显式要求而非默认行为。
        self.sid = sid
        self.scope = scope
        self.workspace_name = workspace_name
        self._bound_sids: set[str] = set()
        self.headless = headless
        self._last_action = time.monotonic()
        self._epoch = 0
        self._jobs = queue.Queue()
        self._dispatch_lock = threading.Lock()
        self._worker = None
        self._manual = False
        self._released = threading.Event()
        self._released.set()
        self._pw = None          # sync_playwright() 返回的 Playwright 对象
        self._ctx = None         # 持久化上下文（带 profile）
        self._page = None
        self.last_shot_b64 = None  # 最新截图的 base64（analyze_image 的浏览器回退路径用）
        self._logs: list[dict] = []  # 沙箱控制台与 HTTP 4xx/5xx 环形日志（最近 40 条）
        self._network: list[dict] = []  # 网络请求/响应环形记录（最近 60 条）
        self._timeline: list[dict] = []  # Agent 操作轨迹环形记录（最近 40 条）
        self._last_action_event: dict | None = None  # 最近一次操作的光标位置与文案
        self._last_refs: list[dict] = []  # 最近一次快照的 @eN 语义元素表（含 rect）
        self._takeover_reason: str = ""  # Agent 主动请求人工接管时的说明文案
        self._state_seq = 1  # 状态版本号：只有 URL/标题/日志/网络/轨迹/模式变化才递增，避免每帧重复下发大 JSON
        self._cached_url = ""
        self._cached_title = ""
        self._cdp_port = 0
        self._viewport_size = dict(VIEWPORT)
        self._cdp = None
        self._screencast_active = False
        self._screencast_lock = threading.Lock()
        self._screencast_latest: dict | None = None
        self._screencast_seq = 0
        self._screencast_last_ts = 0.0
        self._screencast_settled_seq = 0
        self._on_frame_cb = None  # WS 实时唤醒回调（线程安全）
        self._lock = threading.RLock()  # Playwright sync API 不允许跨线程并发使用

    def _call(self, fn, *args):
        with self._dispatch_lock:
            if self._worker is None or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._work,daemon=True,name="browser-"+self.sid[:12])
                self._worker.start()
            future = Future()
            self._jobs.put((future,fn,args))
        return future.result()

    def _work(self):
        # All Playwright objects are created, used and destroyed on this thread.
        while True:
            # 关键：Playwright sync API 只有在执行 Playwright 调用时才会驱动底层 CDP 事件循环。
            # 当 CDP Screencast 开启时，短超时轮询 + wait_for_timeout(16) 让 screencastFrame
            # 与 screencastFrameAck 实时推送（~30fps 丝滑画面），同时点击/输入 ≤16ms 即刻响应。
            wait_t = 0.012 if self._screencast_active else 60
            try:
                future,fn,args = self._jobs.get(timeout=wait_t)
            except queue.Empty:
                if self._screencast_active and self._page is not None and not self._page.is_closed():
                    try:
                        self._page.wait_for_timeout(12)
                        # 自适应 Retina 2x 锐化帧：画面停止变动 180ms 后补推 1 帧真实 2x 高清截图，
                        # 解决 Chromium Page.startScreencast 强制降采样到 1x 导致小号中文发虚的问题
                        with self._screencast_lock:
                            need_sharp = (
                                self._screencast_seq > 0
                                and self._screencast_settled_seq != self._screencast_seq
                                and (time.monotonic() - self._screencast_last_ts) >= 0.18
                            )
                            cur_seq = self._screencast_seq
                        if need_sharp:
                            jpg = self._page.screenshot(type="jpeg", quality=92)
                            vp_cur = self._page.viewport_size or VIEWPORT
                            with self._screencast_lock:
                                self._screencast_seq += 1
                                self._screencast_settled_seq = self._screencast_seq
                                self._screencast_latest = {
                                    "seq": self._screencast_seq,
                                    "bytes": jpg,
                                    "width": int(vp_cur.get("width") or VIEWPORT["width"]),
                                    "height": int(vp_cur.get("height") or VIEWPORT["height"]),
                                }
                            cb = self._on_frame_cb
                            if cb:
                                try: cb()
                                except Exception: pass
                    except Exception:
                        pass
                    continue
                with self._dispatch_lock:
                    if self._jobs.empty() and not self._manual and time.monotonic()-self._last_action>1800:
                        self._close()
                        self._worker = None
                        return
                continue
            try:
                if not self._manual and time.monotonic()-self._last_action>1800:self._close()
                future.set_result(fn(*args))
            except Exception as error: future.set_exception(error)

    def state(self):
        with self._dispatch_lock:
            if self._worker is None:
                return {"open":False,"url":"","manual":False,"mode":"sandbox","title":"",
                        "scope":self.scope,"workspace_name":self.workspace_name}
        return self._call(self._state)

    def _state(self):
        page=self._page
        live=page is not None and not page.is_closed()
        if not live:
            self._manual=False;self._takeover_reason="";self._released.set()
            self._cached_url = ""; self._cached_title = ""
        else:
            self._cached_url = page.url or ""
            try:
                self._cached_title = page.title() or ""
            except Exception:
                pass
        return {"open":live,"url":self._cached_url if live else "", "manual":self._manual,
                "takeover_reason": self._takeover_reason if self._manual else "",
                "mode":"sandbox","title":self._cached_title if live else "",
                "scope":self.scope,"workspace_name":self.workspace_name,
                "state_seq": self._state_seq,
                "action_event": self._last_action_event,
                "refs": list(self._last_refs[:40]),
                "timeline": list(self._timeline[-30:]),
                "network": list(self._network[-30:]),
                "logs": list(self._logs[-30:])}

    def fast_meta(self) -> dict:
        """零 Playwright 线程阻塞的轻量元信息（供推帧循环使用，绝不抢占点击/输入锁）。"""
        return {
            "open": self.is_open(),
            "url": self._cached_url,
            "title": self._cached_title,
            "manual": self._manual,
            "takeover_reason": self._takeover_reason if self._manual else "",
            "scope": self.scope,
            "workspace_name": self.workspace_name,
            "state_seq": self._state_seq,
        }

    def is_open(self) -> bool:
        p = self._page
        return p is not None and not p.is_closed()

    def _push_log(self, level: str, text: str) -> None:
        self._logs.append({
            "ts": round(time.time(), 1),
            "level": level,
            "text": str(text or "")[:300],
        })
        if len(self._logs) > 40:
            del self._logs[:-40]
        self._state_seq += 1

    def _record_action(self, action: str, label: str, rect: dict | None = None, ok: bool = True) -> None:
        ts = round(time.time(), 2)
        ev = {"ts": ts, "action": action, "label": str(label or "")[:140], "rect": rect, "ok": ok}
        self._last_action_event = ev
        self._timeline.append(ev)
        if len(self._timeline) > 40:
            del self._timeline[:-40]
        self._state_seq += 1

    def _on_response(self, res) -> None:
        try:
            status = int(res.status)
            req = res.request
            rtype = getattr(req, "resource_type", "") or ""
            url = str(res.url or "")
            method = str(req.method or "GET")
            if status >= 400:
                self._push_log("error", f"[{status}] {method} {url}")
            if rtype in ("xhr", "fetch", "document") or "/api/" in url:
                ct = (res.headers or {}).get("content-type", "")
                preview = ""
                if "json" in ct.lower() or "text" in ct.lower():
                    try:
                        txt = res.text()
                        preview = (txt or "")[:240]
                    except Exception:
                        preview = ""
                self._network.append({
                    "ts": round(time.time(), 1),
                    "method": method,
                    "url": url[:240],
                    "status": status,
                    "type": rtype,
                    "preview": preview,
                })
                if len(self._network) > 60:
                    del self._network[:-60]
                self._state_seq += 1
        except Exception:
            pass

    def _attach_page_listeners(self, page) -> None:
        if getattr(page, "_sandbox_listeners_bound", False):
            return
        try:
            page._sandbox_listeners_bound = True
            page.on("console", lambda m: self._push_log(
                "error" if m.type == "error" else ("warn" if m.type == "warning" else "info"),
                m.text,
            ))
            page.on("pageerror", lambda err: self._push_log("error", f"PageError: {err}"))
            page.on("response", self._on_response)
            def _on_nav(_frame):
                try:
                    if _frame == page.main_frame:
                        self._cached_url = page.url or ""
                        self._state_seq += 1
                except Exception:
                    pass
            page.on("framenavigated", _on_nav)
            def _on_load(_p):
                try:
                    self._cached_url = page.url or ""
                    self._cached_title = page.title() or ""
                    self._state_seq += 1
                except Exception:
                    pass
            page.on("load", _on_load)
        except Exception:
            pass

    def ensure_screencast(self, quality: int = 70) -> bool:
        with self._dispatch_lock:
            if self._worker is None or not self.is_open():
                return False
        return bool(self._call(self._ensure_screencast, quality))

    def _alloc_cdp_port(self) -> int:
        import socket
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            return int(s.getsockname()[1])

    def cdp_page_ws_url(self) -> str:
        """返回当前沙箱 Chromium 活跃页面的原生 CDP WebSocket 地址（供 FastAPI 异步直连）。"""
        port = self._cdp_port
        if not port or not self.is_open():
            return ""
        import urllib.request
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=1.0) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
            pages = [t for t in targets if isinstance(t, dict) and t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
            if not pages:
                return ""
            # 优先匹配当前缓存 URL 的 page target，否则取最后一个 page
            cur = self._cached_url
            if cur:
                for t in pages:
                    if t.get("url") == cur:
                        return str(t["webSocketDebuggerUrl"])
            return str(pages[-1]["webSocketDebuggerUrl"])
        except Exception:
            return ""

    def current_viewport(self) -> tuple[int, int]:
        vp = getattr(self, "_viewport_size", None) or VIEWPORT
        return int(vp.get("width", VIEWPORT["width"])), int(vp.get("height", VIEWPORT["height"]))

    def update_cached_viewport(self, w: int, h: int) -> None:
        self._viewport_size = {"width": int(w), "height": int(h)}

    def _ensure_screencast(self, quality: int) -> bool:
        import base64
        page = self._page
        if page is None or page.is_closed() or self._ctx is None:
            return False
        if self._screencast_active and self._cdp is not None:
            return True
        try:
            cdp = self._ctx.new_cdp_session(page)
            def _on_frame(params):
                sid = params.get("sessionId")
                data = params.get("data") or ""
                if data:
                    vp_cur = page.viewport_size or VIEWPORT
                    raw = base64.b64decode(data)
                    with self._screencast_lock:
                        self._screencast_seq += 1
                        self._screencast_last_ts = time.monotonic()
                        self._screencast_latest = {
                            "seq": self._screencast_seq,
                            "bytes": raw,
                            "width": int(vp_cur.get("width") or VIEWPORT["width"]),
                            "height": int(vp_cur.get("height") or VIEWPORT["height"]),
                        }
                    cb = self._on_frame_cb
                    if cb:
                        try: cb()
                        except Exception: pass
                if sid is not None:
                    try:
                        cdp.send("Page.screencastFrameAck", {"sessionId": sid})
                    except Exception:
                        pass
            cdp.on("Page.screencastFrame", _on_frame)
            vp = page.viewport_size or VIEWPORT
            max_w = min(2048, int(vp.get("width", VIEWPORT["width"])) * 2)
            max_h = min(1400, int(vp.get("height", VIEWPORT["height"])) * 2)
            cdp.send("Page.startScreencast", {
                "format": "jpeg",
                "quality": max(60, min(90, int(quality))),
                "maxWidth": max_w,
                "maxHeight": max_h,
                "everyNthFrame": 1,
            })
            self._cdp = cdp
            self._screencast_active = True
            return True
        except Exception:
            self._cdp = None
            self._screencast_active = False
            return False

    def stop_screencast(self) -> None:
        with self._dispatch_lock:
            if self._worker is None or not self._screencast_active:
                return
        try:
            self._call(self._stop_screencast)
        except Exception:
            pass

    def _stop_screencast(self) -> None:
        if self._cdp is not None:
            try:
                self._cdp.send("Page.stopScreencast")
            except Exception:
                pass
            try:
                self._cdp.detach()
            except Exception:
                pass
        self._cdp = None
        self._screencast_active = False

    def latest_screencast_frame(self, after_seq: int = 0) -> dict | None:
        with self._screencast_lock:
            f = self._screencast_latest
            if f and f.get("seq", 0) > after_seq:
                return dict(f)
        return None

    def capture_frame(self, quality: int = 72) -> dict:
        with self._dispatch_lock:
            if self._worker is None or not self.is_open():
                return {"open": False, "url": "", "title": "", "manual": False,
                        "scope": self.scope, "workspace_name": self.workspace_name,
                        "logs": list(self._logs[-30:])}
        return self._call(self._capture_frame, quality)

    def _capture_frame(self, quality: int) -> dict:
        import base64
        page = self._page
        if page is None or page.is_closed():
            self._manual = False
            self._released.set()
            return {"open": False, "url": "", "title": "", "manual": False,
                    "scope": self.scope, "workspace_name": self.workspace_name,
                    "logs": list(self._logs[-30:])}
        try:
            jpg = page.screenshot(type="jpeg", quality=max(30, min(92, int(quality))))
            vp = page.viewport_size or VIEWPORT
            return {
                "open": True,
                "b64": base64.b64encode(jpg).decode("ascii"),
                "url": page.url or "",
                "title": page.title() or "",
                "width": vp.get("width", VIEWPORT["width"]),
                "height": vp.get("height", VIEWPORT["height"]),
                "manual": self._manual,
                "takeover_reason": self._takeover_reason if self._manual else "",
                "scope": self.scope,
                "workspace_name": self.workspace_name,
                "action_event": self._last_action_event,
                "refs": list(self._last_refs[:40]),
                "timeline": list(self._timeline[-30:]),
                "network": list(self._network[-30:]),
                "logs": list(self._logs[-30:]),
            }
        except Exception:
            return {
                "open": True,
                "b64": "",
                "url": page.url or "",
                "title": "",
                "width": VIEWPORT["width"],
                "height": VIEWPORT["height"],
                "manual": self._manual,
                "scope": self.scope,
                "workspace_name": self.workspace_name,
                "logs": list(self._logs[-30:]),
            }

    def user_navigate(self, url: str) -> dict:
        return self._call(self._user_navigate, url)

    def _user_navigate(self, url: str) -> dict:
        self._last_action = time.monotonic()
        if not isinstance(url, str) or not url.startswith(("http://", "https://")) or len(url) > 4096:
            raise ValueError("沙箱浏览器仅允许访问 http:// 或 https:// 地址")
        page = self._ensure()
        page.goto(url, timeout=NAV_TIMEOUT_MS, wait_until="domcontentloaded")
        self._publish_state("用户打开页面")
        return self._state()

    def user_mouse(self, action: str, x: float, y: float, *, button: str = "left", delta_y: float = 0.0) -> dict:
        return self._call(self._user_mouse, action, float(x), float(y), button, float(delta_y))

    def _user_mouse(self, action: str, x: float, y: float, button: str, delta_y: float) -> dict:
        self._last_action = time.monotonic()
        page = self._page
        if page is None or page.is_closed():
            return self._state()
        if action == "click":
            page.mouse.click(x, y, button=button)
        elif action == "dblclick":
            page.mouse.dblclick(x, y, button=button)
        elif action == "move":
            page.mouse.move(x, y)
        elif action == "wheel":
            page.mouse.move(x, y)
            page.mouse.wheel(0, delta_y)
        return self._state()

    def user_keyboard(self, action: str, *, text: str = "", key: str = "") -> dict:
        return self._call(self._user_keyboard, action, text, key)

    def _user_keyboard(self, action: str, text: str, key: str) -> dict:
        self._last_action = time.monotonic()
        page = self._page
        if page is None or page.is_closed():
            return self._state()
        if action == "type" and text:
            page.keyboard.insert_text(text)
        elif action == "key" and key:
            page.keyboard.press(key)
        return self._state()

    def user_viewport(self, width: int, height: int) -> dict:
        return self._call(self._user_viewport, int(width), int(height))

    def _user_viewport(self, width: int, height: int) -> dict:
        self._last_action = time.monotonic()
        page = self._page
        if page is None or page.is_closed():
            return self._state()
        w = max(320, min(1920, width))
        h = max(320, min(1400, height))
        cur = page.viewport_size or VIEWPORT
        if cur.get("width") == w and cur.get("height") == h:
            return self._state()
        page.set_viewport_size({"width": w, "height": h})
        if self._screencast_active:
            self._stop_screencast()
            self._ensure_screencast(82)
        self._state_seq += 1
        return self._state()

    def inspect_at(self, x: float, y: float) -> dict:
        return self._call(self._inspect_at, float(x), float(y))

    def _inspect_at(self, x: float, y: float) -> dict:
        page = self._page
        if page is None or page.is_closed():
            return {"found": False}
        js = """([x, y]) => {
            const el = document.elementFromPoint(x, y);
            if (!el) return { found: false };
            const r = el.getBoundingClientRect();
            const tag = (el.tagName || '').toLowerCase();
            let sel = tag;
            if (el.id) sel = '#' + CSS.escape(el.id);
            else if (el.getAttribute('data-testid')) sel = `${tag}[data-testid="${el.getAttribute('data-testid')}"]`;
            else if (el.classList && el.classList.length) sel += '.' + [...el.classList].slice(0, 2).map(c => CSS.escape(c)).join('.');
            const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
            return { found: true, selector: sel, tag, text, rect: { x: r.left, y: r.top, w: r.width, h: r.height } };
        }"""
        try:
            return page.evaluate(js, [x, y])
        except Exception:
            return {"found": False}

    def clear_logs(self) -> None:
        self._logs.clear()
        self._network.clear()
        self._state_seq += 1

    def control(self,action,url=None):
        return self._call(self._control,action,url)

    def _control(self,action,url):
        self._last_action=time.monotonic()
        if action=="release":
            self._manual=False;self._takeover_reason="";self._released.set()
            self._state_seq += 1
        elif action=="close":
            self._close()
        elif action in ("takeover","open","back","forward","reload"):
            if action=="open" and (not isinstance(url,str) or not url.startswith(("http://","https://")) or len(url)>4096):
                raise ValueError("请输入完整的 http:// 或 https:// 地址")
            page=self._ensure()
            self._manual=True;self._released.clear()
            if action=="open":
                page.goto(url,timeout=NAV_TIMEOUT_MS,wait_until="domcontentloaded")
            elif action=="back":page.go_back(timeout=NAV_TIMEOUT_MS,wait_until="domcontentloaded")
            elif action=="forward":page.go_forward(timeout=NAV_TIMEOUT_MS,wait_until="domcontentloaded")
            elif action=="reload":page.reload(timeout=NAV_TIMEOUT_MS,wait_until="domcontentloaded")
            page.bring_to_front()
        else:raise ValueError("未知浏览器操作")
        self._publish_state("用户操作")
        return self._state()

    def tool_call(self,name,ctx,*args):
        epoch=self._epoch
        cancel=getattr(ctx,"cancel_event",None)
        while not self._released.wait(.2):
            if cancel is not None and cancel.is_set():return _err("任务已停止，未操作浏览器")
        if cancel is not None and cancel.is_set():return _err("任务已停止，未操作浏览器")
        def invoke():
            if epoch!=self._epoch:return _err("浏览器已关闭，未继续等待中的操作")
            return getattr(self,name)(*args)
        return self._call(invoke)

    # ---------- 生命周期 ----------

    def _profile_dir(self) -> Path:
        """本会话独立 profile，登录一次后在本会话中复用。"""
        base = config.DATA_DIR / "browser-profiles" / self.sid
        if base.exists():
            return base
        base.mkdir(parents=True, exist_ok=True)
        return base

    def _downloads_dir(self) -> Path:
        base = config.DATA_DIR / "browser-downloads" / self.sid
        base.mkdir(parents=True, exist_ok=True)
        return base

    def _ensure(self):
        """惰性启动：返回 page。失败时抛 BrowserUnavailable（带 error_code 与下一步）。

        失败分型见 _classify_launch_error：模块缺失 / 内核缺失或版本不匹配 /
        权限 / profile 占用 / 其它，每种都落到一个可行动的错误码上，
        而不是笼统一句"未安装 playwright"。
        """
        if self._page is not None:
            if not self._page.is_closed():
                pages=[p for p in self._ctx.pages if not p.is_closed()]
                if pages:self._page=pages[-1]
                return self._page
            self._close()
        if not _PW_AVAILABLE:
            raise BrowserUnavailable(
                "PLAYWRIGHT_MISSING", PW_INSTALL_HINT,
                "在项目 venv 里装（不是系统 Python）：.venv/bin/pip install playwright && "
                ".venv/bin/python -m playwright install chromium；"
                "若本机已有 Chrome，也可以只装 playwright 模块并设 BROWSER_CHROME_PATH 指向它")
        # 启动/复用在锁内：Playwright 的 sync API 绑定创建线程，跨线程调用
        # 直接报错——所有操作串行化在同一把锁上（本项目工具本来就是串行调度）。
        with self._lock:
            if self._page is not None:
                return self._page
            try:
                launch_opts = _browser_launch_options()
            except BrowserUnavailable:
                raise
            self._pw = sync_playwright().start()
            try:
                self._cdp_port = self._alloc_cdp_port()
                # 默认用 chromium（playwright install 装的内核，不依赖本机 Chrome）；
                # 配了 BROWSER_CHROME_PATH / BROWSER_CHANNEL 则改用本机 Chrome 作为
                # 合法降级路径——这正是"内核版本对不上"时最省事的一条路。
                self._ctx = self._pw.chromium.launch_persistent_context(
                    str(self._profile_dir()),
                    headless=True,   # 严格沙箱：永远无头运行，不弹宿主机桌面窗口、不碰用户日常 Chrome
                    viewport=VIEWPORT,
                    device_scale_factor=2,
                    accept_downloads=True,
                    downloads_path=str(self._downloads_dir()),
                    args=[
                        "--no-sandbox",
                        "--disable-dev-shm-usage",
                        f"--remote-debugging-port={self._cdp_port}",
                        "--remote-debugging-address=127.0.0.1",
                    ],
                    **launch_opts,
                )
                self._page = self._ctx.pages[0] if self._ctx.pages else self._ctx.new_page()
                self._page.set_default_timeout(ACTION_TIMEOUT_MS)
                self._attach_page_listeners(self._page)
            except BrowserUnavailable:
                self._close()
                raise
            except Exception as e:
                self._close()
                raise _classify_launch_error(e) from e
        return self._page

    def close(self):
        with self._dispatch_lock:
            worker=self._worker
        if worker is not None:self._call(self._close)

    def _close(self):
        self._epoch+=1
        with self._lock:
            self._stop_screencast()
            for closer in (
                lambda: self._ctx.close(),
                lambda: self._pw.stop(),
            ):
                try:
                    closer()
                except Exception:
                    pass
            self._page = None
            self._ctx = None
            self._pw = None
            self._cdp_port = 0
            self._viewport_size = dict(VIEWPORT)
            self._manual = False
            self._takeover_reason = ""
            self._released.set()

    # ---------- 内部动作 ----------

    def _publish_state(self, note: str = ""):
        """Publish lightweight state; never stream image snapshots to the panel."""
        try:
            from services import browser as service
            if service._event_bus is not None:
                payload = {"type": "browser_state", **self._state(), "note": note}
                targets = list(self._bound_sids) or [self.sid]
                for target_sid in targets:
                    service._event_bus(target_sid).publish(payload)
        except Exception:
            # 推状态失败不该让浏览器操作失败，但也不能完全无声：
            # 事件总线是前端看到浏览器进度的唯一通道，静默就只能靠猜
            log.debug("浏览器状态推送失败（忽略）", exc_info=True)

    def _locator(self,page,selector):
        s = str(selector or "").strip()
        # 支持 @e1 / @e12 语义引用（由 browser_snapshot / browser_open 自动标定）
        if s.startswith("@e") and s[2:].isdigit():
            return page.locator(f'[data-agent-ref="{s[1:]}"]').first
        if s.startswith(("css=","xpath=","text=","id=")):
            return page.locator(s)
        # 裸 CSS 选择器（含 #id、.class、[attr=v]、tag[n=v]）：先按 CSS 试，
        # 命中就用。此前只有带 css= 前缀才按选择器解析，模型照着 inputs 里的
        # name 写 `input[name=username]` 会被当成【可见文字】去匹配——页面
        # 上根本没有这段文字，于是必报 ELEMENT_NOT_FOUND，登录流程就此卡死。
        # 放在文字匹配之前试，是因为这类写法不可能是按钮文字（含 []()# 等符号），
        # 而真按文字找时它们本就找不到，顺序上无副作用。
        looks_like_css = any(ch in selector for ch in "[]#.=()>") or selector.startswith(
            ("input", "button", "a:", "textarea", "select", "form", "*"))
        if looks_like_css:
            try:
                candidate=page.locator(selector)
                if candidate.count():return candidate
            except Exception:
                pass   # 非法 CSS 语法：退回文字匹配
        label=page.get_by_label(selector,exact=True)
        if label.count():return label
        placeholder=page.get_by_placeholder(selector,exact=True)
        if placeholder.count():return placeholder
        return page.get_by_text(selector,exact=True)

    def _describe_page(self) -> dict:
        """当前页面的结构化摘要（给模型当"眼睛"用），带超时保护。

        历史上的坑：`buttons` 曾把 button/a/[role=button] 混在一起按文档序取前 15 个。
        登录页上导航链接（忘记密码/注册/隐私政策…）排在前，真正的「登录」按钮被
        挤出窗口——模型根本看不到它，只能猜 selector 然后 ELEMENT_NOT_FOUND。
        现在的口径：
          * 只取**可见**元素，隐藏的（display:none / 零尺寸）不计入，免得占名额；
          * a 链接要求「有 href 且不像纯文本导航」的过滤，按钮优先 `button` 与
            type=submit；两类分别限额，谁也不会把对方挤掉；
          * 新增 forms：逐个表单列出输入框与提交按钮，登录这种多步流程一次看全。
        返回仍受浏览器调用超时约束（本方法在 @_serialized 内被调用）。
        """
        p = self._page
        # 可见性判定：offsetParent 为 null 说明祖先 display:none 或被移出文档；
        # getClientRects() 为空则元素被裁剪到零尺寸。两者任一成立都算不可见。
        visible_js = "e => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length)"
        # 为可见可交互元素标定稳定短引用 @e1..@e40（Playwright MCP / Browser-Use 同款），
        # 既给模型直达定位（browser_click("@e4")），也供前端画布叠加角标。
        refs = []
        try:
            refs = p.evaluate(
                """() => {
                    const ok = e => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
                    document.querySelectorAll('[data-agent-ref]').forEach(e => e.removeAttribute('data-agent-ref'));
                    const sels = 'button, a[href], input:not([type=hidden]), textarea, select, [role=button], [role=tab], [role=menuitem], [contenteditable=true]';
                    const out = [];
                    let idx = 0;
                    for (const e of document.querySelectorAll(sels)) {
                        if (idx >= 40) break;
                        if (!ok(e) || e.disabled) continue;
                        const r = e.getBoundingClientRect();
                        if (r.width < 2 || r.height < 2) continue;
                        idx += 1;
                        const id = 'e' + idx;
                        e.setAttribute('data-agent-ref', id);
                        const label = (e.innerText || e.value || e.getAttribute('aria-label') || e.placeholder || e.name || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
                        out.push({
                            ref: '@' + id,
                            tag: e.tagName.toLowerCase(),
                            role: e.getAttribute('role') || e.type || e.tagName.toLowerCase(),
                            text: label,
                            name: e.name || '',
                            placeholder: e.placeholder || '',
                            rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
                        });
                    }
                    return out;
                }"""
            ) or []
        except Exception:
            refs = []
        self._last_refs = refs
        return {
            "title": p.title(),
            "url": p.url,
            "refs": [{k: v for k, v in r.items() if k != "rect"} for r in refs],
            "headings": p.eval_on_selector_all(
                "h1, h2, h3", "els => els.slice(0, 10).map(e => e.textContent.trim().slice(0, 120))"),
            "buttons": p.evaluate(
                """(visible) => {
                    const ok = eval('(' + visible + ')');
                    const label = e => (e.innerText || e.value || e.getAttribute('aria-label') || '')
                        .trim().replace(/\\s+/g, ' ').slice(0, 60);
                    const real = [...document.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')]
                        .filter(e => ok(e) && !e.disabled && label(e))
                        .slice(0, 15).map(label);
                    // 链接另算：有 href 且带文字的，最多 8 个，避免导航把按钮挤掉
                    const links = [...document.querySelectorAll('a[href]')]
                        .filter(e => ok(e) && label(e) && !e.href.startsWith('javascript:'))
                        .slice(0, 8).map(label);
                    return {buttons: real, links: links};
                }""", visible_js),
            "inputs": p.evaluate(
                """(visible) => {
                    const ok = eval('(' + visible + ')');
                    return [...document.querySelectorAll('input, textarea, select')]
                        .filter(e => ok(e) && e.type !== 'hidden')
                        .slice(0, 15)
                        .map(e => ({
                            tag: e.tagName.toLowerCase(),
                            type: e.type || '',
                            name: e.name || '',
                            id: e.id || '',
                            placeholder: e.placeholder || '',
                            label: (e.labels && e.labels[0] ? e.labels[0].innerText : '') || '',
                            // 只报「是否已有值」，绝不回显内容——密码框绝不能把值吐给模型
                            filled: !!e.value,
                        }));
                }""", visible_js),
            # 逐个表单：输入框 + 提交按钮，登录场景直接照着填
            "forms": p.evaluate(
                """() => [...document.querySelectorAll('form')].slice(0, 3).map(f => ({
                    action: (f.getAttribute('action') || '').slice(0, 120),
                    fields: [...f.querySelectorAll('input, textarea, select')]
                        .filter(e => e.type !== 'hidden')
                        .map(e => ({
                            type: e.type || e.tagName.toLowerCase(),
                            name: e.name || '',
                            id: e.id || '',
                            placeholder: e.placeholder || '',
                            label: (e.labels && e.labels[0] ? e.labels[0].innerText.trim().slice(0, 40) : ''),
                        })),
                    submit: [...f.querySelectorAll('button, input[type=submit]')]
                        .map(e => (e.innerText || e.value || '').trim().slice(0, 60)).filter(Boolean),
                }))"""),
        }

    # ---------- 工具入口（被 browser_tools_* 包装后进 TOOL_REGISTRY） ----------

    def _rect_of(self, loc) -> dict | None:
        try:
            box = loc.first.bounding_box(timeout=1200)
            if box:
                return {"x": round(box["x"]), "y": round(box["y"]), "w": round(box["width"]), "h": round(box["height"])}
        except Exception:
            pass
        return None

    @_serialized
    def open(self, url: str) -> str:
        if not isinstance(url,str) or not url.startswith(("http://","https://")) or len(url)>4096:
            return _err("请输入完整的 http:// 或 https:// 地址")
        try:
            page = self._ensure()
            page.goto(url, timeout=NAV_TIMEOUT_MS, wait_until="domcontentloaded")
            info = self._describe_page()
            self._record_action("open", f"打开 {url}")
            self._publish_state("打开页面")
            return _ok({"result": f"已打开 {url}", **info})
        except PWTimeout:
            return _err(f"打开 {url} 超时（{NAV_TIMEOUT_MS // 1000}s）",
                        "检查 URL 是否可达；内网页面确认是否需要先连 VPN",
                        code="NAV_TIMEOUT")
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except RuntimeError as e:
            return _err(str(e))
        except Exception as e:
            return _err(f"打开页面失败：{e}", "检查 URL 格式（须带 http:// 或 https://）",
                        code="ACTION_FAILED")

    @_serialized
    def click(self, selector: str) -> str:
        try:
            page = self._ensure()
            loc = self._locator(page, selector)
            rect = self._rect_of(loc)
            self._record_action("click", f"点击 {selector}", rect=rect)
            loc.click(timeout=ACTION_TIMEOUT_MS)
            page.wait_for_load_state("domcontentloaded", timeout=NAV_TIMEOUT_MS)
            info = self._describe_page()
            self._publish_state(f"点击 {selector}")
            return _ok({"result": f"已点击「{selector}」", **info})
        except PWTimeout:
            return _err(f"找不到可点击的元素「{selector}」或页面加载超时",
                        "先 browser_snapshot 读取当前页面，按页面上的真实文字重写 selector",
                        code="ELEMENT_NOT_FOUND")
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except RuntimeError as e:
            return _err(str(e))
        except Exception as e:
            return _err(f"点击失败：{e}", "selector 用页面元素的可见文字（自动按 text= 匹配）",
                        code="ACTION_FAILED")

    @_serialized
    def type_text(self, selector: str, text: str, mode: str = "type") -> str:
        """往输入框填内容。默认**逐字**输入，填完读回校验。

        为什么不再默认 fill()：fill 直接写 DOM value，只派发 input/change，
        不产生 keydown/keyup。不少登录表单监听的是键盘事件、或在 blur 时才做
        校验——结果就是「值看似填进去了，点登录却提示请输入密码」，而且模型
        无从判断，只能反复重点。逐字 type 会走完整键盘事件链，与真人一致；
        确实需要快的场景可显式 mode="fill"。

        敏感值支持 env:VAR 引用：密码不进对话历史、不进模型上下文。
        """
        # 敏感值支持 env:VAR 引用：密码不进对话历史、不进模型上下文
        secret = text.startswith("env:")
        if secret:
            import os
            var = text[4:].strip()
            text = os.environ.get(var, "")
            if not text:
                return _err(f"环境变量 {var} 未设置或为空",
                            "让用户在部署环境设置该变量后重试（密码不经过对话明文传输）")
        try:
            page = self._ensure()
            loc = self._locator(page, selector)
            rect = self._rect_of(loc)
            self._record_action("type", f"输入 {selector}", rect=rect)
            # 先聚焦：部分框架只在 focus 后才绑定监听器
            loc.click(timeout=ACTION_TIMEOUT_MS)
            if mode == "fill":
                loc.fill(text, timeout=ACTION_TIMEOUT_MS)
            else:
                # 清空旧值（密码框里的残值会让读回校验失真），再逐字敲
                try:
                    loc.fill("")
                except Exception:
                    pass
                loc.type(text, delay=30, timeout=max(ACTION_TIMEOUT_MS, 2000 + 60 * len(text)))
            # 读回校验：值没进框就当场报错，别让模型带着空表单去点登录
            try:
                actual = loc.input_value(timeout=ACTION_TIMEOUT_MS)
            except Exception:
                actual = ""   # contenteditable 等非 input 元素读不到，跳过校验
            expected_len = len(text)
            if actual and len(actual) != expected_len:
                return _err(
                    f"输入未生效：框里实际有 {len(actual)} 个字符，期望 {expected_len} 个",
                    "该输入框可能有长度限制/格式校验/被脚本改写。先 screenshot 看页面是否"
                    "弹出格式提示，或改 mode=\"fill\" 再试；仍不行就把输入框的 name/id 交给用户确认",
                    code="INPUT_NOT_EFFECTIVE")
            if not actual and expected_len > 0:
                return _err(
                    f"输入未生效：「{selector}」仍然是空的",
                    "可能是点到了错误的元素，或该框只读/被遮罩。先 browser_snapshot 看 inputs 里"
                    "的 name/id/placeholder 重新定位；密码框请确认 selector 指向 type=password",
                    code="INPUT_NOT_EFFECTIVE")
            self._publish_state(f"输入 {selector}")
            # 只回报长度与掩码，绝不回显内容——env:VAR 引用的密码尤其不能泄进对话
            shown = ("*" * min(len(text), 8)) if secret else f"{len(text)} 个字符"
            return _ok({"result": f"已在「{selector}」输入 {shown}（已读回校验通过）",
                        "url": page.url,
                        "field_filled": True})
        except PWTimeout:
            return _err(f"找不到输入框「{selector}」",
                        "先 browser_snapshot 读取当前页面；inputs/forms 字段里有 name、id、"
                        "placeholder 和 label，照着用",
                        code="ELEMENT_NOT_FOUND")
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except RuntimeError as e:
            return _err(str(e))
        except Exception as e:
            return _err(f"输入失败：{e}", code="ACTION_FAILED")

    @_serialized
    def eval_js(self, expression: str) -> str:
        expr = str(expression or "").strip()
        if not expr:
            return _err("expression 不能为空")
        try:
            page = self._ensure()
            val = page.evaluate(expr)
            self._record_action("eval", f"JS: {expr[:60]}")
            self._publish_state("执行脚本")
            try:
                serialized = json.dumps(val, ensure_ascii=False)
                if len(serialized) > 8000:
                    val = serialized[:8000] + "…(truncated)"
            except TypeError:
                val = str(val)[:8000]
            return _ok({"result": val, "url": page.url})
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except Exception as e:
            return _err(f"JS 执行失败：{e}", "传入合法的 JS 表达式或箭头函数，如 `() => localStorage.getItem('token')`", code="EVAL_FAILED")

    @_serialized
    def network(self, url_filter: str = "", limit: int = 20) -> str:
        try:
            self._ensure()
            flt = str(url_filter or "").strip().lower()
            items = [n for n in self._network if (not flt or flt in n["url"].lower())]
            lim = max(1, min(60, int(limit or 20)))
            out = items[-lim:]
            self._record_action("network", f"查看网络请求 ({len(out)} 条)")
            return _ok({"count": len(out), "requests": out})
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except Exception as e:
            return _err(f"读取网络日志失败：{e}", code="ACTION_FAILED")

    @_serialized
    def console(self, limit: int = 30) -> str:
        try:
            self._ensure()
            lim = max(1, min(60, int(limit or 30)))
            out = list(self._logs[-lim:])
            return _ok({"count": len(out), "logs": out})
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except Exception as e:
            return _err(f"读取控制台日志失败：{e}", code="ACTION_FAILED")

    @_serialized
    def wait_for(self, selector: str = "", text: str = "", timeout_ms: int = 8000) -> str:
        try:
            page = self._ensure()
            ms = max(500, min(30000, int(timeout_ms or 8000)))
            if selector:
                self._locator(page, selector).first.wait_for(state="visible", timeout=ms)
                label = f"等待元素 {selector}"
            elif text:
                page.get_by_text(text).first.wait_for(state="visible", timeout=ms)
                label = f"等待文案 {text}"
            else:
                page.wait_for_load_state("networkidle", timeout=ms)
                label = "等待网络空闲"
            self._record_action("wait", label)
            info = self._describe_page()
            self._publish_state(label)
            return _ok({"result": f"{label} 完成", **info})
        except PWTimeout:
            return _err("等待超时", "可调大 timeout_ms 或先 browser_snapshot 查看当前页面", code="WAIT_TIMEOUT")
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except Exception as e:
            return _err(f"等待失败：{e}", code="ACTION_FAILED")

    @_serialized
    def scroll(self, direction: str = "down", amount: int = 600) -> str:
        try:
            page = self._ensure()
            d = str(direction or "down").lower()
            amt = max(100, min(4000, int(amount or 600)))
            if d == "top":
                page.evaluate("window.scrollTo(0, 0)")
            elif d == "bottom":
                page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            elif d == "up":
                page.mouse.wheel(0, -amt)
            else:
                page.mouse.wheel(0, amt)
            time.sleep(0.15)
            self._record_action("scroll", f"滚动 {d}")
            info = self._describe_page()
            self._publish_state(f"滚动 {d}")
            return _ok({"result": f"已向 {d} 滚动", **info})
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except Exception as e:
            return _err(f"滚动失败：{e}", code="ACTION_FAILED")

    @_serialized
    def drag(self, from_selector: str, to_selector: str = "", dx: int = 0, dy: int = 0) -> str:
        try:
            page = self._ensure()
            src = self._locator(page, from_selector).first
            box = src.bounding_box(timeout=ACTION_TIMEOUT_MS)
            if not box:
                return _err(f"找不到拖动起点元素「{from_selector}」", code="ELEMENT_NOT_FOUND")
            sx = box["x"] + box["width"] / 2
            sy = box["y"] + box["height"] / 2
            if to_selector:
                dst_box = self._locator(page, to_selector).first.bounding_box(timeout=ACTION_TIMEOUT_MS)
                if not dst_box:
                    return _err(f"找不到拖动目标元素「{to_selector}」", code="ELEMENT_NOT_FOUND")
                tx = dst_box["x"] + dst_box["width"] / 2
                ty = dst_box["y"] + dst_box["height"] / 2
            else:
                tx = sx + float(dx or 0)
                ty = sy + float(dy or 0)
            self._record_action("drag", f"拖拽 {from_selector}", rect={"x": round(box["x"]), "y": round(box["y"]), "w": round(box["width"]), "h": round(box["height"])})
            page.mouse.move(sx, sy)
            page.mouse.down()
            page.mouse.move(tx, ty, steps=12)
            page.mouse.up()
            time.sleep(0.2)
            info = self._describe_page()
            self._publish_state(f"拖拽 {from_selector}")
            return _ok({"result": f"已拖拽「{from_selector}」", **info})
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except Exception as e:
            return _err(f"拖拽失败：{e}", code="ACTION_FAILED")

    def request_takeover(self, reason: str = "请完成人工操作（如登录/验证码）后点击交回 Agent", timeout_s: int = 300, ctx=None) -> str:
        """Agent 主动暂停并请求用户在右侧沙箱浏览器中完成登录/验证码，用户点「交回 Agent」后无缝恢复。"""
        def _enter():
            self._ensure()
            self._manual = True
            self._takeover_reason = str(reason or "请手动操作后交回 Agent")[:200]
            self._released.clear()
            self._record_action("takeover", f"等待人工接管：{self._takeover_reason}")
            self._publish_state("等待人工接管")
            return True
        try:
            self._call(_enter)
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except Exception as e:
            return _err(f"请求人工接管失败：{e}", code="ACTION_FAILED")

        deadline = time.monotonic() + max(10, min(600, int(timeout_s or 300)))
        cancel = getattr(ctx, "cancel_event", None)
        while not self._released.wait(0.25):
            if cancel is not None and cancel.is_set():
                return _err("任务已停止，结束等待人工接管")
            if time.monotonic() >= deadline:
                return _err("等待人工接管超时，用户尚未交回控制权", "可提醒用户在右侧浏览器点击「交回 Agent」后继续", code="TAKEOVER_TIMEOUT")
        return self._call(lambda: _ok({"result": "用户已完成操作并交回控制权", **self._describe_page()}))

    @_serialized
    def snapshot(self):
        try:
            self._ensure()
            return _ok(self._describe_page())
        except BrowserUnavailable as error:
            return _unavailable_err(error)
        except Exception as error:
            return _err(f"读取页面失败：{error}", code="ACTION_FAILED")

    @_serialized
    def press(self,key):
        try:
            if key not in ("Enter","Tab","Escape","ArrowDown","ArrowUp","PageDown","PageUp","Space"):
                return _err("不支持此按键")
            self._ensure().keyboard.press(key)
            self._publish_state("按键")
            return _ok(self._describe_page())
        except BrowserUnavailable as error:
            return _unavailable_err(error)
        except Exception as error:return _err(f"按键失败：{error}", code="ACTION_FAILED")

    def _shot_to_path(self, png: bytes, to_path: str, ctx) -> tuple:
        """把截图写进工作区（含 attachments/ 等桥接前缀）。返回 (相对路径, None) 或 (None, 失败信封)。

        路径安全与 read_file/write_file 同一套 _resolve：截图能落盘，不代表
        能往工作区外写文件。
        """
        import os  # 延迟导入：与 read_file 那条路径同口径，优先走 code_tools 的解析
        from code_tools import _bridge_roots, _resolve, _ws  # 延迟导入防循环
        try:
            target = _resolve(to_path, _ws(ctx), _bridge_roots(ctx))
        except ValueError as e:
            return None, _err(str(e), "to_path 用工作区相对路径，如 shots/login.png",
                              code="PATH_DENIED")
        try:
            # 原子写（先 tmp 再 replace）：agent 可能在截图落盘后立刻 read/analyze，
            # 不能让它读到半张图。tmp 名带 pid，多会话并发写同名路径也不互相踩。
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_name(f"{target.name}.tmp{os.getpid()}")
            tmp.write_bytes(png)
            os.replace(tmp, target)
        except OSError as e:
            return None, _err(f"截图写入失败：{e}", "换一个 to_path（确认目录可写）", code="WRITE_FAILED")
        return to_path.replace("\\", "/"), None

    @_serialized
    def screenshot(self, to_path: str = "", ctx=None) -> str:
        try:
            page = self._ensure()
            png = page.screenshot(type="png")
            self._publish_state("截图")
            import base64
            # 挂在管理器上（ctx.browser.last_shot_b64）：analyze_image 的浏览器
            # 回退路径靠它把这张截图交给视觉模型——图片本体不进对话文本。
            self.last_shot_b64 = base64.b64encode(png).decode()
            payload = {"url": page.url, "size": len(png)}
            if to_path:
                saved, fail = self._shot_to_path(png, str(to_path), ctx)
                if fail:
                    return fail
                payload["path"] = saved
                payload["result"] = (f"已采集页面并保存到 {saved}。看这张图："
                                     f"analyze_image(path=\"{saved}\")；同一张图要反复看时用文件路径，"
                                     "比依赖「最新截图」更稳。")
            else:
                payload["result"] = ("已采集页面供视觉分析；用户可在独立浏览器窗口直接操作。"
                                     "请立刻调用 analyze_image 查看页面内容，再决定下一步；"
                                     "若要反复查看或留着比对，下次传 to_path 存到工作区。")
            return _ok(payload)
        except BrowserUnavailable as e:
            return _unavailable_err(e)
        except RuntimeError as e:
            return _err(str(e))
        except Exception as e:
            return _err(f"截图失败：{e}", "页面可能仍在加载；先 browser_snapshot 确认页面状态",
                        code="ACTION_FAILED")


# ---------------------------------------------------------------------------
# 工具包装：给 TOOL_REGISTRY 的入口（ctx.browser 由 agent.py 注入 BrowserManager）
# ---------------------------------------------------------------------------

def _ctx_browser(ctx):
    mgr = getattr(ctx, "browser", None) if ctx is not None else None
    if mgr is None:
        return None, _err("浏览器会话不可用（系统内部问题）", "重试一次；持续失败请联系部署者")
    return mgr, None


def browser_open(url: str, ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("open",ctx,url)


def browser_click(selector: str, ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("click",ctx,selector)


def browser_type(selector: str, text: str, mode: str = "type", ctx=None) -> str:
    # 兼容旧的位置调用 browser_type(sel, text, ctx)：第三个位置参数 histórico 是 ctx，
    # 不是 mode。判据是「传了第三个参数但它不是字符串」——mode 只可能是 str。
    if ctx is None and mode is not None and not isinstance(mode, str):
        ctx, mode = mode, "type"
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("type_text",ctx,selector,text,mode)


def browser_screenshot(to_path: str = "", ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("screenshot",ctx,to_path)


BROWSER_TOOL_SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": "browser_open",
            "description": "打开真实可操作的 Chromium 窗口（会话独立登录态；用户可手动接管）。"
                           "什么时候用：验证前端/接口改动、自动登录或操作网页、上网调研（需要看真实渲染效果的站点）。"
                           "返回页面标题、URL、标题层级、按钮与输入框摘要，帮你决定下一步点哪/填哪。"
                           "示例：{\"url\": \"http://localhost:8000\"}。",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "完整 URL，须带 http:// 或 https://"},
                },
                "required": ["url"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_click",
            "description": "点击当前页面上的元素（按钮/链接）。selector 优先直接写元素可见文字（如 '登录'，"
                           "自动按文本匹配）；也支持 css=/xpath=/text= 前缀语法。点击后返回新的页面摘要。"
                           "示例：{\"selector\": \"登录\"}。",
            "parameters": {
                "type": "object",
                "properties": {
                    "selector": {"type": "string", "description": "元素的可见文字，或 css=/xpath=/text= 前缀的 selector"},
                },
                "required": ["selector"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_type",
            "description": "向输入框填入文字（登录表单、搜索框等）。selector 用 browser_snapshot 返回的 "
                           "inputs/forms 里的 name、id、placeholder 或 label（比猜文字可靠）。"
                           "默认逐字输入（走完整键盘事件，兼容监听 keydown/blur 的表单）；"
                           "填完会**读回校验**，值没真的进框就返回 INPUT_NOT_EFFECTIVE——"
                           "此时不要接着点登录，先按 hint 换定位方式或 mode。"
                           "密码等敏感值不要写明文——用环境变量引用：text 传 \"env:LOGIN_PASSWORD\"，"
                           "部署环境设置该变量后自动取值，密码不进入对话记录。"
                           "示例：{\"selector\": \"input[name=username]\", \"text\": \"alice\"}、"
                           "{\"selector\": \"input[type=password]\", \"text\": \"env:LOGIN_PASSWORD\"}。",
            "parameters": {
                "type": "object",
                "properties": {
                    "selector": {"type": "string", "description": "输入框的 name/id/placeholder/label，或引擎前缀 selector"},
                    "text": {"type": "string", "description": "要输入的内容；敏感值用 env:变量名 引用环境变量"},
                    "mode": {"type": "string",
                             "description": "type（默认，逐字输入，触发完整键盘事件）/ fill（直接写值，快但可能不触发键盘监听）"},
                },
                "required": ["selector", "text"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_screenshot",
            "description": "仅为视觉分析采集当前页面，不向右侧面板追加截图。你自己看不到像素——"
                           "截完图【必须紧接着调用 analyze_image】读取页面内容再决定下一步。"
                           "什么时候用：browser_open/click/type 返回的摘要不足以判断页面状态时、"
                           "验证渲染效果时、需要读验证码/弹窗内容时。"
                           "建议传 to_path 把截图存进工作区（如 shots/login.png），之后用 "
                           "analyze_image(path=...) 反复看——同一张图比对前后变化、或者后面"
                           "才需要回看时，「最新截图」那一路会被下一次截图覆盖。",
            "parameters": {
                "type": "object",
                "properties": {
                    "to_path": {"type": "string",
                                "description": "可选：把截图保存到工作区的这个相对路径（png），"
                                               "如 shots/login.png；父目录会自动创建"},
                },
                "required": [],
            },
        },
    },
]

BROWSER_TOOL_REGISTRY = {
    "browser_open": browser_open,
    "browser_click": browser_click,
    "browser_type": browser_type,
    "browser_screenshot": browser_screenshot,
}

# 只读性：open 与 screenshot 不改网页状态（但出网/拉起浏览器，不并行）；
# click/type 会改变页面状态，非只读。
BROWSER_TOOL_READ_ONLY = {
    "browser_open": False,
    "browser_click": False,
    "browser_type": False,
    "browser_screenshot": False,
}


def browser_snapshot(ctx=None):
    mgr,err=_ctx_browser(ctx)
    return err if err else mgr.tool_call("snapshot",ctx)


def browser_press(key,ctx=None):
    mgr,err=_ctx_browser(ctx)
    return err if err else mgr.tool_call("press",ctx,key)


def browser_eval(expression: str, ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("eval_js", ctx, expression)


def browser_network(url_filter: str = "", limit: int = 20, ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("network", ctx, url_filter, limit)


def browser_console(limit: int = 30, ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("console", ctx, limit)


def browser_wait(selector: str = "", text: str = "", timeout_ms: int = 8000, ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("wait_for", ctx, selector, text, timeout_ms)


def browser_scroll(direction: str = "down", amount: int = 600, ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("scroll", ctx, direction, amount)


def browser_drag(from_selector: str, to_selector: str = "", dx: int = 0, dy: int = 0, ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.tool_call("drag", ctx, from_selector, to_selector, dx, dy)


def browser_request_takeover(reason: str = "请完成登录或验证码后点击交回 Agent", timeout_s: int = 300, ctx=None) -> str:
    mgr, err = _ctx_browser(ctx)
    return err if err else mgr.request_takeover(reason=reason, timeout_s=timeout_s, ctx=ctx)


BROWSER_TOOL_REGISTRY.update(
    browser_snapshot=browser_snapshot,
    browser_press=browser_press,
    browser_eval=browser_eval,
    browser_network=browser_network,
    browser_console=browser_console,
    browser_wait=browser_wait,
    browser_scroll=browser_scroll,
    browser_drag=browser_drag,
    browser_request_takeover=browser_request_takeover,
)
BROWSER_TOOL_READ_ONLY.update(
    browser_snapshot=False,
    browser_press=False,
    browser_eval=False,
    browser_network=False,
    browser_console=False,
    browser_wait=False,
    browser_scroll=False,
    browser_drag=False,
    browser_request_takeover=False,
)
BROWSER_TOOL_SCHEMAS.extend([
    {"type":"function","function":{"name":"browser_snapshot","description":"读取当前浏览器页面标题、可交互元素引用（@e1, @e2...）、按钮和输入框摘要，无需截图。点击/输入时优先直接传 @eN 引用，最稳最省 token。","parameters":{"type":"object","properties":{}}}},
    {"type":"function","function":{"name":"browser_press","description":"在当前页面按键，如 Enter 提交、Tab 切换、PageDown 滚动。","parameters":{"type":"object","properties":{"key":{"type":"string","enum":["Enter","Tab","Escape","ArrowDown","ArrowUp","PageDown","PageUp","Space"]}},"required":["key"]}}},
    {"type":"function","function":{"name":"browser_eval","description":"在当前沙箱浏览器页面执行 JavaScript 表达式或箭头函数，用于读取 SPA 状态、检查 DOM、或读写 localStorage/sessionStorage（如测试环境注入 token）。","parameters":{"type":"object","properties":{"expression":{"type":"string","description":"合法 JS 表达式或函数，如 `() => localStorage.getItem('token')`"}},"required":["expression"]}}},
    {"type":"function","function":{"name":"browser_network","description":"查看内置浏览器最近捕获的 XHR/Fetch/API 网络请求与响应状态码、JSON 预览，排查接口问题无需另写脚本。","parameters":{"type":"object","properties":{"url_filter":{"type":"string","description":"可选：按 URL 子串过滤，如 `/api/report`"},"limit":{"type":"integer","description":"最多返回条数，默认 20"}}}}},
    {"type":"function","function":{"name":"browser_console","description":"查看内置浏览器最近的控制台日志（console.error/warn/info、PageError、HTTP 4xx/5xx）。","parameters":{"type":"object","properties":{"limit":{"type":"integer","description":"最多返回条数，默认 30"}}}}},
    {"type":"function","function":{"name":"browser_wait","description":"等待页面指定元素、文案出现，或留空等待网络空闲（networkidle）。","parameters":{"type":"object","properties":{"selector":{"type":"string","description":"可选：元素 @eN 引用或选择器"},"text":{"type":"string","description":"可选：等待出现的可见文案"},"timeout_ms":{"type":"integer","description":"超时毫秒，默认 8000"}}}}},
    {"type":"function","function":{"name":"browser_scroll","description":"滚动当前浏览器页面（down/up/top/bottom）并返回最新页面摘要。","parameters":{"type":"object","properties":{"direction":{"type":"string","enum":["down","up","top","bottom"]},"amount":{"type":"integer","description":"像素步长，默认 600"}}}}},
    {"type":"function","function":{"name":"browser_drag","description":"拖拽页面元素到目标元素或按 (dx, dy) 像素偏移拖动。","parameters":{"type":"object","properties":{"from_selector":{"type":"string","description":"起点元素（支持 @eN 或选择器）"},"to_selector":{"type":"string","description":"可选：目标元素"},"dx":{"type":"integer","description":"可选：水平偏移像素"},"dy":{"type":"integer","description":"可选：垂直偏移像素"}},"required":["from_selector"]}}},
    {"type":"function","function":{"name":"browser_request_takeover","description":"当遇到需要人工登录、双因素认证或验证码/安全滑块时调用：暂停等待用户在右侧沙箱浏览器里完成操作并点击「交回 Agent」，完成后自动复用登录态继续执行。","parameters":{"type":"object","properties":{"reason":{"type":"string","description":"告诉用户需要完成什么操作，如「请完成登录页安全滑块验证后点击交回 Agent」"},"timeout_s":{"type":"integer","description":"等待超时秒数，默认 300"}}}}},
])
