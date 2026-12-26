"""工作区路由：切换工作区 / 目录浏览
=================================

从原 app.py 的 Handler 逐字搬移：_handle_workspace_set / _handle_fs_dirs。
"""

import os
from collections import deque
from pathlib import Path

import db
from services.workspace import project_directory, selected_directory

from routes import busref


class WorkspaceRoutes:
    def _handle_project_context(self):
        from services.project_context import ProjectContext
        from services.project_environment import discover, preference_key
        from services.workspace import project_directory
        from code_tools import DEFAULT_WORKSPACE
        query = self._query()
        sid = (query.get("session_id") or [""])[0]
        requested = (query.get("workspace") or [""])[0]
        uid = self.user["id"]
        if sid and db.session_owner(sid) != uid:
            return self._json({"error": "任务不存在或不属于当前用户"}, 404)
        try:
            target = (project_directory(uid, sid) or DEFAULT_WORKSPACE) if sid else selected_directory(requested)
            target = selected_directory(str(target))
            if sid and requested and str(target) != requested:
                return self._json({"error": "任务目录已变更，请重新打开"}, 409)
            key = preference_key(target, uid)
            if self.command == "POST":
                preferred = self._body().get("executable")
                profile = discover(target)
                paths = [c["path"] for c in profile["candidates"]]
                if preferred != "system" and preferred not in paths:
                    raise ValueError("请从当前项目的解释器候选中选择")
                db.set_setting(key, preferred)
            profile = discover(target, db.get_setting(key))
            return self._json({"rules": ProjectContext(target).refresh(), "environment": profile})
        except (ValueError, OSError, RuntimeError) as e:
            return self._json({"error": str(e)}, 400)

    def _handle_workspace_set(self):
        """切换工作区（按任务隔离，替代曾经的"全局环境变量 + 写回 .env"）：
        - 带 session_id：只改该任务的工作区（须是自己的任务）；
        - 不带：改当前用户的"新任务默认工作区"。
        正在生成的任务拒绝切换——生成中的 Agent 仍持有旧工作区，切了也要等
        下一条消息才生效，用户容易误以为切失败。
        """
        b = self._body()
        path = str(b.get("path") or "").strip()
        sid = str(b.get("session_id") or "").strip()
        try:
            target = selected_directory(path)
        except (ValueError, RuntimeError, OSError) as e:
            return self._json({"error": str(e)}, 400)
        if sid:
            if db.session_owner(sid) != self.user["id"]:
                return self._json({"error": "任务不存在或不属于当前用户"}, 404)
            with busref._lock:
                lock = busref._session_locks.get(sid)
                if lock is not None and lock.locked():
                    return self._json({"error": "该任务正在生成，请等回答结束再切换工作区"}, 409)
                busref._agents.pop(sid, None)  # 丢弃旧实例：下一条消息用新工作区重建（历史从库里恢复）
            db.set_session_workspace(sid, str(target))
            busref.log.info("[会话 %s] 工作区切换为 %s", sid, target)
        else:
            db.set_setting(f"default_workspace:{self.user['id']}", str(target))
            busref.log.info("用户 %s 的新任务默认工作区: %s", self.user["username"], target)
        self._json({"ok": True, "path": str(target), "scope": "session" if sid else "default"})

    def _handle_fs_dirs(self):
        """列出某个目录下的子目录，供前端"选择工作区"弹窗逐级浏览（起点：用户主目录）。"""
        qs = self._query()
        target = Path(qs.get("path", [str(Path.home())])[0]).expanduser()
        if not target.is_dir():
            return self._json({"error": "目录不存在"}, 400)
        dirs = sorted(
            (e.name for e in target.iterdir() if e.is_dir()),
            key=lambda n: n.startswith("."),  # 普通目录在前，隐藏目录靠后
        )
        parent = target.parent
        self._json({
            "path": str(target),
            "parent": str(parent) if parent != target else None,
            "home": str(Path.home()),
            "dirs": dirs,
        })

    def _handle_fs_resolve_folder(self):
        """拖拽文件夹的名字 → 本机绝对路径候选（参照 ZCode 的 local_ref 设计）。

        浏览器拖拽拿不到绝对路径（安全限制），只给文件夹名和直接子项清单。
        前端把名字（可选附带子项指纹）发来，服务端在【绑定工作区】（优先、深一点）
        和【用户主目录】（兜底、浅层）里找同名目录：
        - 唯一可信命中 → 前端直接作为路径引用附件，零字节上传；
        - 多个/不可信 → 前端打开目录浏览器让用户手动确认。

        没绑工作区时，主目录结果按来源分层排序：常见拖拽来源（桌面/下载/文档）
        优先于其他非隐藏目录，隐藏配置目录（~/.agents 这类）最后；再按子项指纹
        命中数、空目录、深度排序，避免把配置目录里的同名文件夹排到用户真正拖入的
        可见文件夹前面。
        """
        qs = self._query()
        name = (qs.get("name") or [""])[0].strip()
        if not name or name in (".", "..") or "/" in name or "\\" in name:
            return self._json({"error": "文件夹名不合法"}, 400)
        sid = (qs.get("session_id") or [""])[0]
        if sid and db.session_owner(sid) != self.user["id"]:
            return self._json({"error": "任务不存在或不属于当前用户"}, 404)
        wanted = {c.strip() for c in (qs.get("children") or [""])[0].split(",") if c.strip()}

        ws = None
        if sid:
            try:
                ws = project_directory(self.user["id"], sid)
            except (ValueError, RuntimeError, OSError):
                ws = None

        if ws:
            # 绑定工作区优先：未传子项指纹时工作区独占（避免 docs/src 等大众名与 home 撞车）；
            # 若前端传了子项指纹（拖拽文件夹），先校验工作区候选是否真的匹配子项——
            # 只有子项命中时才直接返回工作区候选，否则回落到主目录（如 Desktop/skills），
            # 防止把工作区里毫不相干的同名目录指鹿为马当成用户从桌面拖入的目录。
            raw = _find_dir_by_name(Path(ws), name, 6, _RESOLVE_CAP)
            ws_cands = [str(p.resolve()) for p in raw]
            if ws_cands:
                if wanted:
                    matched = [s for s in ws_cands if _child_match(Path(s), wanted) > 0]
                    if matched:
                        matched.sort(key=lambda s: (-_child_match(Path(s), wanted), s.count(os.sep), s))
                        best = matched[0] if len(matched) == 1 else None
                        return self._json({"candidates": matched[:_RESOLVE_CAP], "best": best})
                else:
                    ws_cands.sort(key=lambda s: (s.count(os.sep), s))
                    best = ws_cands[0] if len(ws_cands) == 1 else None
                    return self._json({"candidates": ws_cands[:_RESOLVE_CAP], "best": best})

        # 没绑工作区：主目录浅层兜底，按来源分层 + 子项指纹打分。
        # 遍历阶段使用更宽的扫描上限（_RESOLVE_SCAN_CAP），避免同名目录过多时
        # 还没扫到 Desktop/Documents/Downloads 就被返回上限截断。
        home = _home()
        scored: list[tuple[int, int, int, int, str]] = []
        seen: set[str] = set()
        for p in _find_dir_by_name(home, name, 2, _RESOLVE_SCAN_CAP):
            rp = str(p.resolve())
            if rp in seen:
                continue
            seen.add(rp)
            tier = _candidate_tier(Path(rp), home)
            match = _child_match(Path(rp), wanted) if wanted else 0
            empty = 1 if _is_empty(Path(rp)) else 0
            scored.append((tier, -match, empty, rp.count(os.sep), rp))
        scored.sort(key=lambda t: (t[0], t[1], t[2], t[3], t[4]))
        cands = [t[4] for t in scored][:_RESOLVE_CAP]
        self._json({"candidates": cands, "best": _pick_best(scored, wanted)})


