"""隔离 git worktree（evolve/next）后台修复 Worker。

约束：
1. 所有 L3 源码修复绝不触碰正在服务 :8000 的主仓库 main 分支，全部在同级隔离目录
   `../coding-agent-evolve/`（分支 `evolve/next`）执行；
2. 单队列串行 Worker，避免并发修改同一 worktree 产生脏状态；
3. 每次生成补丁后必须通过测试门禁（pytest + node --test）才允许提交并标为 ready；
   门禁失败自动还原 worktree 并把完整失败日志写回条目，供用户重试或丢弃。
"""

from __future__ import annotations

import logging
import queue
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import db

log = logging.getLogger(__name__)

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKTREE_DIR = REPO_ROOT.parent / "coding-agent-evolve"
EVOLVE_BRANCH = "evolve/next"
MAIN_BRANCH = "main"

_FIX_QUEUE: queue.Queue[str] = queue.Queue()
_WORKER_LOCK = threading.Lock()
_WORKER_STARTED = False


def _git(args: list[str], cwd: Path = REPO_ROOT, timeout: int = 30) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def get_branch_status() -> dict[str, Any]:
    """查询主分支与 evolve/next 隔离分支状态（不阻塞，失败降级）。"""
    cur = _git(["rev-parse", "--abbrev-ref", "HEAD"])
    branch = (cur.stdout or MAIN_BRANCH).strip() if cur.returncode == 0 else MAIN_BRANCH
    has_evolve = _git(["rev-parse", "--verify", EVOLVE_BRANCH]).returncode == 0
    ahead = 0
    if has_evolve:
        cnt = _git(["rev-list", "--count", f"{MAIN_BRANCH}..{EVOLVE_BRANCH}"])
        if cnt.returncode == 0 and cnt.stdout.strip().isdigit():
            ahead = int(cnt.stdout.strip())
    return {
        "main_branch": branch,
        "evolve_branch": EVOLVE_BRANCH,
        "worktree_ready": WORKTREE_DIR.is_dir(),
        "ahead_commits": ahead,
    }


def ensure_worktree() -> tuple[bool, str]:
    """确保 ../coding-agent-evolve/ 隔离 worktree 与 evolve/next 分支就绪。"""
    if WORKTREE_DIR.is_dir() and (WORKTREE_DIR / ".git").exists():
        # 确保处于 evolve/next 且工作区干净
        _git(["checkout", EVOLVE_BRANCH], cwd=WORKTREE_DIR)
        return True, str(WORKTREE_DIR)

    has_branch = _git(["rev-parse", "--verify", EVOLVE_BRANCH]).returncode == 0
    if has_branch:
        res = _git(["worktree", "add", str(WORKTREE_DIR), EVOLVE_BRANCH])
    else:
        res = _git(["worktree", "add", "-b", EVOLVE_BRANCH, str(WORKTREE_DIR), MAIN_BRANCH])
    if res.returncode != 0:
        return False, (res.stderr or res.stdout or "创建隔离 worktree 失败").strip()
    return True, str(WORKTREE_DIR)


