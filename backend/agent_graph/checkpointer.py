"""SqliteSaver checkpointer 管理（P1 LangGraph 迁移 · M2a）。

职责
----
1. 管理 `data/checkpoints/ckpt.sqlite`（可通过环境变量 `AGENT_CHECKPOINT_DB`
   覆盖，单测隔离用）的单例 `SqliteSaver`；
2. 生成按回合区分的 `thread_id`：`f"{sid}:{user_mid}"`（同一会话多回合各自
   独立 checkpoint，绝不串回合）；
3. 崩溃恢复查询：`load_resumable_cursor(sid, user_mid)` 读回未完成回合的
   最后一份游标快照；checkpoint 缺失/损坏/已完成均安全返回 None（遵循
   "库为准、游标作参考"：游标行丢失时退化为现状 interrupted，绝不更糟）。
"""

from __future__ import annotations

import logging
import os
import sqlite3
import threading
import uuid
from pathlib import Path

from langgraph.checkpoint.sqlite import SqliteSaver

from agent_graph.state import CHECKPOINT_VERSION, CURSOR_KEYS

log = logging.getLogger("agent_graph")

ROOT_DIR = Path(__file__).resolve().parents[2]
DEFAULT_CHECKPOINT_DB = ROOT_DIR / "data" / "checkpoints" / "ckpt.sqlite"

_cache_lock = threading.Lock()
_savers: dict[str, tuple[sqlite3.Connection, SqliteSaver]] = {}


def checkpoint_db_path() -> Path:
    """解析 checkpointer SQLite 路径（默认 data/checkpoints/ckpt.sqlite）。"""
    raw = (os.environ.get("AGENT_CHECKPOINT_DB") or "").strip()
    if raw:
        return Path(raw)
    return DEFAULT_CHECKPOINT_DB


def make_thread_id(sid: str | None, user_mid: str | None) -> str:
    """按回合生成 thread_id：优先 `sid:user_mid`，缺省补随机后缀防跨回合串读。"""
    s = (sid or "").strip() or "turn"
    m = (user_mid or "").strip() or uuid.uuid4().hex[:12]
    return f"{s}:{m}"


def get_checkpointer(db_path: str | Path | None = None) -> SqliteSaver:
    """返回绑定到指定路径的线程安全 SqliteSaver（WAL + busy_timeout）。"""
    target = Path(db_path) if db_path is not None else checkpoint_db_path()
    key = str(target.resolve())
    with _cache_lock:
        hit = _savers.get(key)
        if hit is not None:
            return hit[1]
        target.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(target), check_same_thread=False)
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA busy_timeout=5000")
        except sqlite3.DatabaseError:
            pass
        saver = SqliteSaver(conn)
        saver.setup()
        _savers[key] = (conn, saver)
        return saver


def close_checkpointers() -> None:
    """关闭并清空已缓存的 checkpointer 连接（测试清理用）。"""
    with _cache_lock:
        items = list(_savers.values())
        _savers.clear()
    for conn, _ in items:
        try:
            conn.close()
        except Exception:
            pass


def load_resumable_cursor(
    sid: str,
    user_mid: str,
    *,
    checkpointer: SqliteSaver | None = None,
) -> dict | None:
    """查询指定回合是否存在可续跑的未终结 checkpoint。

    返回 None 的情况（全部安全退化为现状 interrupted）：
      * 无对应 checkpoint / 数据库损坏或不可读；
      * checkpoint 已走到 END（`snap.next` 为空）；
      * 版本不匹配或缺少游标字段。
    """
    if not sid or not user_mid:
        return None
    try:
        from agent_graph.graph import build_turn_graph
        saver = checkpointer if checkpointer is not None else get_checkpointer()
        graph = build_turn_graph(None, checkpointer=saver)
        config = {"configurable": {"thread_id": make_thread_id(sid, user_mid)}}
        snap = graph.get_state(config)
        if snap is None or not snap.next:
            return None
        values = snap.values or {}
        if values.get("checkpoint_version") != CHECKPOINT_VERSION:
            return None
        if values.get("round_no") is None:
            return None
        cursor = {k: values[k] for k in CURSOR_KEYS if values.get(k) is not None}
        return {
            "cursor": cursor,
            "next": tuple(snap.next),
            "route": values.get("route"),
        }
    except Exception:
        log.warning("读取回合 checkpoint 失败（sid=%s, user_mid=%s），退化为 interrupted",
                    sid, user_mid, exc_info=True)
        return None