# 拖拽名字解析：候选返回数量上限，以及主目录兜底遍历时的扫描上限。
_RESOLVE_CAP = 20
_RESOLVE_SCAN_CAP = 200

# 用户通常把文件夹拖进来的常见来源目录（主目录下的一级目录名）。
_DROP_DIRS = {"Desktop", "Downloads", "Documents"}


def _home() -> Path:
    """用户主目录（独立小函数：单测把它指到临时目录，避免碰真 home）。"""
    return Path.home()


def _candidate_tier(path: Path, home: Path) -> int:
    """候选来源分层：1 常见拖拽来源目录，2 其他非隐藏目录，3 隐藏配置目录。"""
    try:
        rel = path.resolve().relative_to(home.resolve())
    except (OSError, ValueError):
        return 3
    parts = rel.parts
    if not parts:
        return 2
    top = parts[0]
    if top.startswith("."):
        return 3
    if top in _DROP_DIRS:
        return 1
    return 2


def _child_match(path: Path, wanted: set[str]) -> int:
    """候选目录直接子项与拖入目录子项清单的命中数量（指纹消歧）。"""
    if not wanted:
        return 0
    try:
        names = {e.name for e in path.iterdir()}
    except OSError:
        return 0
    return len(names & wanted)


def _is_empty(path: Path) -> bool:
    """目录是否为空（空目录在同名候选里更可能是占位/残留，降权）。"""
    try:
        return next(path.iterdir(), None) is None
    except OSError:
        return True


