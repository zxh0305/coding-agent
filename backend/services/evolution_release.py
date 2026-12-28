"""自进化批量合并（evolve/next -> main）、活跃会话保护与一键批次回滚服务。"""

from __future__ import annotations

import logging
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import db
from routes import busref

log = logging.getLogger(__name__)

REPO_ROOT = Path(__file__).resolve().parents[2]
SHARE_SCRIPT = REPO_ROOT / "share.sh"


def _git(args: list[str], cwd: Path = REPO_ROOT, timeout: int = 30) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def count_active_runs() -> int:
    """检查当前是否有正在流式输出中的活跃会话，避免重启 :8000 误杀进行中的任务。"""
    try:
        buses = getattr(busref, "_buses", None)
        if isinstance(buses, dict):
            return sum(1 for sid in list(buses.keys()) if busref._session_state(sid) == "running")
    except Exception:
        pass
    return 0


def schedule_service_restart(delay_s: float = 0.8) -> None:
    """异步触发 ./share.sh restart，确保当前 HTTP 响应先安全返回。"""
    if not SHARE_SCRIPT.is_file():
        return

    def _restart() -> None:
        time.sleep(max(0.2, delay_s))
        try:
            subprocess.Popen(
                ["bash", str(SHARE_SCRIPT), "restart"],
                cwd=str(REPO_ROOT),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
        except Exception:
            log.exception("触发 ./share.sh restart 失败")

    threading.Thread(target=_restart, name="evo-restart", daemon=True).start()


def merge_ready_items(
    item_ids: list[str] | None = None,
    *,
    force: bool = False,
    restart: bool = True,
) -> dict[str, Any]:
    """将选中的（或全部）ready L3 条目一次性 cherry-pick 合并到 main，记录发布批次并重启 :8000。"""
    active = count_active_runs()
    if active > 0 and not force:
        return {
            "ok": False,
            "needs_confirm": True,
            "active_runs": active,
            "message": f"检测到 {active} 个活跃会话正在运行，直接重启会中断其输出。",
        }

    all_items = db.list_evolution_items(include_closed=False)
    ready = [x for x in all_items if x["status"] == "ready" and x.get("commit_hash")]
    if item_ids:
        want = set(item_ids)
        ready = [x for x in ready if x["id"] in want]

    if not ready:
        return {"ok": False, "message": "没有可合并的 L3 就绪提交"}

    commits = []
    seen = set()
    for it in ready:
        ch = str(it.get("commit_hash") or "").strip()
        if ch and ch not in seen:
            seen.add(ch)
            commits.append(ch)

    merged_commits: list[str] = []
    for ch in commits:
        res = _git(["cherry-pick", ch])
        if res.returncode != 0:
            _git(["cherry-pick", "--abort"])
            for it in ready:
                if it.get("commit_hash") == ch:
                    db.update_evolution_item(
                        it["id"],
                        status="conflict",
                        metric="与 main 合并冲突 · 需一键 Rebase",
                        gate={
                            "files": 0, "py": "未运行", "js": "未运行", "ok": False,
                            "log": (res.stderr or res.stdout or "cherry-pick conflict").strip(),
                        },
                    )
            return {
                "ok": False,
                "conflict": True,
                "message": f"提交 {ch} 与 main 存在冲突，已安全中止，请在详情页点击「一键 Rebase」。",
            }
        head_rev = _git(["rev-parse", "--short", "HEAD"])
        merged_commits.append((head_rev.stdout or ch).strip())

    rel = db.create_evolution_release(
        commits=merged_commits,
        item_ids=[x["id"] for x in ready],
        titles=[x["title"] for x in ready],
    )
    for it in ready:
        db.update_evolution_item(it["id"], status="merged")

    # 若 evolve/next 上已无其他待合并项，立即将隔离 worktree 对齐到最新 main，
    # 防止旧的已 cherry-pick 提交留在 evolve/next 上引发后续虚假 rebase 冲突。
    try:
        from services import evolution_worker
        remaining_ready = [
            x for x in db.list_evolution_items(include_closed=False)
            if x["status"] == "ready"
        ]
        if not remaining_ready and evolution_worker.WORKTREE_DIR.is_dir():
            _git(["reset", "--hard", evolution_worker.MAIN_BRANCH], cwd=evolution_worker.WORKTREE_DIR)
    except Exception:
        log.exception("同步隔离 worktree 到 main 失败（忽略）")

    if restart:
        schedule_service_restart(0.8)

    return {
        "ok": True,
        "release": rel,
        "merged_count": len(ready),
        "restarting": bool(restart),
    }


def rollback_release(release_id: str, *, restart: bool = True) -> dict[str, Any]:
    """按发布批次一键 git revert 并重启 :8000。"""
    rels = db.list_evolution_releases(limit=50)
    target = next((r for r in rels if r["id"] == release_id), None)
    if not target:
        return {"ok": False, "message": "发布批次不存在"}
    if target["status"] == "reverted":
        return {"ok": False, "message": "该批次已回滚"}

    commits = list(reversed(target.get("commits") or []))
    for ch in commits:
        res = _git(["revert", "--no-edit", ch])
        if res.returncode != 0:
            _git(["revert", "--abort"])
            return {
                "ok": False,
                "message": f"回滚提交 {ch} 失败：{(res.stderr or res.stdout).strip()}",
            }

    db.mark_evolution_release_reverted(release_id)
    for iid in target.get("item_ids") or []:
        db.update_evolution_item(iid, status="pending", metric="已随发布批次回滚")

    if restart:
        schedule_service_restart(0.8)

    return {"ok": True, "release_id": release_id, "restarting": bool(restart)}


def get_release_detail(release_id: str) -> dict[str, Any] | None:
    """获取某个历史发布批次的完整改动明细（git show stat + unified diff + 关联条目详情/截图）。"""
    rels = db.list_evolution_releases(limit=50)
    target = next((r for r in rels if r["id"] == release_id), None)
    if not target:
        return None

    commit_details: list[dict[str, Any]] = []
    for ch in target.get("commits") or []:
        meta = _git(["show", "-s", "--format=%h\t%ci\t%s", ch])
        stat = _git(["show", "--stat", "--format=", ch])
        diff = _git(["show", "--format=", ch])
        parts = (meta.stdout or "").strip().split("\t", 2)
        commit_details.append({
            "hash": parts[0] if parts and parts[0] else ch,
            "date": parts[1] if len(parts) > 1 else "",
            "subject": parts[2] if len(parts) > 2 else "",
            "stat": (stat.stdout or "").strip()[:2000],
            "diff": (diff.stdout or "")[:16000],
        })

    items: list[dict[str, Any]] = []
    for iid in target.get("item_ids") or []:
        it = db.get_evolution_item(iid)
        if it:
            items.append({
                "id": it["id"],
                "title": it["title"],
                "summary": it.get("summary") or "",
                "shots": it.get("shots") or [],
                "gate": it.get("gate"),
            })

    return {
        "ok": True,
        "release": target,
        "commits": commit_details,
        "items": items,
    }
