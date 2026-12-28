"""自进化双层漏斗调度器：
1. 后台 5 分钟 0-Token 增量扫描 /tmp/agent_web.log（仅文件增长时解析，0 模型开销）；
2. AI 深度诊断（支持 Studio 一键手动触发 + 每日 1 次自动复盘最近会话压缩轨迹），
   专门挖掘规则探针抓不到的隐性问题：策略绕弯、隐性返工/摩擦、漏答/答非所问、工具传参缺陷，
   直接生成 L1（热生效规则）/ L2（热生效参数）/ L3（隔离分支源码优化）提案。
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
from typing import Any

import db
from services import evolution_probe, evolution_worker

log = logging.getLogger(__name__)

_LOG_SCAN_INTERVAL_S = 300.0        # 每 5 分钟 0-Token 增量扫一次日志
_DAILY_DIAG_INTERVAL_S = 86400.0    # 每日最多自动 AI 深度复盘 1 次

_SCHED_LOCK = threading.Lock()
_SCHED_STARTED = False
_LAST_LOG_SIG: tuple[float, int] | None = None

AI_DIAG_PROMPT = """你是一名资深 AI Coding Agent 架构师，正在对系统最近的真实会话轨迹做「AI 深度诊断」。
请从下面的压缩轨迹摘要中，找出**规则探针抓不到的高价值隐性问题**（宁缺毋滥，最多输出 4 条；如果一切正常输出空数组 []）：
1. 策略绕弯（latency）：本来 1~2 步就能完成，却绕了多步读无关文件或反复查重；
2. 隐性返工与体验摩擦（friction）：用户后续纠正「查错了」「不是这个意思」「别改代码」等；
3. Token 浪费（token）：重复读取大文件、工具返回冗余或提示词低效；
4. 潜在缺陷 / 工具传参易错（bug）：同一工具反复报错重试或回答明显漏答。

严格只输出 JSON 数组（不要 Markdown 围栏外的多余解释），每项字段如下：
[
  {{
    "session_id": "命中的会话 ID（从摘要里原样复制，若跨会话填主会话 ID）",
    "category": "bug | latency | token | friction",
    "level": "L1 | L2 | L3（行为约束用 L1，参数阈值用 L2，改代码用 L3）",
    "title": "16~40 字精炼中文问题标题",
    "metric": "预期收益或现象量化（如：减少 4 步冗余工具调用 / 预计省 30% Token）",
    "summary": "根因分析与具体改进策略（40~120 字）",
    "suggested_diff": "建议变更预览（L1 写 + [L1 规则] ...；L2/L3 写简明 +/- 改动要点）"
  }}
]

