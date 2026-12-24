"""任务工作区解析
==============

解析一个任务的工作区，优先级：任务自选 → 用户默认（仅存量兼容）。逐字搬移。
"""

from pathlib import Path

import db
from code_tools import prepare_workspace


def selected_directory(path: str) -> Path:
    if not path:
        raise ValueError("请选择工作目录")
    target = Path(path).expanduser().resolve()
    if not target.is_dir() or target == Path(target.root):
        raise ValueError("工作目录不存在或不可用")
    return target


def project_directory(user_id: int, sid: str) -> Path | None:
    """读取会话的项目路径，兼容旧用户默认目录。无绑定时返回 None。"""
    if not sid:
        return None
    ws = db.get_session_workspace(sid) or db.get_setting(f"default_workspace:{user_id}")
    return Path(ws).expanduser().resolve() if ws else None


def _resolve_workspace(user_id: int, sid: str) -> Path | None:
    directory = project_directory(user_id, sid)
    return prepare_workspace(directory) if directory else None


def effective_workspace_key(sid: str) -> str:
    """「按工作区记忆」的设置键（权限模式 / 用户规则）：必须与 session_boot 交给
    Agent 与权限闸门的有效工作区同一口径——任务自选 → 用户默认 → 系统默认目录。
    只看 sessions.workspace 会漏掉未绑定项目的任务：接口把它记到空键下，而闸门
    读的是系统默认目录的键，前端显示「只读」、闸门却仍按旧模式判定（真实踩过）。"""
    directory = project_directory(db.session_owner(sid) or 0, sid)
    return str(prepare_workspace(directory) if directory else prepare_workspace(None))
