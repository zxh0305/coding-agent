"""Lightweight Paramiko-based SSH local port forwarding tunnel for database connections."""
from __future__ import annotations

import select
import socket
import socketserver
import threading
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
    """Transparent DB connection proxy that closes the attached SSH tunnel on close()."""

    def __init__(self, conn, tunnel: SSHTunnel) -> None:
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
            tunnel.stop()


def wrap_connection(conn, tunnel: SSHTunnel):
    return _TunneledConnection(conn, tunnel)
