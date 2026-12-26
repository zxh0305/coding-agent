"""Query history & Agent SQL audit log persisted per user (no credentials)."""
from __future__ import annotations

import json
import os
import re
import time
import uuid
from pathlib import Path

import db
from services.databases import _LOCK

_MAX_PER_USER = 200
_LINE_COMMENT_RE = re.compile(r"^\s*--\s*(.+)")
_BLOCK_COMMENT_RE = re.compile(r"^\s*/\*\s*([\s\S]*?)\s*\*/")
_TABLE_REF_RE = re.compile(r"\b(?:from|join|into|update|table)\s+[`\"']?([a-zA-Z0-9_$.]+)[`\"']?", re.I)


def summarize_sql(sql: str) -> str:
    """Derive a concise Chinese summary describing what a SQL statement queries or modifies."""
    raw = str(sql or "").strip()
    if not raw:
        return "SQL 查询"
    m = _LINE_COMMENT_RE.match(raw)
    if m and m.group(1).strip():
        return m.group(1).strip()[:80]
    m = _BLOCK_COMMENT_RE.match(raw)
    if m and m.group(1).strip():
        return " ".join(m.group(1).split())[:80]

    # Strip leading comments before inspecting SQL verb & tables
    body = re.sub(r"^\s*(?:--[^\n]*\n|/\*[\s\S]*?\*/\s*)+", "", raw).strip()
    upper = body.upper()
    tables: list[str] = []
    for tm in _TABLE_REF_RE.finditer(body):
        t = tm.group(1).split(".")[-1]
        if t and t.upper() not in ("SELECT", "WHERE", "SET", "VALUES", "LATERAL") and t not in tables:
            tables.append(t)
    t_label = "、".join(tables[:2]) + (f" 等{len(tables)}表" if len(tables) > 2 else "")

    if upper.startswith(("SELECT", "WITH")):
        has_agg = bool(re.search(r"\b(COUNT|SUM|AVG|MAX|MIN)\s*\(", upper))
        has_group = "GROUP BY" in upper
        if len(tables) >= 2:
            return f"关联{'统计' if (has_agg or has_group) else '查询'} {t_label}"[:80]
        if has_group:
            return f"分组统计 {t_label or '数据'}"[:80]
        if has_agg:
            return f"统计 {t_label or '数据'}"[:80]
        return f"查询 {t_label or '数据'}"[:80]
    if upper.startswith("INSERT"):
        return f"新增 {t_label or '数据'}"[:80]
    if upper.startswith("UPDATE"):
        return f"更新 {t_label or '数据'}"[:80]
    if upper.startswith("DELETE"):
        return f"删除 {t_label or '数据'}"[:80]
    if upper.startswith(("CREATE", "ALTER", "DROP")):
        return f"变更 {t_label or '表结构'}"[:80]
    if upper.startswith(("SHOW", "DESCRIBE", "DESC", "EXPLAIN", "PRAGMA")):
        return f"查看 {t_label or '元数据'}"[:80]
    return f"执行 {t_label or 'SQL'}"[:80]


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
    title: str = "",
) -> dict:
    clean_title = " ".join(str(title or "").split())[:80] or summarize_sql(sql)
    entry = {
        "id": uuid.uuid4().hex,
        "owner": uid,
        "conn_id": str(conn_id or ""),
        "conn_name": str(conn_name or "")[:100],
        "env": str(env or "dev"),
        "title": clean_title,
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
    out = []
    for x in items[: max(1, min(200, int(limit or 100)))]:
        if not x.get("title"):
            x = dict(x, title=summarize_sql(x.get("sql", "")))
        out.append(x)
    return out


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
