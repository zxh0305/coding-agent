"""LegacyShim：把既有 http.server Handler 的传输面换成内存缓冲，供 FastAPI 进程内调用。

为什么要有它
------------
routes/* 的 59 个端点都是 SimpleHTTPRequestHandler 风格（``self._json`` /
``self.wfile.write`` / ``self.headers`` / ``self._body`` …），URL 契约、分支顺序、
404/405/413 语义与大量单测都绑在这套接口上。第一层改造只换「传输与运行时」：
把「谁来驱动这个 Handler」从 ThreadingHTTPServer 换成 FastAPI —— 于是需要一个
不碰 socket 的 Handler：

  * 请求面：command / path / headers / rfile 由 FastAPI 的 Request 填好；
  * 响应面：send_response / send_header / end_headers / wfile.write 写进内存缓冲
    （或调用方给的流式 writer），由调用方组装成 Starlette Response。

路由与业务一行不改：LegacyShim 直接继承 app.Handler（含全部 mixin 与 HandlerBase），
只覆盖传输层方法。真正需要 async 的两个端点（SSE events、/api/terminal 流式）不走
这里，由 server/sse.py 与 server/app.py 的原生路由承载。
"""

from __future__ import annotations

import io
import sys
from pathlib import Path
from typing import Callable

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

import app as legacy_app  # noqa: E402  （导入即装配：install_service_hooks）


class StreamWriter:
    """流式响应的 wfile：write() 把字节交给回调（FastAPI 侧塞进 asyncio.Queue）。"""

    def __init__(self, put: Callable[[bytes], None]):
        self._put = put

    def write(self, data) -> int:
        if data:
            self._put(bytes(data))
        return len(data)

    def flush(self) -> None:
        pass


class LegacyShim(legacy_app.Handler):
    """既有 Handler 的进程内传输适配器（不走 socket）。

    继承 app.Handler 是为了原样复用 do_GET/do_POST/do_DELETE 分发链、鉴权、
    _json/_body/_query 等全部既有实现；只覆盖传输层（send_response /
    send_header / end_headers / send_error / log_message）并把输出收进内存。
    """

    def __init__(self, method: str, path: str, headers, body: bytes = b"", *,
                 writer=None, on_headers: Callable[[], None] | None = None):
        # 刻意不调用 SimpleHTTPRequestHandler.__init__：它需要一个真实 socket。
        self.command = method.upper()
        self.path = path
        self.request_version = "HTTP/1.1"
        self.headers = headers
        self.rfile = io.BytesIO(body or b"")
        self.wfile = writer if writer is not None else io.BytesIO()
        self.client_address = ("127.0.0.1", 0)
        self.server = None
        self.close_connection = True
        self._cache_control_sent = False
        self._status = 200
        self._resp_headers: list[tuple[str, str]] = []
        self.user = None
        self._on_headers = on_headers

    # ---------- 传输面（覆盖 http.server） ----------

    def send_response(self, code, message=None):
        # 与 BaseHTTPRequestHandler 不同：不写 Server/Date（Starlette 自己加），
        # 也不发头 —— 头统一在 send_header 里收集。
        self._status = int(code)
        self._resp_headers = []
        self._cache_control_sent = False

    def send_header(self, keyword, value):
        if keyword.lower() == "cache-control":
            self._cache_control_sent = True
        self._resp_headers.append((keyword, str(value)))

    def end_headers(self):
        # 与 HandlerBase.end_headers 同一套规则：别名未发过就补一条禁缓存
        # （新 index.html 配旧 app.js 的版本错配教训）。
        if not self._cache_control_sent:
            self._cache_control_sent = True
            self._resp_headers.append(("Cache-Control", "no-cache, must-revalidate"))
        if self._on_headers is not None:
            self._on_headers()

    def send_error(self, code, message=None, explain=None):
        # SimpleHTTPRequestHandler 的默认实现会写 HTML 错误页；本项目所有接口
        # 都是 JSON 契约（前端按 res.json().error 取文案），统一改成 JSON。
        self._json({"error": message or "请求失败", "code": "http_error"}, int(code))

    def log_message(self, fmt, *args):  # 访问日志降级为 DEBUG，不刷屏
        legacy_app.log.debug("HTTP %s", fmt % args)

    def address_string(self):
        return "127.0.0.1"

    # ---------- 驱动 ----------

    def run(self) -> None:
        """按 method 走 legacy 分发链（do_GET/do_POST/do_DELETE/…）。"""
        handler = {
            "GET": self.do_GET,
            "POST": self.do_POST,
            "DELETE": self.do_DELETE,
            "PUT": self.do_PUT,
            "PATCH": self.do_PATCH,
            "HEAD": self.do_HEAD,
            "OPTIONS": self.do_OPTIONS,
        }.get(self.command)
        if handler is None:
            return self._method_not_allowed(self.command)
        handler()

    # ---------- 取结果 ----------

    def result(self) -> tuple[int, list[tuple[str, str]], bytes]:
        """返回 (status, headers, body)。流式 writer 模式下 body 为空。"""
        body = self.wfile.getvalue() if isinstance(self.wfile, io.BytesIO) else b""
        return self._status, list(self._resp_headers), body
