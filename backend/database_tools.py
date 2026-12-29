"""Account-wide & project-scoped Agent database tools; no connection credentials in tool results."""
from __future__ import annotations

import json
import re
import threading
import time
from pathlib import Path
from urllib.parse import unquote, urlparse


_READ_ONLY_SQL_RE = re.compile(r"^\s*(?:SELECT|WITH|EXPLAIN|SHOW|DESCRIBE|DESC|PRAGMA\s+table_info)\b", re.I)

# Agent 工具层的只读结果短时缓存：单回合内模型常对同一连接反复发相同/相近的
# 只读查询与表结构请求，而 databases.query 每次都会新建连接（SSH 连接还要
# 重建隧道），远端库上单次代价可达数秒。这里只缓存【Agent 工具】路径，
# 工作台仍走实时查询；写操作成功或连接配置变化时立即清空对应缓存，TTL 兜底
# 外部变更。key 以 (db.DB_PATH, uid, workspace, cid) 为前缀便于整连接失效。
_CACHE_LOCK = threading.Lock()
_CACHE: dict[tuple, tuple[float, str]] = {}
# TTL 覆盖【一个长回合】而不是几十秒：实测长分析回合 160~240s，模型会把同一句只读 SQL
# 隔 30~60s 再发一遍复核（probe：database_query×16 里同一句重复 4~5 次），20s TTL 每次
# 都 miss，每次都要重新建连远端库再查一遍。写操作成功（execute）与连接配置变更都会
# 立即清空该连接缓存，TTL 只兜底外部人工改动。
_QUERY_CACHE_TTL_S = 120.0
_SCHEMA_CACHE_TTL_S = 300.0
_CACHE_MAX_ENTRIES = 256


def _cache_prefix(uid, ws, cid) -> tuple:
    import db
    return (str(db.DB_PATH), uid, str(ws), cid)


def _cache_get(key: tuple) -> str | None:
    now = time.monotonic()
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit is None:
            return None
        expires_at, payload = hit
        if expires_at <= now:
            _CACHE.pop(key, None)
            return None
        return payload


def _cache_set(key: tuple, payload: str, ttl_s: float) -> None:
    now = time.monotonic()
    with _CACHE_LOCK:
        if len(_CACHE) >= _CACHE_MAX_ENTRIES:
            for stale in [k for k, (exp, _) in _CACHE.items() if exp <= now]:
                _CACHE.pop(stale, None)
            if len(_CACHE) >= _CACHE_MAX_ENTRIES:
                _CACHE.clear()
        _CACHE[key] = (now + ttl_s, payload)


def _cache_clear(prefix: tuple) -> None:
    with _CACHE_LOCK:
        for key in [k for k in _CACHE if k[:len(prefix)] == prefix]:
            _CACHE.pop(key, None)


# 引号内片段：单引号字符串字面量（'' 转义）、双引号标识符、MySQL 反引号标识符、
# PG dollar-quoted 字面量——空白折叠时整段原样保留，避免字面量内容被改写。
_SQL_QUOTED_SEGMENT_RE = re.compile(
    r"'(?:[^']|'')*'"
    r'|"(?:[^"]|"")*"'
    r"|`(?:[^`]|``)*`"
    r"|\$\$[\s\S]*?\$\$"
    r"|\$[A-Za-z_]\w*\$[\s\S]*?\$[A-Za-z_]\w*\$"
)