【近期会话压缩轨迹摘要】
{digest}
"""


def _short_hash(text: str) -> str:
    return hashlib.sha1((text or "").encode("utf-8", errors="ignore")).hexdigest()[:10]


def build_sessions_digest(session_id: str | None = None, max_sessions: int = 6) -> tuple[str, list[str]]:
    """构建脱敏压缩的会话轨迹摘要（总长 <= 4800 字符，控制单次诊断只消耗 ~2k-3k Tokens）。"""
    sids: list[str] = []
    if session_id:
        sids = [session_id]
    else:
        with db._conn() as conn:
            rows = conn.execute(
                "SELECT id FROM sessions WHERE archived=0 ORDER BY updated DESC LIMIT ?",
                (max_sessions,),
            ).fetchall()
        sids = [r["id"] for r in rows]

    blocks: list[str] = []
    used_sids: list[str] = []
    for sid in sids:
        try:
            msgs = db.get_messages(sid) or []
        except Exception:
            msgs = []
        if not msgs:
            continue
        used_sids.append(sid)
        metrics = db.get_session_evolution_metrics(sid)
        lines = [
            f"=== 会话 {sid}（平均耗时 {metrics['avg_latency_s']}s | 累计 Token {metrics['total_tokens']} | 插话 {metrics['friction_count']} 次）==="
        ]
        tool_seq: list[str] = []
        for m in msgs[-14:]:
            role = m.get("role")
            if role == "user":
                txt = str(m.get("_input_text") or m.get("content") or "").strip().replace("\n", " ")[:180]
                if txt:
                    lines.append(f"  [用户] {txt}")
            elif role == "assistant":
                tcalls = m.get("tool_calls") or []
                for tc in tcalls:
                    fn = (tc.get("function") or {}).get("name") if isinstance(tc, dict) else None
                    if fn:
                        tool_seq.append(str(fn))
                ans = str(m.get("content") or "").strip().replace("\n", " ")[:160]
                if ans:
                    lines.append(f"  [助手] {ans}")
            elif role == "tool":
                c = str(m.get("content") or "")
                if '"ok": false' in c or "Error" in c[:120] or "错误" in c[:120]:
                    lines.append(f"  [工具失败 {m.get('name', 'tool')}] {c[:120].replace(chr(10), ' ')}")
        if tool_seq:
            lines.append(f"  [工具调用序列({len(tool_seq)}步)] " + " -> ".join(tool_seq[-18:]))
        blocks.append("\n".join(lines))

    digest = "\n\n".join(blocks)[:4800]
    return digest, used_sids


def parse_ai_findings(raw: str) -> list[dict[str, Any]]:
    text = (raw or "").strip()
    if not text:
        return []
    text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.I)
    text = re.sub(r"\s*```$", "", text)
    m = re.search(r"\[[\s\S]*\]", text)
    if not m:
        return []
    try:
        arr = json.loads(m.group(0))
        if not isinstance(arr, list):
            return []
    except Exception:
        return []

    out: list[dict[str, Any]] = []
    for it in arr[:5]:
        if not isinstance(it, dict):
            continue
        title = str(it.get("title") or "").strip()[:120]
        if not title:
            continue
        cat = str(it.get("category") or "friction").lower()
        if cat not in ("bug", "latency", "token", "friction"):
            cat = "friction"
        lvl = str(it.get("level") or "L3").upper()
        if lvl not in ("L1", "L2", "L3"):
            lvl = "L3"
        out.append({
            "session_id": str(it.get("session_id") or "").strip() or None,
            "category": cat,
            "level": lvl,
            "title": title,
            "metric": str(it.get("metric") or "AI 深度诊断发现").strip()[:120],
            "summary": str(it.get("summary") or "").strip()[:600],
            "suggested_diff": str(it.get("suggested_diff") or "").strip()[:1000],
        })
    return out


def run_ai_deep_diagnosis(*, session_id: str | None = None, max_sessions: int = 6) -> dict[str, Any]:
    """调用全局可用大模型对近期会话压缩轨迹做深度诊断并落库。"""
    digest, used_sids = build_sessions_digest(session_id=session_id, max_sessions=max_sessions)
    if not digest.strip():
        return {"ok": True, "found": 0, "items": [], "model": "", "message": "暂无可诊断的会话轨迹"}

    clients = evolution_worker._list_candidate_llms()
    if not clients:
        return {"ok": False, "found": 0, "items": [], "message": "没有可用的 LLM 模型通道"}

    prompt = AI_DIAG_PROMPT.format(digest=digest)
    raw_reply = ""
    used_model = ""
    last_err = None
    for client, label, _ in clients:
        try:
            msg = client.chat([{"role": "user", "content": prompt}], temperature=0.2)
            db.record_client_usage(
                session_id or "__evolution_diag__", "evolution", msg,
                getattr(client, "_provider_id", ""), getattr(client, "_model_name", ""),
            )
            raw_reply = msg.get("content") if isinstance(msg, dict) else str(msg or "")
            used_model = label
            if raw_reply.strip():
                break
        except Exception as exc:
            last_err = f"{label}: {exc}"
            continue

    if not used_model:
        return {"ok": False, "found": 0, "items": [], "message": f"模型调用失败：{last_err}"}

    findings = parse_ai_findings(raw_reply)
    saved: list[dict[str, Any]] = []
    for f in findings:
        target_sid = f["session_id"] if f["session_id"] in used_sids else (session_id or (used_sids[0] if used_sids else None))
        fp = f"fp_ai_{f['category']}_{_short_hash(f['title'])}"
        status = "hot_ready" if f["level"] in ("L1", "L2") else "pending"
        saved.append(db.upsert_evolution_item(
            fingerprint=fp,
            category=f["category"],
            level=f["level"],
            status=status,
            title=f["title"],
            metric=f"{f['metric']} · AI 深度诊断",
            summary=f["summary"],
            evidence=f"[ai_deep_diagnosis] model={used_model} sessions={','.join(s[:8] for s in used_sids)}\n\n{digest[:1600]}",
            diff_text=f["suggested_diff"] or "+ 待派发至 evolve/next 生成补丁",
            source="ai_diag",
            session_id=target_sid,
        ))

    now = time.time()
    db.set_setting("evolution_last_ai_diag", {"at": now, "model": used_model, "found": len(saved)})
    return {
        "ok": True,
        "found": len(saved),
        "items": saved,
        "model": used_model,
        "last_run": now,
    }


def compact_l1_rules() -> dict[str, Any]:
    """用大模型将多条重复/零散的 L1 生效规则合并精简为 <= 8 条高密度规则，防止系统提示词稀释。"""
    rules = db.list_evolution_rules(level="L1", enabled_only=True)
    if len(rules) <= 1:
        return {"ok": True, "before_count": len(rules), "after_count": len(rules), "rules": db.list_evolution_rules(enabled_only=False), "message": "当前规则已足够精简"}

    clients = evolution_worker._list_candidate_llms()
    if not clients:
        return {"ok": False, "message": "没有可用的 LLM 模型通道"}

    bullet_list = "\n".join(f"{i+1}. {r['rule_value']}" for i, r in enumerate(rules))
    prompt = (
        "以下是 AI Coding Agent 积累的 L1 行为规则列表。请去重、合并语义重叠的条目，保留所有核心约束，"
        "精简为最多 8 条简明、无歧义的中文规则。\n"
        "严格只输出 JSON 字符串数组（如 [\"规则1\", \"规则2\"]），不要多余解释：\n\n"
        f"{bullet_list}"
    )

    merged: list[str] = []
    last_err = None
    for client, label, _ in clients:
        try:
            msg = client.chat([{"role": "user", "content": prompt}], temperature=0.1)
            db.record_client_usage(
                "__evolution_compact__", "evolution", msg,
                getattr(client, "_provider_id", ""), getattr(client, "_model_name", ""),
            )
            raw = (msg.get("content") if isinstance(msg, dict) else str(msg or "")).strip()
            raw = re.sub(r"^```(?:json)?\s*", "", raw, flags=re.I)
            raw = re.sub(r"\s*```$", "", raw)
            m = re.search(r"\[[\s\S]*\]", raw)
            if m:
                arr = json.loads(m.group(0))
                if isinstance(arr, list):
                    merged = [str(x).strip()[:200] for x in arr if str(x).strip()][:8]
                    if merged:
                        break
        except Exception as exc:
            last_err = f"{label}: {exc}"
            continue

    if not merged:
        return {"ok": False, "message": f"精简失败：{last_err or '模型未返回有效规则列表'}"}

    before_cnt = len(rules)
    for r in rules:
        db.delete_evolution_rule(r["id"])
    for text in merged:
        db.upsert_evolution_rule(
            item_id=None,
            level="L1",
            rule_key=f"l1:compact_{_short_hash(text)}",
            rule_value=text,
        )
    return {
        "ok": True,
        "before_count": before_cnt,
        "after_count": len(merged),
        "rules": db.list_evolution_rules(enabled_only=False),
    }


def _scan_log_if_changed() -> int:
    global _LAST_LOG_SIG
    p = evolution_probe.BACKEND_LOG_PATH
    if not p.is_file():
        return 0
    try:
        st = p.stat()
        sig = (st.st_mtime, st.st_size)
    except OSError:
        return 0
    if _LAST_LOG_SIG == sig:
        return 0
    _LAST_LOG_SIG = sig
    return len(evolution_probe.scan_backend_log())


def start_background_scheduler() -> None:
    """启动轻量后台守护线程：每 5 分钟 0-Token 增量扫日志 + 每日 1 次自动 AI 深度复盘。"""
    global _SCHED_STARTED
    with _SCHED_LOCK:
        if _SCHED_STARTED:
            return
        _SCHED_STARTED = True

    def _loop() -> None:
        time.sleep(15.0)  # 等待服务完全启动
        while True:
            try:
                _scan_log_if_changed()
                last = db.get_setting("evolution_last_ai_diag") or {}
                last_at = float(last.get("at") or 0.0) if isinstance(last, dict) else 0.0
                if (time.time() - last_at) >= _DAILY_DIAG_INTERVAL_S:
                    # 仅在过去 24h 内确实有会话活动时才自动复盘，空闲时不烧 Token
                    with db._conn() as conn:
                        cnt_row = conn.execute(
                            "SELECT COUNT(*) AS c FROM sessions WHERE updated > ?",
                            (max(last_at, time.time() - _DAILY_DIAG_INTERVAL_S),),
                        ).fetchone()
                    if cnt_row and int(cnt_row["c"] or 0) > 0:
                        log.info("[自进化调度] 触发每日自动 AI 深度诊断")
                        run_ai_deep_diagnosis(max_sessions=6)
            except Exception:
                log.exception("[自进化调度] 后台扫描周期异常（忽略）")
            time.sleep(_LOG_SCAN_INTERVAL_S)

    threading.Thread(target=_loop, name="evolution-scheduler", daemon=True).start()
