"""Query history & Agent SQL audit log persisted per user (no credentials)."""
from __future__ import annotations

import json
import os
import time
import uuid
from pathlib import Path

import db
from services.databases import _LOCK

_MAX_PER_USER = 200


def _path() -> Path:
    return db.DB_PATH.parent / "database-history.json"


def _read() -> list[dict]:
    p = _path()
    if not p.exists():
        return []
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _write(items: list[dict]) -> None:
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        json.dump(items, out, ensure_ascii=False)
    os.replace(temp, path)
    os.chmod(path, 0o600)


def record(
    uid: int,
    conn_id: str,
    conn_name: str,
    env: str,
    sql: str,
    *,
    source: str = "user",
    status: str = "ok",
    elapsed_ms: int = 0,
    rows: int = 0,
    affected_rows: int | None = None,
    error: str = "",
    session_id: str = "",
) -> dict:
    entry = {
        "id": uuid.uuid4().hex,
        "owner": uid,
        "conn_id": str(conn_id or ""),
        "conn_name": str(conn_name or "")[:100],
        "env": str(env or "dev"),
        "sql": str(sql or "")[:8000],
        "source": "agent" if source == "agent" else "user",
        "status": status if status in ("ok", "error", "blocked") else "ok",
        "elapsed_ms": int(elapsed_ms or 0),
        "rows": int(rows or 0),
        "affected_rows": affected_rows,
        "error": str(error or "")[:400],
        "session_id": str(session_id or ""),
        "ts": time.time(),
    }
    with _LOCK:
        items = _read()
        items.insert(0, entry)
        # Keep at most _MAX_PER_USER records per owner
        kept = []
        counts: dict[int, int] = {}
        for item in items:
            owner = item.get("owner")
            c = counts.get(owner, 0)
            if c < _MAX_PER_USER:
                kept.append(item)
                counts[owner] = c + 1
        _write(kept)
    return entry


def list_history(
    uid: int,
    *,
    source: str | None = None,
    conn_id: str | None = None,
    limit: int = 100,
) -> list[dict]:
    with _LOCK:
        items = [x for x in _read() if x.get("owner") == uid]
    if source in ("user", "agent"):
        items = [x for x in items if x.get("source") == source]
    cid = str(conn_id or "").strip()
    if cid:
        items = [x for x in items if x.get("conn_id") == cid]
    return items[: max(1, min(200, int(limit or 100)))]


def clear_history(uid: int, *, source: str = "user", conn_id: str | None = None) -> None:
    target = "agent" if source == "agent" else "user"
    cid = str(conn_id or "").strip()
    with _LOCK:
        items = [
            x
            for x in _read()
            if not (
                x.get("owner") == uid
                and x.get("source") == target
                and (not cid or x.get("conn_id") == cid)
            )
        ]
        _write(items)
