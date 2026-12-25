"""WebSocket 真 PTY 终端（POSIX pty.fork + asyncio + TIOCSWINSZ resize）。

对比旧版 POST+SSE 假终端的核心收益：
- 双向原始字节流，支持 vim / top / htop / 交互式 CLI；
- Ctrl+C（\\x03）直接由内核 PTY 向前台进程组发送 SIGINT，仅终止当前命令，
  不杀 bash 进程、不丢失环境变量与当前目录；
- 支持 JSON 控制帧 {"type": "resize", "rows": R, "cols": C} 实时同步终端行列数。
"""

from __future__ import annotations

import asyncio
import fcntl
import json
import os
import pty
import signal
import struct
import subprocess
import termios
from pathlib import Path

from fastapi import WebSocket, WebSocketDisconnect


def set_pty_winsize(fd: int, rows: int, cols: int) -> None:
    """设置 PTY 窗口行列数（对应 xterm.js FitAddon）。"""
    rows = max(4, min(int(rows), 200))
    cols = max(10, min(int(cols), 500))
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)


async def handle_pty_websocket(
    websocket: WebSocket,
    cwd: Path,
    *,
    shell: str | None = None,
    rows: int = 28,
    cols: int = 100,
) -> None:
    """接管一条已鉴权的 WebSocket 连接，挂载真实交互式 PTY shell。

    使用 pty.openpty() + subprocess.Popen(start_new_session=True) 而非 pty.fork()，
    避免多线程 uvicorn 进程下的 fork 死锁风险。
    """
    await websocket.accept()
    work_dir = str(cwd.resolve()) if cwd.exists() else str(Path.home())
    shell_bin = shell or os.environ.get("SHELL") or "/bin/zsh"
    if not os.path.exists(shell_bin):
        shell_bin = "/bin/bash"

    master_fd, slave_fd = pty.openpty()
    try:
        set_pty_winsize(slave_fd, rows, cols)
    except OSError:
        pass

    env = dict(os.environ)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"

    def _setup_ctty() -> None:
        os.setsid()
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)

    proc = subprocess.Popen(
        [shell_bin, "-i"],
        cwd=work_dir,
        env=env,
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        preexec_fn=_setup_ctty,
        close_fds=True,
    )
    os.close(slave_fd)
    pid = proc.pid

    loop = asyncio.get_running_loop()
    out_queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=256)

    def _on_pty_readable() -> None:
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            loop.remove_reader(master_fd)
            try:
                out_queue.put_nowait(None)
            except asyncio.QueueFull:
                pass
            return
        try:
            out_queue.put_nowait(chunk)
        except asyncio.QueueFull:
            pass

    loop.add_reader(master_fd, _on_pty_readable)

    async def pty_to_ws() -> None:
        while True:
            data = await out_queue.get()
            if data is None:
                break
            await websocket.send_bytes(data)

    async def ws_to_pty() -> None:
        try:
            while True:
                msg = await websocket.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                if msg.get("bytes") is not None:
                    os.write(master_fd, msg["bytes"])
                elif msg.get("text") is not None:
                    raw = msg["text"]
                    # 约定：以 '{' 开头且带 type='resize' 的 JSON 帧作为控制帧处理
                    if raw.startswith("{"):
                        try:
                            ctrl = json.loads(raw)
                            if isinstance(ctrl, dict) and ctrl.get("type") == "resize":
                                set_pty_winsize(master_fd, ctrl.get("rows", 28), ctrl.get("cols", 100))
                                continue
                        except (ValueError, OSError):
                            pass
                    os.write(master_fd, raw.encode("utf-8"))
        except WebSocketDisconnect:
            pass

    t_out = asyncio.create_task(pty_to_ws())
    t_in = asyncio.create_task(ws_to_pty())
    try:
        _, pending = await asyncio.wait([t_out, t_in], return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
    finally:
        try:
            loop.remove_reader(master_fd)
        except Exception:
            pass
        try:
            os.close(master_fd)
        except OSError:
            pass
        try:
            os.killpg(os.getpgid(pid), signal.SIGHUP)
        except ProcessLookupError:
            pass
        except OSError:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            pass