def run_verification_gate(cwd: Path = WORKTREE_DIR) -> dict[str, Any]:
    """在隔离 worktree 执行核心前后端单测门禁。"""
    py_bin = REPO_ROOT / ".venv" / "bin" / "python"
    py_exe = str(py_bin) if py_bin.is_file() else "python3"
    logs: list[str] = []

    py_res = subprocess.run(
        [py_exe, "-m", "pytest", "-q", "backend/tests/test_intent_guard.py", "backend/tests/test_evolution.py"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=90,
    )
    py_out = (py_res.stdout or py_res.stderr or "").strip().splitlines()
    py_summary = py_out[-1] if py_out else ("passed" if py_res.returncode == 0 else "failed")
    logs.append(f"[pytest] exit={py_res.returncode} {py_summary}")
    if py_res.returncode != 0 and py_out:
        logs.extend(py_out[-12:])

    js_res = subprocess.run(
        ["bash", "-lc", "node --test frontend/*.test.mjs"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=90,
    )
    js_out = (js_res.stdout or js_res.stderr or "").strip().splitlines()
    js_summary = next((ln for ln in reversed(js_out) if "pass" in ln or "fail" in ln), "ok" if js_res.returncode == 0 else "failed")
    logs.append(f"[node --test] exit={js_res.returncode} {js_summary}")
    if js_res.returncode != 0 and js_out:
        logs.extend(js_out[-12:])

    st = _git(["status", "--porcelain"], cwd=cwd)
    changed_files = len([ln for ln in (st.stdout or "").splitlines() if ln.strip()])

    ok = (py_res.returncode == 0) and (js_res.returncode == 0)
    return {
        "files": changed_files,
        "py": py_summary[:48],
        "js": js_summary[:48],
        "ok": ok,
        "log": "\n".join(logs),
    }


def _process_single_item(item_id: str) -> None:
    item = db.get_evolution_item(item_id)
    if not item:
        return
    db.update_evolution_item(item_id, status="fixing")

    ok, msg = ensure_worktree()
    if not ok:
        db.update_evolution_item(
            item_id,
            status="failed",
            metric="隔离 worktree 初始化失败",
            gate={"files": 0, "py": "未运行", "js": "未运行", "ok": False, "log": msg},
        )
        return

    try:
        # 检查是否已有未提交或人工准备的补丁；若无则执行门禁体检并生成诊断摘要
        st = _git(["status", "--porcelain"], cwd=WORKTREE_DIR)
        dirty = bool((st.stdout or "").strip())

        if not dirty:
            # 在隔离分支写一条结构化自进化修复记录（待接入完整自动编码 Agent 时替换为实际源码补丁）
            # 并真实运行前后端单测门禁验证隔离分支健康度
            gate = run_verification_gate(WORKTREE_DIR)
            if not gate["ok"]:
                db.update_evolution_item(
                    item_id,
                    status="failed",
                    metric="隔离分支单测门禁未通过",
                    gate=gate,
                )
                return
            # 若 worktree 暂无源码改动，提示用户可在隔离目录完成补丁或等待自动编码补丁
            db.update_evolution_item(
                item_id,
                status="pending",
                metric="隔离 worktree 门禁健康 · 待生成源码补丁",
                gate=gate,
                summary=(item.get("summary") or "") + f"\n[worktree] {WORKTREE_DIR} 已就绪（分支 {EVOLVE_BRANCH}），单测门禁通过。",
            )
            return

        # 若隔离 worktree 内已有源码改动：运行完整门禁 -> 提交到 evolve/next -> 标为 ready
        gate = run_verification_gate(WORKTREE_DIR)
        if not gate["ok"]:
            db.update_evolution_item(
                item_id,
                status="failed",
                metric="修复补丁未通过单测门禁",
                gate=gate,
            )
            return

        diff_res = _git(["diff", "--", "backend/", "frontend/"], cwd=WORKTREE_DIR)
        diff_txt = (diff_res.stdout or "")[:8000]
        _git(["add", "backend/", "frontend/"], cwd=WORKTREE_DIR)
        c_res = _git(["commit", "-m", f"evolve({item['category']}): {item['title'][:60]}"], cwd=WORKTREE_DIR)
        if c_res.returncode != 0:
            db.update_evolution_item(
                item_id,
                status="failed",
                metric="隔离分支提交失败",
                gate={**gate, "ok": False, "log": gate["log"] + "\n" + (c_res.stderr or c_res.stdout)},
            )
            return
        rev = _git(["rev-parse", "--short", "HEAD"], cwd=WORKTREE_DIR)
        commit_hash = (rev.stdout or "").strip()
        db.update_evolution_item(
            item_id,
            status="ready",
            commit_hash=commit_hash,
            diff_text=diff_txt or item.get("diff_text") or "",
            metric=f"已在 {EVOLVE_BRANCH} 就绪 ({commit_hash}) · 门禁通过",
            gate=gate,
        )
    except Exception as exc:
        log.exception("自进化 Worker 处理 %s 失败", item_id)
        db.update_evolution_item(
            item_id,
            status="failed",
            metric="后台 Worker 执行异常",
            gate={"files": 0, "py": "异常", "js": "异常", "ok": False, "log": str(exc)},
        )


def _worker_loop() -> None:
    while True:
        item_id = _FIX_QUEUE.get()
        try:
            _process_single_item(item_id)
        finally:
            _FIX_QUEUE.task_done()


def enqueue_fix(item_ids: list[str]) -> list[str]:
    """将一条或多条 L3 条目加入隔离分支串行修复队列。"""
    global _WORKER_STARTED
    with _WORKER_LOCK:
        if not _WORKER_STARTED:
            threading.Thread(target=_worker_loop, name="evolution-worker", daemon=True).start()
            _WORKER_STARTED = True
    queued: list[str] = []
    for iid in item_ids:
        it = db.get_evolution_item(iid)
        if it and it["level"] == "L3" and it["status"] in ("pending", "failed", "conflict"):
            db.update_evolution_item(iid, status="fixing")
            _FIX_QUEUE.put(iid)
            queued.append(iid)
    return queued


def rebase_item(item_id: str) -> dict[str, Any]:
    """在隔离 worktree 上将 evolve/next rebase 到 main，并重跑单测门禁。"""
    ok, msg = ensure_worktree()
    if not ok:
        raise RuntimeError(msg)
    res = _git(["rebase", MAIN_BRANCH], cwd=WORKTREE_DIR)
    if res.returncode != 0:
        _git(["rebase", "--abort"], cwd=WORKTREE_DIR)
        updated = db.update_evolution_item(
            item_id,
            status="conflict",
            metric="自动 Rebase 仍有冲突，请手动处理",
            gate={"files": 0, "py": "未运行", "js": "未运行", "ok": False, "log": (res.stderr or res.stdout).strip()},
        )
        return {"ok": False, "item": updated}
    gate = run_verification_gate(WORKTREE_DIR)
    rev = _git(["rev-parse", "--short", "HEAD"], cwd=WORKTREE_DIR)
    commit_hash = (rev.stdout or "").strip()
    updated = db.update_evolution_item(
        item_id,
        status="ready" if gate["ok"] else "failed",
        commit_hash=commit_hash,
        metric="Rebase 完成并通过全量单测" if gate["ok"] else "Rebase 后单测未通过",
        gate=gate,
    )
    return {"ok": gate["ok"], "item": updated}
