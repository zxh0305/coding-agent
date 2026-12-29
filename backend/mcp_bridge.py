#!/usr/bin/env python3
"""coding-agent 本地 MCP Bridge（stdio JSON-RPC 2.0）。

由外部 Agent CLI（Claude Code / Codex CLI）通过 --mcp-config 按需拉起，
将当前会话的「数据库工作台」只读能力安全暴露给外部 CLI，实现与内置 Agent
工具平权：
  - coding_agent_db_connections: 列出当前用户已配置的数据库连接（脱敏，绝不吐密码）
  - coding_agent_db_schema:      查看指定数据库的表结构与列定义
  - coding_agent_db_query:       执行只读 SELECT / SHOW / DESCRIBE / EXPLAIN 查询

鉴权隔离：只通过子进程环境变量 AGENT_USER_ID / AGENT_SESSION_ID 限定作用域，
不开放任何网络端口，不向配置文件写入数据库凭据。
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import db  # noqa: E402
from services import databases as db_service  # noqa: E402


TOOLS = [
    {
        "name": "coding_agent_db_connections",
        "description": "列出当前用户在豆沙包 Coding 数据库工作台里已配置的数据库连接列表（名称、类型、环境、只读状态；不含密码）。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "coding_agent_db_schema",
        "description": "读取指定数据库连接下的表清单或单表字段/索引结构。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "connection": {"type": "string", "description": "数据库连接名称或 ID（从 coding_agent_db_connections 获取）"},
                "table": {"type": "string", "description": "可选：指定表名查看详细列定义"},
            },
            "required": ["connection"],
        },
    },
    {
        "name": "coding_agent_db_query",
        "description": "在指定数据库连接上执行只读 SQL 查询（仅允许 SELECT / SHOW / DESCRIBE / EXPLAIN / WITH）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "connection": {"type": "string", "description": "数据库连接名称或 ID"},
                "sql": {"type": "string", "description": "只读 SQL 语句"},
                "limit": {"type": "integer", "description": "最大返回行数，默认 50"},
            },
            "required": ["connection", "sql"],
        },
    },
]


def _resolve_uid() -> int:
    raw = os.environ.get("AGENT_USER_ID", "").strip()
    if raw.isdigit():
        return int(raw)
    sid = os.environ.get("AGENT_SESSION_ID", "").strip()
    if sid:
        owner = db.session_owner(sid)
        if owner is not None:
            return int(owner)
    return 1


def _find_connection(uid: int, ident: str) -> dict | None:
    key = str(ident or "").strip()
    if not key:
        return None
    conns = db.list_db_connections(uid)
    for c in conns:
        if str(c.get("id")) == key or str(c.get("name")) == key:
            return c
    low = key.lower()
    for c in conns:
        if low in str(c.get("name") or "").lower():
            return c
    return None


def _call_tool(name: str, args: dict) -> tuple[bool, str]:
    uid = _resolve_uid()
    try:
        if name == "coding_agent_db_connections":
            conns = db.list_db_connections(uid)
            safe = [
                {
                    "id": c.get("id"),
                    "name": c.get("name"),
                    "db_type": c.get("db_type"),
                    "host": c.get("host"),
                    "port": c.get("port"),
                    "database": c.get("database_name"),
                    "readonly": bool(c.get("readonly", 1)),
                }
                for c in conns
            ]
            return True, json.dumps({"connections": safe}, ensure_ascii=False, indent=2)

        if name == "coding_agent_db_schema":
            conn = _find_connection(uid, args.get("connection", ""))
            if not conn:
                return False, f"未找到数据库连接：{args.get('connection')}"
            table = str(args.get("table") or "").strip()
            if table:
                res = db_service.describe_table(uid, conn["id"], table)
            else:
                res = db_service.list_tables(uid, conn["id"])
            return True, json.dumps(res, ensure_ascii=False, indent=2)[:16000]

        if name == "coding_agent_db_query":
            conn = _find_connection(uid, args.get("connection", ""))
            if not conn:
                return False, f"未找到数据库连接：{args.get('connection')}"
            sql = str(args.get("sql") or "").strip()
            if not sql:
                return False, "sql 不能为空"
            lim = max(1, min(200, int(args.get("limit") or 50)))
            res = db_service.run_readonly_query(uid, conn["id"], sql, limit=lim)
            return True, json.dumps(res, ensure_ascii=False, indent=2)[:16000]

        return False, f"未知工具：{name}"
    except Exception as exc:
        return False, f"工具执行失败：{exc}"


def _write(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        req_id = req.get("id")
        method = req.get("method", "")
        params = req.get("params") or {}

        if method == "initialize":
            _write({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "coding-agent-bridge", "version": "1.0.0"},
                },
            })
        elif method == "notifications/initialized":
            continue
        elif method == "tools/list":
            _write({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            tname = str(params.get("name") or "")
            targs = params.get("arguments") or {}
            ok, text = _call_tool(tname, targs)
            _write({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": text}],
                    "isError": not ok,
                },
            })
        elif req_id is not None:
            _write({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": f"Method not found: {method}"},
            })


if __name__ == "__main__":
    main()
