"""豆沙包 Coding Agent 启动入口（FastAPI + uvicorn，第一层改造后的主运行时）。

用法：
    .venv/bin/python backend/server/run.py [端口，默认 8000]

回退：设 AGENT_TRANSPORT=legacy 走旧运行时（ThreadingHTTPServer，backend/app.py），
保留一个版本周期。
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


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    transport = (os.environ.get("AGENT_TRANSPORT") or "fastapi").strip().lower()

    import app as legacy_app  # noqa: E402  （导入即装配：install_service_hooks）

    if transport == "legacy":
        # 回退开关：旧运行时（ThreadingHTTPServer；SSE 每连接一线程）
        sys.argv = [sys.argv[0], str(port)]
        legacy_app.main()
        return

    # 启动前的数据准备/清理/日志/resume_submissions —— 与 legacy 启动完全同一套
    log_file = legacy_app.boot(console=True)

    from server.app import create_app  # noqa: E402

    application = create_app()

    legacy_app.log.info("Web 服务启动 0.0.0.0:%d（FastAPI/uvicorn 单 worker，数据文件 %s）",
                        port, legacy_app.db.DB_PATH)
    print(f"🤖 Agent Demo 已启动:  http://127.0.0.1:{port}   （数据: {legacy_app.db.DB_PATH.name}，"
          f"日志: {log_file}，Ctrl+C 退出）", flush=True)
    for ip in legacy_app._lan_ips():
        print(f"   局域网/外网访问:  http://{ip}:{port}   （已开启用户登录，模型 Key 全局共用）",
              flush=True)

    # 单 worker 是硬约束：事件总线（events.SessionEvents）是进程内内存结构，多 worker
    # 会各持一份 —— SSE 订阅与 publish 落在不同进程，事件静默丢失。传 app 对象（而非
    # import 字符串）天然只跑一个进程；这里显式写死 workers=1 并把约束写在代码上。
    uvicorn.run(application, host="0.0.0.0", port=port, log_level="info", workers=1)


if __name__ == "__main__":
    main()