def _sql_cache_key(sql) -> str:
    """SQL 缓存键：与 databases.query 执行前的归一化保持一致（去首尾空白与结尾分号），
    并把【引号外】的空白折叠成单个空格。

    长回合里模型常把同一句 SQL 换了换行/缩进再发一次（多行 WITH 查询尤其明显），
    只差空白却整句 miss 缓存、白跑一次远端库。引号内的空白原样保留，避免
    'a b' 与 'a  b' 这类字面量差异误命中；含 -- / /* 注释的语句不做折叠——
    折叠换行会改变注释吞并范围，可能把语义不同的两条语句压成同一个键。
    这里只产出缓存键、不参与执行：执行始终用调用方原文（见 databases.query）。
    """
    text = str(sql or "").strip().removesuffix(";").rstrip()
    if "--" in text or "/*" in text:
        return text
    parts: list[str] = []
    last = 0
    for m in _SQL_QUOTED_SEGMENT_RE.finditer(text):
        parts.append(re.sub(r"\s+", " ", text[last:m.start()]))
        parts.append(m.group(0))
        last = m.end()
    parts.append(re.sub(r"\s+", " ", text[last:]))
    return "".join(parts).strip()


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
            prefix = _cache_prefix(uid, ws, cid)
            if table:
                key = (*prefix, "tables", "table", str(table))
                cached = _cache_get(key)
                if cached is not None:
                    return cached
                schema = databases.table_schema(uid, ws, cid, str(table))
                # 把已取到的字段结构直接交给 table_ddl，避免 PG 分支再次查一遍 table_schema
                ddl = databases.table_ddl(uid, ws, cid, str(table), schema=schema)
                payload = json.dumps({"ok": True, "result": {**schema, "table": str(table), "ddl": ddl.get("ddl", "")}}, ensure_ascii=False)
                _cache_set(key, payload, _SCHEMA_CACHE_TTL_S)
                return payload
            if search:
                key = (*prefix, "tables", "search", str(search))
                cached = _cache_get(key)
                if cached is not None:
                    return cached
                cat = databases.catalog(uid, ws, cid, page=0, search=str(search))
                payload = json.dumps({"ok": True, "result": cat}, ensure_ascii=False)
                _cache_set(key, payload, _SCHEMA_CACHE_TTL_S)
                return payload
            key = (*prefix, "tables", "catalog")
            cached = _cache_get(key)
            if cached is not None:
                return cached
            cat = databases.catalog(uid, ws, cid, page=0, search="")
            if cat.get("has_more") or len(cat.get("items") or []) > 30:
                payload = json.dumps({
                    "ok": True,
                    "result": {
                        **cat,
                        "mode": "catalog_summary",
                        "hint": "表数量较多，已返回表名清单；请传 table='<表名>' 读取目标表详细字段，或传 search='<关键词>' 筛选表名。",
                    },
                }, ensure_ascii=False)
            else:
                payload = json.dumps({"ok": True, "result": databases.tables(uid, ws, cid)}, ensure_ascii=False)
            _cache_set(key, payload, _SCHEMA_CACHE_TTL_S)
            return payload

        if action == "query":
            key = (*_cache_prefix(uid, ws, cid), "query", _sql_cache_key(sql))
            cached = _cache_get(key)
            if cached is not None:
                return cached
            t0 = time.monotonic()
            try:
                res = databases.query(uid, ws, cid, sql)
                history.record(
                    uid, cid, item["name"], item.get("env", "dev"), sql or "",
                    source="agent", status="ok",
                    elapsed_ms=round((time.monotonic() - t0) * 1000),
                    rows=len(res.get("rows") or []), session_id=sid,
                )
                payload = json.dumps({"ok": True, "result": res}, ensure_ascii=False)
                _cache_set(key, payload, _QUERY_CACHE_TTL_S)
                return payload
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
                # 写操作成功：该连接上的缓存只读结果/表结构立即作废
                _cache_clear(_cache_prefix(uid, ws, cid))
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


