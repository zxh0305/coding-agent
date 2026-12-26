"""AI-assisted SQL generation for the Database Workbench using the active LLM."""
from __future__ import annotations

import re

from services import databases, model_resolve


_FENCE_RE = re.compile(r"```(?:sql)?\s*([\s\S]*?)```", re.I)


def _extract_sql(text: str) -> str:
    raw = str(text or "").strip()
    m = _FENCE_RE.search(raw)
    if m:
        raw = m.group(1).strip()
    return raw.strip()


def _schema_context(uid: int, workspace: str, conn_id: str, table: str = "") -> str:
    lines: list[str] = []
    try:
        cat = databases.catalog(uid, workspace, conn_id, page=0, search="")
        items = cat.get("items") or []
        names = [it["name"] for it in items[:60]]
        if names:
            lines.append("可用表与视图：" + ", ".join(names))
        if table:
            sch = databases.table_schema(uid, workspace, conn_id, table)
            cols = [f"{r[0]} ({r[1]})" for r in (sch.get("rows") or [])[:50]]
            if cols:
                lines.append(f"当前选中表 {table} 字段：" + ", ".join(cols))
        elif len(names) <= 12:
            for t in names[:12]:
                try:
                    sch = databases.table_schema(uid, workspace, conn_id, t)
                    cols = [f"{r[0]}({r[1]})" for r in (sch.get("rows") or [])[:20]]
                    if cols:
                        lines.append(f"表 {t}: " + ", ".join(cols))
                except Exception:
                    continue
    except Exception:
        pass
    return "\n".join(lines) or "（暂无可用表结构信息）"


def generate_sql(uid: int, workspace: str, conn_id: str, prompt: str, *, table: str = "", sid: str | None = None) -> dict:
    q = str(prompt or "").strip()
    if not q or len(q) > 1000:
        raise ValueError("请输入想查询的中文描述（1–1000 字）")
    item = databases._normalize_meta(databases._get(uid, workspace, conn_id))
    dialect = "MySQL" if item["kind"] == "mysql" else "SQLite"
    ro_only = item.get("env") == "prod" or item.get("agent_policy") == "ro"
    schema_txt = _schema_context(uid, workspace, conn_id, table=str(table or "").strip())

    try:
        _, client, model, _, _ = model_resolve._resolve_client(sid)
    except SystemExit as exc:
        raise ValueError(str(exc)) from None
    except Exception as exc:
        raise ValueError(f"模型未就绪：{exc}") from None

    sys_msg = (
        f"你是资深 {dialect} SQL 专家。根据用户的自然语言需求与下方表结构，生成一条可直接执行的标准 {dialect} SQL 语句。\n"
        "严格要求：\n"
        "1. 只输出纯 SQL 语句本身，不要输出解释文字、不要多余注释；\n"
        "2. 查询语句默认带合理的 LIMIT（如 LIMIT 100）避免全表扫爆；\n"
        + ("3. 当前是生产/只读连接，严禁生成 INSERT/UPDATE/DELETE/DROP/ALTER 等写操作，只生成只读 SELECT。\n" if ro_only else "")
        + f"\n【数据库元信息】\n连接：{item['name']}（{dialect}）\n{schema_txt}"
    )
    last_err = None
    resp = None
    for _ in range(2):
        try:
            resp = client.chat([
                {"role": "system", "content": sys_msg},
                {"role": "user", "content": q},
            ])
            break
        except Exception as exc:
            last_err = exc
    if resp is None:
        raise ValueError(f"AI 生成 SQL 失败：{last_err}") from None

    content = ""
    if isinstance(resp, dict):
        content = resp.get("content") or ""
        if not content and isinstance(resp.get("choices"), list) and resp["choices"]:
            content = (resp["choices"][0].get("message") or {}).get("content") or ""
    sql = _extract_sql(content)
    if not sql:
        raise ValueError("模型未返回有效 SQL，请换个描述重试")
    return {"sql": sql, "model": model}
