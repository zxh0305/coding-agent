"""Lightweight Paramiko-based SSH local port forwarding tunnel for database connections."""
from __future__ import annotations

import atexit
import hashlib
import select
import socket
import socketserver
import threading
import time
from pathlib import Path


class _ForwardServer(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True


def _make_handler(transport, remote_host: str, remote_port: int):
    class _Handler(socketserver.BaseRequestHandler):
        def handle(self) -> None:
            chan = None
            try:
                chan = transport.open_channel(
                    "direct-tcpip",
                    (remote_host, int(remote_port)),
                    self.request.getpeername(),
                )
            except Exception:
                return
            if chan is None:
                return
            try:
                while True:
                    r, _, _ = select.select([self.request, chan], [], [], 30)
                    if not r:
                        continue
                    if self.request in r:
                        data = self.request.recv(4096)
                        if not data:
                            break
                        chan.sendall(data)
                    if chan in r:
                        data = chan.recv(4096)
                        if not data:
                            break
                        self.request.sendall(data)
            except (OSError, EOFError):
                pass
            finally:
                try:
                    chan.close()
                except Exception:
                    pass
    return _Handler


class SSHTunnel:
    """Forwards a local ephemeral 127.0.0.1 port through an SSH bastion to remote_host:remote_port."""

    def __init__(
        self,
        ssh_host: str,
        ssh_port: int,
        ssh_user: str,
        *,
        ssh_password: str = "",
        ssh_key_path: str = "",
        remote_host: str = "127.0.0.1",
        remote_port: int = 5432,
        timeout: float = 8.0,
    ) -> None:
        self.ssh_host = str(ssh_host or "").strip()
        self.ssh_port = int(ssh_port or 22)
        self.ssh_user = str(ssh_user or "").strip()
        self.ssh_password = str(ssh_password or "")
        self.ssh_key_path = str(ssh_key_path or "").strip()
        self.remote_host = str(remote_host or "127.0.0.1").strip()
        self.remote_port = int(remote_port)
        self.timeout = float(timeout)
        self._client = None
        self._server = None
        self._thread = None
        self.local_host = "127.0.0.1"
        self.local_port = 0

    def start(self) -> tuple[str, int]:
        try:
            import paramiko
        except ImportError:
            raise ValueError("SSH 隧道依赖 paramiko 未安装，请安装 requirements-database.txt") from None

        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        kwargs: dict = {
            "hostname": self.ssh_host,
            "port": self.ssh_port,
            "username": self.ssh_user,
            "timeout": self.timeout,
            "banner_timeout": self.timeout,
            "auth_timeout": self.timeout,
            "allow_agent": False,
            "look_for_keys": False,
        }
        if self.ssh_key_path:
            key_file = Path(self.ssh_key_path).expanduser()
            if not key_file.is_file():
                raise ValueError(f"SSH 私钥文件不存在：{self.ssh_key_path}")
            kwargs["key_filename"] = str(key_file)
            if self.ssh_password:
                kwargs["passphrase"] = self.ssh_password
        else:
            kwargs["password"] = self.ssh_password

        try:
            client.connect(**kwargs)
        except paramiko.AuthenticationException:
            client.close()
            raise ValueError("SSH 跳板机认证失败，请检查 SSH 用户名和密码/私钥") from None
        except (socket.timeout, TimeoutError):
            client.close()
            raise ValueError(f"连接 SSH 跳板机超时（{self.ssh_host}:{self.ssh_port}）") from None
        except Exception as exc:
            client.close()
            raise ValueError(f"无法连接 SSH 跳板机（{self.ssh_host}:{self.ssh_port}）：{exc}") from None

        transport = client.get_transport()
        if transport is None or not transport.is_active():
            client.close()
            raise ValueError("SSH 隧道建立失败：传输通道未激活")
        transport.set_keepalive(30)

        server = _ForwardServer(("127.0.0.1", 0), _make_handler(transport, self.remote_host, self.remote_port))
        self.local_port = int(server.server_address[1])
        self._client = client
        self._server = server
        self._thread = threading.Thread(target=server.serve_forever, daemon=True, name=f"ssh-tunnel-{self.local_port}")
        self._thread.start()
        return self.local_host, self.local_port

    def stop(self) -> None:
        server, self._server = self._server, None
        client, self._client = self._client, None
        if server is not None:
            try:
                server.shutdown()
            except Exception:
                pass
            try:
                server.server_close()
            except Exception:
                pass
        if client is not None:
            try:
                client.close()
            except Exception:
                pass


class _TunneledConnection:
    """Transparent DB connection proxy that releases the attached SSH tunnel on close()."""

    def __init__(self, conn, tunnel) -> None:
        object.__setattr__(self, "_conn", conn)
        object.__setattr__(self, "_tunnel", tunnel)

    def __getattr__(self, name: str):
        return getattr(object.__getattribute__(self, "_conn"), name)

    def __setattr__(self, name: str, value) -> None:
        setattr(object.__getattribute__(self, "_conn"), name, value)

    def close(self) -> None:
        conn = object.__getattribute__(self, "_conn")
        tunnel = object.__getattribute__(self, "_tunnel")
        try:
            conn.close()
        finally:
            if hasattr(tunnel, "release"):
                tunnel.release()      # 共享隧道租约：只归还引用，不掐断 SSH 会话
            else:
                tunnel.stop()


def wrap_connection(conn, tunnel):
    return _TunneledConnection(conn, tunnel)


# ---------------------------------------------------------------------------
# 共享 SSH 隧道：同一跳板机+目标库的多次查询复用同一条 SSH 连接
# ---------------------------------------------------------------------------
# 背景：Agent 的 database_query 走 databases.query，每次查询都会新建数据库连接
# （不走 database_runtime 的连接池），SSH 连接上每次都要重做一遍 paramiko 握手
# 才拿到本地转发端口——远端库上单次代价可达数秒，一个回合连查 10 条互不相同
# 的 SQL 就是 10 次握手（SQL 结果缓存只在"同一条 SQL 重复出现"时命中，救不了）。
# 隧道本身只是纯 TCP 转发、不持有数据库会话状态，可以安全共享：按
# (跳板机, 凭据指纹, 目标库) 复用隧道，引用计数归零后留一段空闲时间再回收；
# 数据库连接关闭时只归还引用，不立刻掐断底层 SSH 会话。
_IDLE_TTL_S = 120.0
_REAP_INTERVAL_S = 30.0
_SHARED: dict[tuple, dict] = {}
_SHARED_LOCK = threading.Lock()
_REAPER_STARTED = False


class TunnelLease:
    """共享隧道的一次租约：address 给本地转发地址，release() 归还引用（幂等）。"""

    def __init__(self, key: tuple, tunnel: SSHTunnel) -> None:
        self._key = key
        self._tunnel = tunnel
        self._released = False

    @property
    def address(self) -> tuple[str, int]:
        return self._tunnel.local_host, self._tunnel.local_port

    def release(self) -> None:
        if self._released:
            return
        self._released = True
        _release(self._key)


def _tunnel_key(ssh_host, ssh_port, ssh_user, ssh_password, ssh_key_path,
                remote_host, remote_port) -> tuple:
    pw = hashlib.sha1(str(ssh_password or "").encode("utf-8", errors="ignore")).hexdigest() if ssh_password else ""
    return (str(ssh_host or "").strip(), int(ssh_port or 22), str(ssh_user or "").strip(),
            pw, str(ssh_key_path or "").strip(),
            str(remote_host or "127.0.0.1").strip(), int(remote_port))


def _alive(tunnel) -> bool:
    client = getattr(tunnel, "_client", None)
    server = getattr(tunnel, "_server", None)
    if client is None or server is None:
        return False
    try:
        transport = client.get_transport()
        return bool(transport is not None and transport.is_active())
    except Exception:
        return False


def _reap_shared(now: float | None = None) -> None:
    """回收空闲超时或已失效的共享隧道（仍有租约在用的不动）。"""
    now = time.monotonic() if now is None else now
    stale: list = []
    with _SHARED_LOCK:
        for key, entry in list(_SHARED.items()):
            if entry["refs"] > 0:
                continue
            if now - entry["used"] > _IDLE_TTL_S or not _alive(entry["tunnel"]):
                _SHARED.pop(key, None)
                stale.append(entry["tunnel"])
    for tunnel in stale:
        try:
            tunnel.stop()
        except Exception:
            pass


def _ensure_reaper() -> None:
    global _REAPER_STARTED
    with _SHARED_LOCK:
        if _REAPER_STARTED:
            return
        _REAPER_STARTED = True

    def _loop():
        while True:
            threading.Event().wait(_REAP_INTERVAL_S)
            try:
                _reap_shared()
            except Exception:
                pass

    threading.Thread(target=_loop, daemon=True, name="ssh-tunnel-cleanup").start()


def _release(key: tuple) -> None:
    with _SHARED_LOCK:
        entry = _SHARED.get(key)
        if entry is None:
            return
        entry["refs"] = max(0, entry["refs"] - 1)
        entry["used"] = time.monotonic()


def acquire_tunnel(ssh_host, ssh_port, ssh_user, *, ssh_password: str = "",
                   ssh_key_path: str = "", remote_host: str = "127.0.0.1",
                   remote_port: int = 5432, timeout: float = 8.0) -> TunnelLease:
    """获取一条（可能复用的）SSH 隧道租约；同一跳板机+目标库共享同一条 SSH 会话。"""
    _ensure_reaper()
    key = _tunnel_key(ssh_host, ssh_port, ssh_user, ssh_password, ssh_key_path,
                      remote_host, remote_port)
    while True:
        stale = None
        with _SHARED_LOCK:
            entry = _SHARED.get(key)
            if entry is not None:
                if _alive(entry["tunnel"]):
                    entry["refs"] += 1
                    entry["used"] = time.monotonic()
                    return TunnelLease(key, entry["tunnel"])
                stale = _SHARED.pop(key)["tunnel"]
        if stale is not None:
            try:
                stale.stop()
            except Exception:
                pass
        tunnel = SSHTunnel(ssh_host, ssh_port, ssh_user, ssh_password=ssh_password,
                           ssh_key_path=ssh_key_path, remote_host=remote_host,
                           remote_port=remote_port, timeout=timeout)
        tunnel.start()          # 失败直接抛 ValueError，不缓存半成品
        with _SHARED_LOCK:
            if key not in _SHARED:
                _SHARED[key] = {"tunnel": tunnel, "refs": 1, "used": time.monotonic()}
                return TunnelLease(key, tunnel)
        # 竞态：别的线程先建好了隧道，丢掉自己这条，下一轮直接复用它
        try:
            tunnel.stop()
        except Exception:
            pass


def close_shared_tunnels() -> None:
    """关闭全部共享隧道（进程退出 / 测试清理用）。"""
    with _SHARED_LOCK:
        tunnels = [entry["tunnel"] for entry in _SHARED.values()]
        _SHARED.clear()
    for tunnel in tunnels:
        try:
            tunnel.stop()
        except Exception:
            pass


atexit.register(close_shared_tunnels)