def _parse_connection_url(url: str) -> dict:
    raw = str(url or "").strip()
    if not raw:
        return {}
    if raw.lower().startswith("sqlite:///"):
        p = raw[len("sqlite:///"):]
        return {"kind": "sqlite", "path": unquote(p)}
    parsed = urlparse(raw)
    scheme = (parsed.scheme or "").lower()
    if scheme in ("mysql", "mysql+pymysql", "mysql2", "mariadb"):
        return {
            "kind": "mysql",
            "host": parsed.hostname or "",
            "port": parsed.port or 3306,
            "database": unquote((parsed.path or "").lstrip("/")),
            "user": unquote(parsed.username or ""),
            "password": unquote(parsed.password or ""),
        }
    if scheme in ("postgresql", "postgres", "postgresql+psycopg2", "postgresql+psycopg"):
        return {
            "kind": "postgresql",
            "host": parsed.hostname or "",
            "port": parsed.port or 5432,
            "database": unquote((parsed.path or "").lstrip("/")),
            "user": unquote(parsed.username or ""),
            "password": unquote(parsed.password or ""),
        }
    if scheme == "sqlite":
        return {"kind": "sqlite", "path": unquote(parsed.path or "")}
    raise ValueError(f"暂不支持该连接协议「{scheme or raw}」，目前支持 MySQL、PostgreSQL 与 SQLite")


