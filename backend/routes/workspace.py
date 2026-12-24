"""工作区路由：切换工作区 / 目录浏览
=================================

从原 app.py 的 Handler 逐字搬移：_handle_workspace_set / _handle_fs_dirs。
"""

import os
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

        浏览器拖拽拿不到绝对路径（安全限制），只给文件夹名。前端把名字发来，
        服务端在【绑定工作区】（优先，深一点）和【用户主目录】（浅一点）里找
        同名目录，返回候选列表：
        - 唯一命中 → 前端直接作为路径引用附件，零字节上传；
        - 多个/零个 → 前端打开目录浏览器让用户手动确认。

        搜索跳过依赖黑洞目录（node_modules/.git/...），限深限量，几百毫秒内返回。
        """
        qs = self._query()
        name = (qs.get("name") or [""])[0].strip()
        if not name or name in (".", "..") or "/" in name or "\\" in name:
            return self._json({"error": "文件夹名不合法"}, 400)
        sid = (qs.get("session_id") or [""])[0]
        if sid and db.session_owner(sid) != self.user["id"]:
            return self._json({"error": "任务不存在或不属于当前用户"}, 404)
        candidates: list[str] = []
        seen: set[str] = set()
        # 绑定工作区优先且独占：docs/src 这类大众名在主目录下几乎必然撞车，
        # 混进候选会把"唯一命中直接附带"劣化成"多候选人工确认"。工作区命中
        # 就不再看主目录；主目录扫描只在工作区颗粒无收时兜底（且限浅层）。
        ws = None
        if sid:
            try:
                ws = project_directory(self.user["id"], sid)
            except (ValueError, RuntimeError, OSError):
                ws = None
        scans = []
        if ws:
            scans.append((Path(ws), 6))
        if not ws:
            scans.append((_home(), 2))  # 没绑工作区：只按主目录浅层兜底
        for root, max_depth in scans:
            if len(candidates) >= _RESOLVE_CAP or not root.is_dir():
                continue
            for p in _find_dir_by_name(root, name, max_depth, _RESOLVE_CAP - len(candidates)):
                rp = str(p.resolve())
                if rp not in seen:
                    seen.add(rp)
                    candidates.append(rp)
            if candidates:
                break  # 本轮（工作区）有命中：不并入主目录结果
        # 浅的优先（更可能是用户想要的顶层目录），同级按路径排稳定
        candidates.sort(key=lambda s: (s.count(os.sep), s))
        self._json({"candidates": candidates[:_RESOLVE_CAP]})


# 拖拽名字解析：候选数量上限（防止超大目录树拖慢响应）。
_RESOLVE_CAP = 20


def _home() -> Path:
    """用户主目录（独立小函数：单测把它指到临时目录，避免碰真 home）。"""
    return Path.home()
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
    stack = [(root, 0)]
    while stack and cap > 0:
        cur, depth = stack.pop()
        if depth >= max_depth:
            continue
        try:
            children = sorted(cur.iterdir())
        except OSError:
            continue
        for e in children:
            if not e.is_dir() or e.name in _RESOLVE_SKIP_DIRS:
                continue
            if e.name == name:
                yield e
                cap -= 1
                if cap <= 0:
                    return
            stack.append((e, depth + 1))
