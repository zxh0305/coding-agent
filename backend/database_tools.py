"""Account-wide & project-scoped Agent database tools; no connection credentials in tool results."""
from __future__ import annotations

import json
import re
import time


_READ_ONLY_SQL_RE = re.compile(r"^\s*(?:SELECT|WITH|EXPLAIN|SHOW|DESCRIBE|DESC|PRAGMA\s+table_info)\b", re.I)


def _owner_uid(ctx) -> tuple[int | None, str]:
    import db
    sid = getattr(ctx, "session_id", None) or ""
    if not sid:
        return None, ""
    uid = db.session_owner(sid)
    if uid is None:
        return None, ""
    session_ws = db.get_session_workspace(sid)
    ctx_ws = getattr(ctx, "workspace", None)
    if session_ws and ctx_ws and str(ctx_ws) != str(session_ws):
        return None, ""
    return uid, sid


def _resolve_conn(uid: int, connection: str):
    from services import databases
    item = databases.find_owned_connection(uid, connection)
    if item.get("agent_policy") == "deny":
        raise ValueError(f"数据库连接「{item['name']}」已设为禁止 Agent 访问，可在数据库工作台中修改权限策略")
    return item


def _run(ctx, action: str, connection=None, sql=None, *, table=None, search=None) -> str:
    from services import database_history as history, databases

    uid, sid = _owner_uid(ctx)
    if uid is None:
        return json.dumps({"ok": False, "error": "数据库工具需要有效的用户会话"}, ensure_ascii=False)

    try:
        if action == "list":
            all_conns = databases.connections(uid, None)
            visible = [
                {
                    "id": x["id"],
                    "name": x["name"],
                    "kind": x["kind"],
                    "env": x.get("env", "dev"),
                    "aliases": x.get("aliases", ""),
                    "agent_policy": x.get("agent_policy", "rw_confirm"),
                    "database": x.get("database") or (x.get("path", "").split("/")[-1] if x.get("path") else ""),
                }
                for x in all_conns
                if x.get("agent_policy") != "deny"
            ]
            return json.dumps({"ok": True, "result": visible, "total": len(visible)}, ensure_ascii=False)

        item = _resolve_conn(uid, connection)
        ws = item["workspace"]
        cid = item["id"]

        if action == "tables":
            if table:
                schema = databases.table_schema(uid, ws, cid, str(table))
                ddl = databases.table_ddl(uid, ws, cid, str(table))
                return json.dumps({"ok": True, "result": {**schema, "table": str(table), "ddl": ddl.get("ddl", "")}}, ensure_ascii=False)
            if search:
                cat = databases.catalog(uid, ws, cid, page=0, search=str(search))
                return json.dumps({"ok": True, "result": cat}, ensure_ascii=False)
            cat = databases.catalog(uid, ws, cid, page=0, search="")
            if cat.get("has_more") or len(cat.get("items") or []) > 30:
                return json.dumps({
                    "ok": True,
                    "result": {
                        **cat,
                        "mode": "catalog_summary",
                        "hint": "表数量较多，已返回表名清单；请传 table='<表名>' 读取目标表详细字段，或传 search='<关键词>' 筛选表名。",
                    },
                }, ensure_ascii=False)
            return json.dumps({"ok": True, "result": databases.tables(uid, ws, cid)}, ensure_ascii=False)

        if action == "query":
            t0 = time.monotonic()
            try:
                res = databases.query(uid, ws, cid, sql)
                history.record(
                    uid, cid, item["name"], item.get("env", "dev"), sql or "",
                    source="agent", status="ok",
                    elapsed_ms=round((time.monotonic() - t0) * 1000),
                    rows=len(res.get("rows") or []), session_id=sid,
                )
                return json.dumps({"ok": True, "result": res}, ensure_ascii=False)
            except ValueError as err:
                history.record(
                    uid, cid, item["name"], item.get("env", "dev"), sql or "",
                    source="agent", status="error", error=str(err), session_id=sid,
                )
                raise

        if action == "execute":
            from services.database_runtime import execute
            raw_sql = str(sql or "").strip()
            if item.get("agent_policy") == "ro" and not _READ_ONLY_SQL_RE.match(raw_sql):
                msg = f"安全拦截：数据库连接「{item['name']}」({item.get('env', 'dev').upper()}) 已配置为仅只读模式，禁止执行写入/变更语句"
                history.record(
                    uid, cid, item["name"], item.get("env", "dev"), raw_sql,
                    source="agent", status="blocked", error=msg, session_id=sid,
                )
                return json.dumps({"ok": False, "error": msg}, ensure_ascii=False)
            try:
                res = execute(uid, ws, cid, sql)
                history.record(
                    uid, cid, item["name"], item.get("env", "dev"), raw_sql,
                    source="agent", status="ok",
                    elapsed_ms=res.get("elapsed_ms", 0),
                    rows=len(res.get("rows") or []),
                    affected_rows=res.get("affected_rows"),
                    session_id=sid,
                )
                return json.dumps({"ok": True, "result": res}, ensure_ascii=False)
            except ValueError as err:
                history.record(
                    uid, cid, item["name"], item.get("env", "dev"), raw_sql,
                    source="agent", status="error", error=str(err), session_id=sid,
                )
                raise

        raise ValueError("未知数据库工具操作")
    except ValueError as error:
        return json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False)


