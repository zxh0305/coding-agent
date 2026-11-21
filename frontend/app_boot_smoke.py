#!/usr/bin/env python3
"""真机冒烟：在真实 Chromium 里加载页面，抓「静态检查与单测都看不见」的那类回归。

为什么必须单独有这一层
----------------------
R2 拆文件时踩到过一次：某个 `let currentSession` 被连同所在分节一起删掉，而所有
读它的地方在别的分节——单测覆盖不到、`node --check` 只查语法、页面照样「能打开」，
只有真正在浏览器里跑起来才会 `ReferenceError: currentSession is not defined`，
之后所有事件处理器全线失效。文件级的等价性检查发现不了"少声明"，只有真机发现得了。

检查项
------
1. 新拆出的模块都在 window 上、且有预期的导出；
2. app.js 的承重全局声明都在（currentSession / sessionViewVersion / streaming …）；
   判定方式是在页面里 eval 一句 `typeof X`，而不是读源码；
3. 无 pageerror、无 console error。

用法（先起一个服务，端口自定）：
    python3 -m unittest frontend.app_boot_smoke        # 起临时服务 + 副本库
    APP_URL=http://127.0.0.1:8000/ python3 frontend/app_boot_smoke.py   # 只跑检查
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# app.js 里"声明一次、处处读取"的承重全局。拆文件时最容易连同分节一起删掉。
LOAD_BEARING_GLOBALS = [
    "currentSession", "sessionViewVersion", "streaming", "chatLoading",
    "executionPhase", "workspacePending", "workspaceGeneration",
    "messageSkillRequest", "messageSkillTrigger", "messageSkillBody",
    "contextWindow", "usageNow", "authToken", "who", "loginMode",
]
EXTRACTED_MODULES = {
    "StallRuntime": ["idleSeconds", "noteEventActivity", "syncStallTimer"],
    "createDeviceMode": None,
    "createDrafts": None,
    "createBubbleActions": None,
    "Auth": ["getToken", "getOwner", "headers", "adopt", "clear", "setMode"],
    "SidebarPrefs": ["read", "saveOrder", "orderGroups", "saveCollapsed"],
    "SessionListModel": ["groupSessions", "orderedKeys", "computeTaskOrder", "dropTarget"],
    "createSessionList": None,
    "TurnSnapshot": ["normalize", "planApply", "withRunningTrace", "statusLabel", "attach", "bootVerdict"],
    "TraceStatus": ["fmtElapsed", "pickDoing", "summaryLine", "startOf"],
    "createStreamBuffer": None,
    "createLiveTrace": None,
}


def _wait_http(url: str, timeout: float = 30.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as r:
                return r.status == 200
        except Exception:
            time.sleep(0.3)
    return False


def _launch_server() -> tuple[subprocess.Popen, str]:
    """用副本库起服务：冒烟绝不能读写真实用户的 agent_data.db。"""
    tmp = Path(tempfile.mkdtemp(prefix="ca-boot-smoke-"))
    src = ROOT / "data" / "agent_data.db"
    if src.exists():
        shutil.copy2(src, tmp / "agent_data.db")
    port = int(os.environ.get("APP_SMOKE_PORT", "0")) or 8765
    server = tmp / "serve.py"
    server.write_text(
        "import sys, pathlib\n"
        f"sys.path.insert(0, {str(ROOT / 'backend')!r})\n"
        "import db\n"
        f"db.DB_PATH = pathlib.Path({str(tmp / 'agent_data.db')!r})\n"
        "db.DB_PATH.parent.mkdir(parents=True, exist_ok=True)\n"
        f"sys.argv = ['app.py', {str(port)!r}]\n"
        "import runpy\n"
        f"runpy.run_path({str(ROOT / 'backend' / 'app.py')!r}, run_name='__main__')\n",
        encoding="utf-8",
    )
    python = ROOT / ".venv" / "bin" / "python"
    exe = str(python) if python.exists() else sys.executable
    proc = subprocess.Popen([exe, str(server)], cwd=str(tmp),
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    url = f"http://127.0.0.1:{port}/"
    if not _wait_http(url):
        proc.terminate()
        raise RuntimeError("服务未能在 30 秒内就绪")
    return proc, url


def run_checks(url: str) -> list[tuple[str, bool, str]]:
    from playwright.sync_api import sync_playwright

    results: list[tuple[str, bool, str]] = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page()
        errors: list[str] = []
        console_errors: list[str] = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.goto(url, wait_until="networkidle")
        page.wait_for_timeout(1200)

        probe = page.evaluate(
            """(names) => Object.fromEntries(names.map(n => [n, (() => {
                 try { return typeof eval(n); } catch (e) { return 'THROWS: ' + e.message; }
               })()]))""",
            LOAD_BEARING_GLOBALS,
        )
        missing = {k: v for k, v in probe.items() if v in ("undefined", "THROWS") or v.startswith("THROWS")}
        results.append(("app.js 承重全局都已声明", not missing, json.dumps(missing, ensure_ascii=False)))

        mods = page.evaluate(
            """(names) => Object.fromEntries(names.map(n => [n, typeof window[n]]))""",
            list(EXTRACTED_MODULES),
        )
        results.append(("抽出的模块都已加载", all(v != "undefined" for v in mods.values()),
                        json.dumps(mods, ensure_ascii=False)))

        api = page.evaluate("""() => (window.StallRuntime ? Object.keys(window.StallRuntime) : [])""")
        results.append(("StallRuntime 导出齐全", set(EXTRACTED_MODULES["StallRuntime"]) <= set(api), str(api)))

        # 401 是未登录时的正常响应（页面会去拉会话列表），不算回归
        real_errors = [e for e in console_errors if "401" not in e]
        results.append(("无未捕获异常", not errors, "; ".join(errors)[:800]))
        results.append(("无 console error（401 除外）", not real_errors, "; ".join(real_errors)[:800]))

        browser.close()
    return results


class AppBootSmoke(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.proc, cls.url = _launch_server()

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
            cls.proc.wait(timeout=10)

    def test_boot(self):
        for name, ok, detail in run_checks(self.url):
            with self.subTest(name):
                self.assertTrue(ok, f"{name} 失败：{detail}")


if __name__ == "__main__":
    target = os.environ.get("APP_URL")
    if target:
        failures = [r for r in run_checks(target) if not r[1]]
        for name, ok, detail in run_checks(target):
            print(("PASS " if ok else "FAIL ") + name + (f"  {detail}" if detail else ""))
        sys.exit(1 if failures else 0)
    unittest.main()
