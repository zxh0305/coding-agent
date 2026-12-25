"""v2 干净事件日志库（Append-only Event Log + Derived Snapshots）。

设计原则（参照 ZCode / DeepSeek Harness §5.1）：
- turn_events 为单一真相源（只追加、单调 seq），实时流与历史回放共享同一事件序列；
- turns 严格区分五态：running / done / stopped / interrupted / error；
- 服务启动时自动将未终结的 running 归一化为 interrupted，彻底消除孤儿运行态；
- 支持从旧 agent_data.db 仅迁移账号与模型供应商配置（users / auth_tokens /
  providers / provider_models / settings），不背历史脏会话包袱。
"""

from __future__ import annotations

import json
import shutil
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

_V2_DDL = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    workspace TEXT NOT NULL DEFAULT '',
    model_id TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS turns (
    turn_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    user_mid TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running','done','stopped','interrupted','error')),
    started_at REAL NOT NULL,
    ended_at REAL,
    rounds INTEGER NOT NULL DEFAULT 0,
    error_text TEXT,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS turn_events (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    turn_id TEXT NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    ts REAL NOT NULL,
    PRIMARY KEY (session_id, seq),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_turn_events_turn
    ON turn_events(session_id, turn_id, seq);

CREATE TABLE IF NOT EXISTS turn_snapshots (
    session_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL DEFAULT 0,
    snapshot_json TEXT NOT NULL,
    updated_at REAL NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
"""


class EventStoreV2:
    """面向 v2 的极简只追加事件库封装（线程/测试友好，按路径隔离）。"""

    def __init__(self, db_path: Path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.init_schema()

    @contextmanager
    def _conn(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=30.0)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def init_schema(self) -> None:
        with self._conn() as conn:
            conn.executescript(_V2_DDL)

    def recover_orphaned_turns(self) -> int:
        """服务重启时把未终结的 running 回合归一化为 interrupted。"""
        now = time.time()
        with self._conn() as conn:
            cur = conn.execute(
                "UPDATE turns SET state='interrupted', ended_at=? WHERE state='running'",
                (now,),
            )
            return cur.rowcount

    def create_session(self, sid: str, user_id: int, title: str = "",
                       workspace: str = "", model_id: str | None = None) -> dict[str, Any]:
        now = time.time()
        with self._conn() as conn:
            conn.execute(
                "INSERT INTO sessions(id, user_id, title, workspace, model_id, archived, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
                (sid, user_id, title, workspace, model_id, now, now),
            )
        return {"id": sid, "user_id": user_id, "title": title, "workspace": workspace,
                "model_id": model_id, "archived": 0, "created_at": now, "updated_at": now}

    def list_sessions(self, user_id: int, *, archived: int = 0) -> list[dict[str, Any]]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT s.*, "
                "  (SELECT t.state FROM turns t WHERE t.session_id = s.id ORDER BY t.started_at DESC LIMIT 1) AS last_turn_state "
                "FROM sessions s WHERE s.user_id=? AND s.archived=? ORDER BY s.updated_at DESC",
                (user_id, archived),
            ).fetchall()
            return [dict(r) for r in rows]

    def start_turn(self, session_id: str, turn_id: str, user_mid: str) -> None:
        now = time.time()
        with self._conn() as conn:
            conn.execute(
                "INSERT INTO turns(turn_id, session_id, user_mid, state, started_at, rounds) "
                "VALUES (?, ?, ?, 'running', ?, 0)",
                (turn_id, session_id, user_mid, now),
            )
            conn.execute("UPDATE sessions SET updated_at=? WHERE id=?", (now, session_id))

    def finish_turn(self, turn_id: str, state: str, *, rounds: int | None = None,
                    error_text: str | None = None) -> None:
        if state not in ("done", "stopped", "interrupted", "error"):
            raise ValueError(f"非法终态: {state}")
        now = time.time()
        with self._conn() as conn:
            if rounds is not None:
                conn.execute(
                    "UPDATE turns SET state=?, ended_at=?, rounds=?, error_text=? WHERE turn_id=?",
                    (state, now, rounds, error_text, turn_id),
                )
            else:
                conn.execute(
                    "UPDATE turns SET state=?, ended_at=?, error_text=? WHERE turn_id=?",
                    (state, now, error_text, turn_id),
                )

    def append_event(self, session_id: str, turn_id: str, event_type: str,
                     payload: dict[str, Any]) -> int:
        now = time.time()
        with self._conn() as conn:
            row = conn.execute(
                "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM turn_events WHERE session_id=?",
                (session_id,),
            ).fetchone()
            seq = int(row["max_seq"]) + 1
            conn.execute(
                "INSERT INTO turn_events(session_id, seq, turn_id, type, payload_json, ts) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (session_id, seq, turn_id, event_type, json.dumps(payload, ensure_ascii=False), now),
            )
            conn.execute("UPDATE sessions SET updated_at=? WHERE id=?", (now, session_id))
            return seq

    def list_events(self, session_id: str, *, since_seq: int = 0, limit: int = 2000) -> list[dict[str, Any]]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT seq, turn_id, type, payload_json, ts FROM turn_events "
                "WHERE session_id=? AND seq>? ORDER BY seq ASC LIMIT ?",
                (session_id, since_seq, limit),
            ).fetchall()
            out = []
            for r in rows:
                out.append({
                    "seq": r["seq"],
                    "turn_id": r["turn_id"],
                    "type": r["type"],
                    "payload": json.loads(r["payload_json"]),
                    "ts": r["ts"],
                })
            return out

    def get_turn(self, turn_id: str) -> dict[str, Any] | None:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM turns WHERE turn_id=?", (turn_id,)).fetchone()
            return dict(row) if row else None


def backup_legacy_db(legacy_path: Path, backup_dir: Path) -> Path | None:
    """归档旧库文件（不删原数据，随时可查）。"""
    if not legacy_path.exists():
        return None
    backup_dir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    target = backup_dir / f"{legacy_path.stem}-{stamp}{legacy_path.suffix}"
    shutil.copy2(legacy_path, target)
    return target