def _pick_best(scored: list[tuple[int, int, int, int, str]], wanted: set[str]):
    """唯一可信命中才直接附带；否则返回 None，前端弹窗让用户确认。

    scored 元素：(tier, -match, empty, depth, path)。顶层指纹命中明显多于次名、
    且来源分层不劣于次名时才算可信；没有子项指纹时，仅在唯一候选下直接附带。
    """
    if not scored:
        return None
    if len(scored) == 1:
        return scored[0][4]
    if not wanted:
        return None
    top = scored[0]
    second = scored[1] if len(scored) > 1 else None
    if top[1] == 0:  # -match 为 0 ⇒ 指纹未命中
        return None
    if second is None:
        return top[4]
    if top[1] < second[1] and top[0] <= second[0]:
        return top[4]
    return None
# 搜索时跳过的黑洞目录名：只拖累遍历、几乎不可能是拖拽目标。
_RESOLVE_SKIP_DIRS = {
    ".git", ".hg", ".svn", "node_modules", ".venv", "venv", "env",
    "__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox",
    "site-packages", "dist", "build", "target", ".next", ".nuxt",
    ".gradle", ".idea", ".vscode", "coverage", ".pytest", "vendor",
    ".agent-memory", ".coding-agent", "Pods", "DerivedData", "Cargo.lock",
}


def _find_dir_by_name(root: Path, name: str, max_depth: int, cap: int):
    """在 root 下找名为 name 的目录（限深、跳黑洞、不跟软链），最多 cap 个。"""
    if cap <= 0:
        return
    # 根本身命中也返回（用户拖的就是工作区目录本身的情况）
    try:
        if root.name == name:
            yield root
    except OSError:
        return
    # 广度优先遍历：浅层与常见顶层目录（Desktop/Downloads/Documents）先被发现，
    # 避免深层或反序目录先占满配额；同时跳过软链，防止循环与越界。
    queue = deque([(root, 0)])
    while queue and cap > 0:
        cur, depth = queue.popleft()
        if depth >= max_depth:
            continue
        try:
            children = sorted(cur.iterdir())
        except OSError:
            continue
        for e in children:
            if e.is_symlink() or not e.is_dir() or e.name in _RESOLVE_SKIP_DIRS:
                continue
            if e.name == name:
                yield e
                cap -= 1
                if cap <= 0:
                    return
            queue.append((e, depth + 1))
