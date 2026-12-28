"""AI-assisted SQL generation for the Database Workbench using the active LLM."""
from __future__ import annotations

import os
import re
import threading
import time

import db
from services import databases, model_resolve


_FENCE_RE = re.compile(r"```(?:sql)?\s*([\s\S]*?)```", re.I)
_ENRICH_LOCK = threading.Lock()
_ENRICHING_IDS: set[str] = set()

# Schema 批量缓存（TTL 5 分钟）：避免 SSH/远端库每次 AI 写 SQL 都重新查几十张表
_SCHEMA_CACHE_TTL = 300.0
_SCHEMA_CACHE_LOCK = threading.Lock()
_SCHEMA_CACHE: dict[tuple[int, str], tuple[float, dict[str, list[str]]]] = {}

# 模型通道健康记忆：刚成功的优先，刚失败的冷却 60s 排到末尾
_MODEL_HEALTH_LOCK = threading.Lock()
_LAST_GOOD_KEY: tuple[str, str] | None = None
_MODEL_COOLDOWN: dict[tuple[str, str], float] = {}
_COOLDOWN_SECONDS = 60.0


def _extract_sql(text: str) -> str:
    raw = str(text or "").strip()
    m = _FENCE_RE.search(raw)
    if m:
        raw = m.group(1).strip()
    return raw.strip()


def _pick_tables_for_schema(names: list[str], *, table: str = "", prompt: str = "", limit: int = 40) -> list[str]:
    if len(names) <= limit:
        ordered = [table] + [n for n in names if n != table] if table and table in names else list(names)
        return ordered
    q_low = str(prompt or "").lower()
    tokens = [t for t in re.findall(r"[a-z0-9_]{2,}", q_low) if len(t) >= 2]
    scored: list[tuple[int, int, str]] = []
    for idx, name in enumerate(names):
        low = name.lower()
        score = 0
        if table and name == table:
            score += 100
        for tk in tokens:
            if tk in low or low in tk:
                score += 10
        scored.append((-score, idx, name))
    scored.sort()
    return [name for _, _, name in scored[:limit]]


