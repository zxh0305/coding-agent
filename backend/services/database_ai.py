"""AI-assisted SQL generation for the Database Workbench using the active LLM."""
from __future__ import annotations

import re

import db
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


def _candidate_models(sid: str | None = None) -> list[tuple[dict, str]]:
    """Collect candidate (provider, model) pairs for AI SQL generation:
    1. Global default active_model
    2. Current session model (if provided and different)
    3. All other enabled providers' first enabled model (automatic fallback)
    """
    candidates: list[tuple[dict, str]] = []
    seen: set[tuple[str, str]] = set()

    def _add(hit: tuple[dict, str] | None) -> None:
        if not hit:
            return
        prov, model = hit
        if not prov or not model:
            return
        key = (str(prov.get("id", "")), str(model))
        if key in seen:
            return
        seen.add(key)
        candidates.append((prov, str(model)))

    _add(model_resolve._match_active(db.get_setting("active_model")))
    if sid:
        _add(model_resolve._match_active(db.get_session_model(sid)))
    for prov in db.list_providers():
        if not prov.get("enabled"):
            continue
        enabled = [m["name"] for m in (prov.get("models") or []) if m.get("enabled")]
        if enabled:
            _add((prov, enabled[0]))
    return candidates


def _extract_response_content(resp: object) -> str:
    if isinstance(resp, dict):
        content = resp.get("content") or ""
        if not content and isinstance(resp.get("choices"), list) and resp["choices"]:
            content = (resp["choices"][0].get("message") or {}).get("content") or ""
        return str(content)
    return ""


def generate_sql(uid: int, workspace: str, conn_id: str, prompt: str, *, table: str = "", sid: str | None = None) -> dict:
    q = str(prompt or "").strip()
    if not q or len(q) > 1000:
        raise ValueError("请输入想查询的中文描述（1–1000 字）")
    item = databases._normalize_meta(databases._get(uid, workspace, conn_id))
    dialect = "MySQL" if item["kind"] == "mysql" else "SQLite"
    ro_only = item.get("env") == "prod" or item.get("agent_policy") == "ro"
    schema_txt = _schema_context(uid, workspace, conn_id, table=str(table or "").strip())

    candidates = _candidate_models(sid)
    if not candidates:
        raise ValueError("没有已启用的模型，请在「管理模型」中添加并启用至少一个模型")

    sys_msg = (
        f"你是资深 {dialect} SQL 专家。根据用户的自然语言需求与下方表结构，生成一条可直接执行的标准 {dialect} SQL 语句。\n"
        "严格要求：\n"
        "1. 只输出纯 SQL 语句本身，不要输出解释文字、不要多余注释；\n"
        "2. 查询语句默认带合理的 LIMIT（如 LIMIT 100）避免全表扫爆；\n"
        + ("3. 当前是生产/只读连接，严禁生成 INSERT/UPDATE/DELETE/DROP/ALTER 等写操作，只生成只读 SELECT。\n" if ro_only else "")
        + f"\n【数据库元信息】\n连接：{item['name']}（{dialect}）\n{schema_txt}"
    )
    messages = [
        {"role": "system", "content": sys_msg},
        {"role": "user", "content": q},
    ]

    errors: list[str] = []
    for prov, model in candidates:
        pname = str(prov.get("name") or prov.get("id") or "模型")
        try:
            client = model_resolve.create_client(
                prov.get("api_format", "openai"),
                api_key=prov.get("api_key", ""),
                base_url=prov.get("base_url", ""),
                model=model,
                reasoning_replay=bool(prov.get("reasoning_replay")),
            )
            resp = client.chat(messages)
            sql = _extract_sql(_extract_response_content(resp))
            if sql:
                return {"sql": sql, "model": model, "provider": pname}
            errors.append(f"{pname}/{model}: 未返回有效 SQL")
        except Exception as exc:
            msg = str(exc).strip().splitlines()[0][:140] if str(exc).strip() else type(exc).__name__
            errors.append(f"{pname}/{model}: {msg}")

    raise ValueError("所有可用模型均生成失败：" + "；".join(errors))
