"""豆沙包 Coding Agent v2 启动入口（FastAPI + uvicorn + React 19 + 真 PTY）。

用法：
    .venv/bin/python backend/server/run.py [端口，默认 8000]
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

# macOS Framework Python 默认未绑定系统根证书，补齐 SSL_CERT_FILE 避免上游 LLM HTTPS 报 TLS 校验失败
if not os.environ.get("SSL_CERT_FILE") and Path("/etc/ssl/cert.pem").exists():
    os.environ["SSL_CERT_FILE"] = "/etc/ssl/cert.pem"

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import uvicorn  # noqa: E402
from server.app import create_app  # noqa: E402

app = create_app(enable_legacy_bridge=True)


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info")


if __name__ == "__main__":
    main()