def _fetch_all_table_columns(uid: int, workspace: str, conn_id: str, item: dict) -> dict[str, list[str]]:
    """Fetch all table -> [col(type), ...] in a SINGLE connection, cached for 5 minutes."""
    cache_key = (int(uid), str(conn_id))
    now = time.monotonic()
    with _SCHEMA_CACHE_LOCK:
        hit = _SCHEMA_CACHE.get(cache_key)
        if hit and now - hit[0] < _SCHEMA_CACHE_TTL:
            return hit[1]

    kind = databases._normalize_kind(item.get("kind"))
    grouped: dict[str, list[str]] = {}
    conn = None
    cur = None
    try:
        conn = databases._connect(item, metadata=True)
        cur = conn.cursor()
        if kind == "sqlite":
            cur.execute("SELECT name FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
            t_names = [r[0] for r in cur.fetchall()][:120]
            for tn in t_names:
                q = '"' + tn.replace('"', '""') + '"'
                cur.execute(f"PRAGMA table_info({q})")
                grouped[tn] = [f"{r[1]}({r[2]})" for r in cur.fetchall()[:40]]
        elif kind == "postgresql":
            cur.execute(
                "SELECT table_name, column_name, data_type "
                "FROM information_schema.columns "
                "WHERE table_schema = current_schema() "
                "ORDER BY table_name, ordinal_position"
            )
            for tn, cn, dt in cur.fetchall():
                cols = grouped.setdefault(tn, [])
                if len(cols) < 40:
                    cols.append(f"{cn}({dt})")
        else:
            cur.execute(
                "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE "
                "FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA = DATABASE() "
                "ORDER BY TABLE_NAME, ORDINAL_POSITION"
            )
            for tn, cn, dt in cur.fetchall():
                cols = grouped.setdefault(tn, [])
                if len(cols) < 40:
                    cols.append(f"{cn}({dt})")
    except Exception:
        return grouped
    finally:
        for obj in (cur, conn):
            try:
                if obj is not None:
                    obj.close()
            except Exception:
                pass

    if grouped:
        with _SCHEMA_CACHE_LOCK:
            _SCHEMA_CACHE[cache_key] = (time.monotonic(), grouped)
    return grouped


def _schema_context(uid: int, workspace: str, conn_id: str, table: str = "", prompt: str = "", item: dict | None = None) -> str:
    lines: list[str] = []
    try:
        meta = item or databases._get(uid, workspace, conn_id)
        grouped = _fetch_all_table_columns(uid, workspace, conn_id, meta)
        names = list(grouped.keys())
        if names:
            lines.append(f"可用表与视图（共 {len(names)} 个）：" + ", ".join(names[:120]))
        targets = _pick_tables_for_schema(names, table=table, prompt=prompt, limit=40)
        for t in targets:
            cols = grouped.get(t) or []
            if cols:
                prefix = "★ 当前选中表" if table and t == table else "表"
                lines.append(f"{prefix} {t}: " + ", ".join(cols))
    except Exception:
        pass
    return "\n".join(lines) or "（暂无可用表结构信息）"


def _explain_check(uid: int, workspace: str, conn_id: str, item: dict, sql: str) -> str | None:
    """Run a zero-side-effect EXPLAIN check on read-only SELECT/WITH SQL.
    Reuses the live runtime handle if already connected (avoids extra SSH handshake!).
    """
    cleaned = str(sql or "").strip().removesuffix(";").strip()
    if not cleaned or ";" in cleaned:
        return None
    if not re.match(r"^(SELECT|WITH)\b", cleaned, re.I):
        return None

    # 优先复用已建立的活跃长连接（SSH 隧道场景省去一次完整 SSH 握手）
    try:
        from services import database_runtime as runtime
        key = runtime._key(uid, workspace, conn_id)
        with runtime._LOCK:
            entry = runtime._HANDLES.get(key)
        if entry is not None and entry["lock"].acquire(timeout=1.0):
            try:
                if entry.get("conn") is not None and runtime._alive(entry):
                    cur = entry["conn"].cursor()
                    try:
                        cur.execute("EXPLAIN " + cleaned)
                        cur.fetchall()
                        return None
                    except Exception as exc:
                        try:
                            entry["conn"].rollback()
                        except Exception:
                            pass
                        return str(exc).strip() or type(exc).__name__
                    finally:
                        try:
                            cur.close()
                        except Exception:
                            pass
            finally:
                entry["lock"].release()
    except Exception:
        pass

    conn = None
    cur = None
    try:
        conn = databases._connect(item)
        cur = conn.cursor()
        cur.execute("EXPLAIN " + cleaned)
        cur.fetchall()
        return None
    except Exception as exc:
        return str(exc).strip() or type(exc).__name__
    finally:
        for obj in (cur, conn):
            try:
                if obj is not None:
                    obj.close()
            except Exception:
                pass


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

    # 最近成功通道优先，冷却中的失败通道自动排到末尾，避免每次都撞死通道
    now = time.monotonic()
    with _MODEL_HEALTH_LOCK:
        good = _LAST_GOOD_KEY
        cooling = {k for k, until in _MODEL_COOLDOWN.items() if until > now}
    if good or cooling:
        candidates.sort(key=lambda pm: (
            1 if (str(pm[0].get("id", "")), pm[1]) in cooling else 0,
            0 if (str(pm[0].get("id", "")), pm[1]) == good else 1,
        ))
    return candidates


def _mark_model_ok(prov: dict, model: str) -> None:
    global _LAST_GOOD_KEY
    key = (str(prov.get("id", "")), str(model))
    with _MODEL_HEALTH_LOCK:
        _LAST_GOOD_KEY = key
        _MODEL_COOLDOWN.pop(key, None)


def _mark_model_failed(prov: dict, model: str) -> None:
    key = (str(prov.get("id", "")), str(model))
    with _MODEL_HEALTH_LOCK:
        _MODEL_COOLDOWN[key] = time.monotonic() + _COOLDOWN_SECONDS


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
    kind = databases._normalize_kind(item["kind"])
    dialect = "PostgreSQL" if kind == "postgresql" else ("MySQL" if kind == "mysql" else "SQLite")
    ro_only = item.get("env") == "prod" or item.get("agent_policy") == "ro"
    schema_txt = _schema_context(uid, workspace, conn_id, table=str(table or "").strip(), prompt=q, item=item)

    candidates = _candidate_models(sid)
    if not candidates:
        raise ValueError("没有已启用的模型，请在「管理模型」中添加并启用至少一个模型")

    sys_msg = (
        f"你是资深 {dialect} SQL 专家。根据用户的自然语言需求与下方真实表结构，生成一条可直接执行的标准 {dialect} SQL 语句。\n"
        "严格要求：\n"
        "1. 只输出纯 SQL 语句本身，不要输出解释文字、不要多余注释；\n"
        "2. 严格只使用下方【表结构】中真实存在的表名和字段名，绝不臆造字段（例如表里是 created 就绝不能写成 created_at）；\n"
        "3. 查询语句默认带合理的 LIMIT（如 LIMIT 100）避免全表扫爆；\n"
        + ("4. 当前是生产/只读连接，严禁生成 INSERT/UPDATE/DELETE/DROP/ALTER 等写操作，只生成只读 SELECT。\n" if ro_only else "")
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
            db.record_client_usage("__database_ai__", "database_ai", resp, prov.get("id", ""), model)
            sql = _extract_sql(_extract_response_content(resp))
            if sql:
                _mark_model_ok(prov, model)
                conv = list(messages)
                for _ in range(2):
                    check_err = _explain_check(uid, workspace, conn_id, item, sql)
                    if not check_err:
                        break
                    conv.append({"role": "assistant", "content": sql})
                    conv.append({
                        "role": "user",
                        "content": (
                            f"这条 SQL 在数据库 EXPLAIN 预检时报错：{check_err}\n"
                            "请严格对照上方【数据库元信息】中的真实表名与字段名修正错误，只输出修正后的纯 SQL。"
                        ),
                    })
                    fix_resp = client.chat(conv)
                    db.record_client_usage("__database_ai__", "database_ai", fix_resp, prov.get("id", ""), model)
                    fixed = _extract_sql(_extract_response_content(fix_resp))
                    if not fixed:
                        break
                    sql = fixed
                return {"sql": sql, "model": model, "provider": pname}
            _mark_model_failed(prov, model)
            errors.append(f"{pname}/{model}: 未返回有效 SQL")
        except Exception as exc:
            _mark_model_failed(prov, model)
            msg = str(exc).strip().splitlines()[0][:140] if str(exc).strip() else type(exc).__name__
            errors.append(f"{pname}/{model}: {msg}")

    raise ValueError("所有可用模型均生成失败：" + "；".join(errors))


def summarize_sql_title(sql: str) -> str:
    """Ask an available global model to summarize a SQL query in 6-16 plain Chinese characters."""
    text = str(sql or "").strip()
    if not text:
        return ""
    candidates = _candidate_models(None)
    if not candidates:
        return ""
    messages = [
        {
            "role": "system",
            "content": (
                "用 6 到 16 个中文字概括下面这条 SQL 是用来查什么或改什么的。"
                "要求：直接说业务用途（如「查询可用模型列表」「统计用户 zxh 的任务与用量」「查询用户总数」），"
                "不要出现英文表名、不要引号、不要句号、不要任何解释。"
            ),
        },
        {"role": "user", "content": text[:1500]},
    ]
    for prov, model in candidates:
        try:
            client = model_resolve.create_client(
                prov.get("api_format", "openai"),
                api_key=prov.get("api_key", ""),
                base_url=prov.get("base_url", ""),
                model=model,
                reasoning_replay=bool(prov.get("reasoning_replay")),
            )
            resp = client.chat(messages)
            db.record_client_usage("__database_ai__", "database_ai", resp, prov.get("id", ""), model)
            raw = _extract_response_content(resp).strip().splitlines()[0] if _extract_response_content(resp).strip() else ""
            clean = raw.strip(" 「」『』\"'。，；：.,;:")[:40]
            if clean:
                _mark_model_ok(prov, model)
                return clean
        except Exception:
            _mark_model_failed(prov, model)
            continue
    return ""


def enrich_history_titles_async(entries: list[dict]) -> None:
    """Background-enrich history entries lacking a natural Chinese title (deduplicated by SQL)."""
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return
    todo: list[tuple[str, str]] = []
    with _ENRICH_LOCK:
        for item in entries[:20]:
            eid = str(item.get("id") or "")
            if not eid or item.get("title_source") in ("user", "ai") or eid in _ENRICHING_IDS:
                continue
            sql = str(item.get("sql") or "").strip()
            if not sql:
                continue
            _ENRICHING_IDS.add(eid)
            todo.append((eid, sql))
    if not todo:
        return

    def _worker() -> None:
        from services import database_history as history
        cache: dict[str, str] = {}
        try:
            for eid, sql in todo:
                key = " ".join(sql.split())
                if key not in cache:
                    cache[key] = summarize_sql_title(sql)
                if cache[key]:
                    history.update_title(eid, cache[key], title_source="ai")
        finally:
            with _ENRICH_LOCK:
                for eid, _ in todo:
                    _ENRICHING_IDS.discard(eid)

    threading.Thread(target=_worker, name="db-history-title", daemon=True).start()