def database_connections(ctx=None):
    return _run(ctx, "list")


def database_schema(connection, table=None, search=None, ctx=None):
    return _run(ctx, "tables", connection, table=table, search=search)


def database_execute(connection, sql, ctx=None):
    return _run(ctx, "execute", connection, sql)


def database_query(connection, sql, ctx=None):
    return _run(ctx, "query", connection, sql)


REGISTRY = {
    name: globals()[name]
    for name in ("database_connections", "database_schema", "database_query", "database_execute")
}

SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": "database_connections",
            "description": "列出当前用户在「数据库工作台」中配置的全部可用数据库连接（含全局库与项目库），返回 id、名称、类型、环境标签(prod/stg/dev)、别名和权限策略，不返回密码。当用户询问“现在有几个数据库”“查生产库/测试库”时优先调用本工具。",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "database_schema",
            "description": "读取指定数据库的表结构。connection 可填连接 ID、连接名称或别名；表很多的大库建议传 search 筛选表名，或传 table 读取单表详细字段与 DDL。",
            "parameters": {
                "type": "object",
                "properties": {
                    "connection": {"type": "string", "description": "数据库连接 ID、名称或别名"},
                    "table": {"type": "string", "description": "可选：只读取指定单表的详细字段结构与 DDL"},
                    "search": {"type": "string", "description": "可选：按表名关键词筛选（适合表数量多的大库）"},
                },
                "required": ["connection"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "database_query",
            "description": "在指定数据库连接上执行只读 SQL（SELECT/WITH/EXPLAIN/SHOW），最多返回 200 行。connection 可填连接 ID、名称或别名。先读表结构再查询。",
            "parameters": {
                "type": "object",
                "properties": {
                    "connection": {"type": "string", "description": "数据库连接 ID、名称或别名"},
                    "sql": {"type": "string", "description": "只读 SQL 语句"},
                },
                "required": ["connection", "sql"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "database_execute",
            "description": "在允许写操作的数据库连接上执行 SQL（增删改 INSERT/UPDATE/DELETE 及建表改表 DDL），每次一条语句并立即提交，返回影响行数。对配置为仅只读(ro)的生产库会自动拦截。",
            "parameters": {
                "type": "object",
                "properties": {
                    "connection": {"type": "string", "description": "数据库连接 ID、名称或别名"},
                    "sql": {"type": "string", "description": "要执行的单条 SQL 语句"},
                },
                "required": ["connection", "sql"],
            },
        },
    },
]