def database_save_connection(
    name,
    kind=None,
    url=None,
    path=None,
    host=None,
    port=None,
    database=None,
    user=None,
    password=None,
    ssh_enabled=False,
    ssh_host=None,
    ssh_port=22,
    ssh_user=None,
    ssh_password=None,
    ssh_key_path=None,
    env="dev",
    agent_policy=None,
    aliases="",
    test=True,
    ctx=None,
):
    import db
    from services import database_runtime as runtime, databases

    uid, sid = _owner_uid(ctx)
    if uid is None:
        return json.dumps({"ok": False, "error": "数据库工具需要有效的用户会话"}, ensure_ascii=False)

    try:
        parsed = _parse_connection_url(url) if url else {}
        final_kind = databases._normalize_kind(kind or parsed.get("kind") or ("sqlite" if (path or parsed.get("path")) else "mysql"))
        final_env = str(env or "dev").strip().lower()
        if final_env not in ("prod", "stg", "dev"):
            final_env = "dev"
        final_policy = str(agent_policy or ("ro" if final_env == "prod" else "rw_confirm")).strip().lower()

        session_ws = db.get_session_workspace(sid) if sid else None
        ctx_ws = getattr(ctx, "workspace", None)
        workspace = str(Path(session_ws or ctx_ws or db.DB_PATH.parent).expanduser().resolve())

        # If an owned connection with the exact same name already exists, update it in place.
        existing = next((x for x in databases.connections(uid, None) if x.get("name", "").strip().lower() == str(name or "").strip().lower()), None)
        body = {
            "name": str(name or "").strip(),
            "kind": final_kind,
            "env": final_env,
            "agent_policy": final_policy,
            "aliases": str(aliases or "").strip(),
        }
        if existing:
            body["id"] = existing["id"]
            workspace = existing["workspace"]

        if final_kind == "sqlite":
            raw_path = str(path or parsed.get("path") or "").strip()
            p = Path(raw_path).expanduser()
            if raw_path and not p.is_absolute():
                p = Path(workspace) / p
            body["path"] = str(p.resolve()) if raw_path else ""
        else:
            default_port = 5432 if final_kind == "postgresql" else 3306
            body["host"] = str(host or parsed.get("host") or "").strip()
            body["port"] = int(port or parsed.get("port") or default_port)
            body["database"] = str(database or parsed.get("database") or "").strip()
            body["user"] = str(user or parsed.get("user") or "").strip()
            body["password"] = str(password if password is not None else parsed.get("password", ""))
            use_ssh = bool(ssh_enabled or ssh_host)
            body["ssh_enabled"] = use_ssh
            if use_ssh:
                body["ssh_host"] = str(ssh_host or "").strip()
                body["ssh_port"] = int(ssh_port or 22)
                body["ssh_user"] = str(ssh_user or "").strip()
                body["ssh_password"] = str(ssh_password or "")
                body["ssh_key_path"] = str(ssh_key_path or "").strip()

        cid = databases.save(uid, workspace, body)
        _cache_clear((str(db.DB_PATH), uid))
        connected = False
        connect_error = ""
        if test is not False:
            try:
                res = runtime.connect(uid, workspace, cid)
                connected = bool(res.get("connected"))
            except Exception as err:
                connect_error = str(err)

        target = body["path"] if final_kind == "sqlite" else f"{body['host']}:{body['port']}/{body['database']}"
        if body.get("ssh_enabled"):
            target += f" (via SSH {body['ssh_host']}:{body['ssh_port']})"
        return json.dumps({
            "ok": True,
            "result": {
                "id": cid,
                "name": body["name"],
                "kind": final_kind,
                "env": final_env,
                "agent_policy": final_policy,
                "aliases": body["aliases"],
                "ssh_enabled": bool(body.get("ssh_enabled")),
                "target": target,
                "updated_existing": bool(existing),
                "connected": connected,
                "connect_error": connect_error,
                "hint": "已保存到数据库工作台，打开右上角「数据库工作台」即可查看与使用。",
            },
        }, ensure_ascii=False)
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
    for name in (
        "database_connections",
        "database_schema",
        "database_query",
        "database_execute",
        "database_save_connection",
    )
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
    {
        "type": "function",
        "function": {
            "name": "database_save_connection",
            "description": "创建或更新一个数据库连接并保存到「数据库工作台」（支持 MySQL、PostgreSQL 和 SQLite，支持 SSH 跳板机隧道，支持直接传 mysql://、postgresql:// 或 sqlite:/// 连接串，或分别传 host/port/database/user/password/ssh_* 参数）。保存后默认测试连通性，绝不在返回中暴露密码。",
            "parameters": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "连接名称（如：GEO 生产库、麦芽生产库）"},
                    "kind": {"type": "string", "enum": ["mysql", "postgresql", "sqlite"], "description": "数据库类型（传 url 或 path 时可省略自动推断）"},
                    "url": {"type": "string", "description": "可选：连接串，如 postgresql://user:pass@127.0.0.1:5450/geo 或 mysql://user:pass@host:3306/dbname"},
                    "path": {"type": "string", "description": "SQLite 文件路径"},
                    "host": {"type": "string", "description": "MySQL/PostgreSQL 主机地址（启用 SSH 隧道时填跳板机视角地址如 127.0.0.1）"},
                    "port": {"type": "integer", "description": "数据库端口（MySQL 默认 3306，PostgreSQL 默认 5432）"},
                    "database": {"type": "string", "description": "数据库名"},
                    "user": {"type": "string", "description": "数据库用户名"},
                    "password": {"type": "string", "description": "数据库密码"},
                    "ssh_enabled": {"type": "boolean", "description": "是否启用 SSH 隧道（传入 ssh_host 时自动为 true）"},
                    "ssh_host": {"type": "string", "description": "SSH 跳板机主机地址"},
                    "ssh_port": {"type": "integer", "description": "SSH 端口，默认 22"},
                    "ssh_user": {"type": "string", "description": "SSH 用户名"},
                    "ssh_password": {"type": "string", "description": "SSH 密码"},
                    "ssh_key_path": {"type": "string", "description": "可选：SSH 私钥文件路径"},
                    "env": {"type": "string", "enum": ["dev", "stg", "prod"], "description": "环境标签：dev(本地/开发)、stg(测试)、prod(生产)，默认 dev"},
                    "agent_policy": {"type": "string", "enum": ["ro", "rw_confirm", "deny"], "description": "Agent 访问策略：ro(仅只读)、rw_confirm(允许读写)、deny(禁止访问)；prod 默认 ro，其他默认 rw_confirm"},
                    "aliases": {"type": "string", "description": "可选：别名/备注，便于后续口语查库（如：生产库, geo测试库）"},
                    "test": {"type": "boolean", "description": "保存后是否立即测试连接，默认 true"},
                },
                "required": ["name"],
            },
        },
    },
]
