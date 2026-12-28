"""自进化 0-Token 确定性探针、手动多图提报与 L1/L2 热生效服务。

设计原则：
1. 0-Token 实时探针：回合结束（turn_end）、后端日志扫描、前端报错上报全部走确定性规则，
   健康回合消耗 0 Token，绝不拖慢主对话链路；
2. 按 fingerprint 跨会话去重，同时维护 evolution_item_sessions 关联表：
   悬浮卡按 session_id 严格隔离展示，自进化中心合并修复一次即可让所有受影响会话同步变绿；
3. L1（行为规则）/ L2（参数阈值）走 0 重启热生效（写 evolution_rules 表）；
   L3（源码修复）才进入 evolve/next 隔离分支。
"""

from __future__ import annotations

import base64
import hashlib
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

import config
import db

SCREENSHOT_DIR = config.DATA_DIR / "evolution" / "screenshots"
BACKEND_LOG_PATH = Path(os.environ.get("AGENT_WEB_LOG", "/tmp/agent_web.log"))

_MAX_SHOTS_PER_REPORT = 4
_MAX_SHOT_BYTES = 8 * 1024 * 1024
_ALLOWED_IMG_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/svg+xml": "svg",
}


def _short_hash(text: str) -> str:
    return hashlib.sha1((text or "").encode("utf-8", errors="ignore")).hexdigest()[:10]


def ensure_screenshot_dir() -> Path:
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    return SCREENSHOT_DIR


def save_data_url_screenshot(data_url: str, label: str = "现场截图", shot_type: str = "before") -> dict[str, Any] | None:
    """将前端上传/粘贴的 data:image/... 保存到 data/evolution/screenshots/，返回元数据。"""
    raw = (data_url or "").strip()
    m = re.match(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", raw, flags=re.S)
    if not m:
        return None
    mime = m.group(1).lower()
    ext = _ALLOWED_IMG_EXT.get(mime)
    if not ext:
        return None
    try:
        blob = base64.b64decode(m.group(2), validate=False)
    except Exception:
        return None
    if not blob or len(blob) > _MAX_SHOT_BYTES:
        return None
    root = ensure_screenshot_dir()
    fname = f"shot_{int(time.time())}_{uuid.uuid4().hex[:8]}.{ext}"
    target = root / fname
    target.write_bytes(blob)
    return {
        "label": (label or "现场截图")[:80],
        "filename": fname,
        "url": f"/api/evolution/screenshots/{fname}",
        "type": "after" if shot_type == "after" else "before",
        "bytes": len(blob),
    }


def resolve_screenshot_file(filename: str) -> Path | None:
    """严格白名单校验截图文件名，防止路径穿越。"""
    name = (filename or "").strip()
    if not name or "/" in name or "\\" in name or ".." in name:
        return None
    if not re.match(r"^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp|gif|svg)$", name):
        return None
    target = (ensure_screenshot_dir() / name).resolve()
    if target.parent != ensure_screenshot_dir().resolve() or not target.is_file():
        return None
    return target


def tail_backend_log(max_lines: int = 40, max_chars: int = 2500) -> str:
    if not BACKEND_LOG_PATH.is_file():
        return ""
    try:
        size = BACKEND_LOG_PATH.stat().st_size
        with BACKEND_LOG_PATH.open("rb") as f:
            if size > 65536:
                f.seek(size - 65536)
            chunk = f.read().decode("utf-8", errors="replace").replace("\x00", "")
        lines = [ln for ln in chunk.splitlines() if ln.strip()][-max_lines:]
        out = "\n".join(lines)
        return out[-max_chars:] if len(out) > max_chars else out
    except Exception:
        return ""


def probe_turn_end(
    *,
    sid: str,
    outcome: str,
    error: str | None = None,
    duration_s: float = 0.0,
    history: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """0-Token 回合末确定性探针：检测崩溃、超长耗时、超长工具输出与高频摩擦。"""
    created: list[dict[str, Any]] = []
    if not sid:
        return created

    # 1. 回合执行报错 / 异常中断 -> Bug (L3)
    if outcome == "error" or (error and str(error).strip()):
        err_txt = str(error or "回合执行异常中断").strip()
        first_line = err_txt.splitlines()[0][:120]
        fp = f"fp_turn_err_{_short_hash(first_line)}"
        created.append(db.upsert_evolution_item(
            fingerprint=fp,
            category="bug",
            level="L3",
            status="pending",
            title=f"回合异常：{first_line[:60]}",
            metric=f"中断会话 {sid[:8]} · 0-Token 探针捕获",
            summary="回合结束时检测到未捕获异常或执行失败，建议在隔离分支定位根因并补充回归测试。",
            evidence=f"[turn_end] session={sid} outcome={outcome}\nerror={err_txt}\n\n[backend_log_tail]\n{tail_backend_log(25)}",
            diff_text="+ 等待派发至 evolve/next 分析根因并生成修复补丁",
            source="probe",
            session_id=sid,
        ))

    # 2. 单回合超长耗时 (>= 120s) -> Latency (L3)，附带本回合工具调用统计明细供精准定位
    if duration_s >= 120.0:
        tool_counts: dict[str, int] = {}
        recent_calls: list[str] = []
        for msg in (history or [])[-40:]:
            if msg.get("role") == "assistant":
                for tc in (msg.get("tool_calls") or []):
                    fn = (tc.get("function") or {}) if isinstance(tc, dict) else {}
                    tname = str(fn.get("name") or "")
                    if tname:
                        tool_counts[tname] = tool_counts.get(tname, 0) + 1
                        arg_preview = str(fn.get("arguments") or "")[:100].replace("\n", " ")
                        recent_calls.append(f"{tname}({arg_preview})")
        top_tools = ", ".join(f"{k}×{v}" for k, v in sorted(tool_counts.items(), key=lambda kv: -kv[1])[:6]) or "无工具调用（纯模型生成）"
        fp = f"fp_slow_turn_{sid[:8]}"
        created.append(db.upsert_evolution_item(
            fingerprint=fp,
            category="latency",
            level="L3",
            status="pending",
            title=f"单回合耗时过长（{duration_s:.1f}s · {top_tools[:36]}）",
            metric=f"耗时 {duration_s:.1f}s · 共 {sum(tool_counts.values())} 次工具调用",
            summary=f"本回合耗时偏高，主要工具分布：{top_tools}。建议检查是否存在串行重复调用、慢命令或可缓存查询。",
            evidence=(
                f"[latency_probe] session={sid} duration_s={duration_s:.2f}\n"
                f"[tool_counts] {top_tools}\n"
                f"[recent_tool_calls]\n  " + "\n  ".join(recent_calls[-12:])
            ),
            diff_text="+ 根据上方工具调用明细定位耗时瓶颈并优化缓存或并发",
            source="probe",
            session_id=sid,
        ))

    # 3. 工具输出过长 (> 18,000 字符) -> Token 浪费 (L2 可热生效)
    max_tool_chars = 0
    max_tool_name = ""
    for msg in (history or [])[-24:]:
        if msg.get("role") == "tool":
            content = msg.get("content")
            length = len(content) if isinstance(content, str) else len(str(content or ""))
            if length > max_tool_chars:
                max_tool_chars = length
                max_tool_name = str(msg.get("name") or "tool")
    if max_tool_chars >= 18000:
        fp = f"fp_tool_output_bloat_{max_tool_name}"
        est_tok = max_tool_chars // 3
        created.append(db.upsert_evolution_item(
            fingerprint=fp,
            category="token",
            level="L2",
            status="hot_ready",
            title=f"{max_tool_name} 单次输出过长（{max_tool_chars:,} 字）撑爆上下文",
            metric=f"约多耗 {est_tok:,} Tokens · L2 可热生效",
            summary="工具返回大段未截断内容直接进入上下文。可热更新 L2 参数收紧内联输出上限，超出部分自动摘要或落盘。",
            evidence=f"[token_probe] session={sid} tool={max_tool_name} output_chars={max_tool_chars}",
            diff_text="- tool_output_inline_limit = 24000\n+ tool_output_inline_limit = 6000",
            source="probe",
            session_id=sid,
        ))

    return created


def scan_backend_log(session_id: str | None = None) -> list[dict[str, Any]]:
    """0-Token 扫描后端日志中的 Python Traceback 并按根因指纹去重入库。"""
    if not BACKEND_LOG_PATH.is_file():
        return []
    try:
        size = BACKEND_LOG_PATH.stat().st_size
        with BACKEND_LOG_PATH.open("rb") as f:
            if size > 131072:
                f.seek(size - 131072)
            text = f.read().decode("utf-8", errors="replace")
    except Exception:
        return []

    blocks = re.findall(
        r"(Traceback \(most recent call last\):(?:\n(?:  .+|\s*))+?\n[A-Za-z_][A-Za-z0-9_.]*(?:: .*)?)",
        text,
    )
    results: list[dict[str, Any]] = []
    seen_fp: set[str] = set()
    for blk in blocks[-12:]:
        lines = [ln for ln in blk.splitlines() if ln.strip()]
        if len(lines) < 2:
            continue
        exc_line = lines[-1].strip()
        file_lines = [ln.strip() for ln in lines if ln.strip().startswith('File "')]
        loc = file_lines[-1] if file_lines else ""
        fp = f"fp_log_{_short_hash(loc + '|' + exc_line.split(':')[0])}"
        if fp in seen_fp:
            continue
        seen_fp.add(fp)
        results.append(db.upsert_evolution_item(
            fingerprint=fp,
            category="bug",
            level="L3",
            status="pending",
            title=f"后端异常：{exc_line[:68]}",
            metric="来自 /tmp/agent_web.log 自动扫描",
            summary=f"日志堆栈定位：{loc[:140] or '见原始证据'}",
            evidence=blk[-3000:],
            diff_text="+ 等待派发至 evolve/next 修复并补单测",
            source="log_scan",
            session_id=session_id,
        ))
    return results


def ingest_frontend_error(
    *,
    session_id: str | None,
    message: str,
    stack: str = "",
    source: str = "",
    breadcrumbs: list[str] | None = None,
    env: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """接收前端 window.onerror / unhandledrejection 报错并按指纹去重入库。"""
    msg = (message or "前端未捕获异常").strip()[:200]
    fp = f"fp_fe_{_short_hash(msg + '|' + (source or ''))}"
    ev_parts = [f"[frontend_error] {msg}"]
    if source:
        ev_parts.append(f"[source] {source}")
    if stack:
        ev_parts.append(f"[stack]\n{stack[:2000]}")
    if env:
        ev_parts.append(f"[env] {env}")
    if breadcrumbs:
        ev_parts.append("[breadcrumbs]\n  " + "\n  ".join(str(b)[:140] for b in breadcrumbs[-12:]))
    return db.upsert_evolution_item(
        fingerprint=fp,
        category="bug",
        level="L3",
        status="pending",
        title=f"前端报错：{msg[:64]}",
        metric="前端自动捕获 · 含堆栈与操作轨迹",
        summary="浏览器运行期捕获到前端异常，已附带堆栈、视口环境与最近操作面包屑。",
        evidence="\n".join(ev_parts),
        diff_text="+ 等待派发至 evolve/next 定位前端源码并修复",
        source="probe",
        session_id=session_id,
    )


def create_manual_report(
    *,
    session_id: str | None,
    title: str,
    category: str = "friction",
    screenshots: list[dict[str, Any]] | None = None,
    element_capture: dict[str, Any] | None = None,
    frontend_logs: list[str] | None = None,
    breadcrumbs: list[str] | None = None,
    env: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """用户从悬浮卡手动提报问题：保存最多 4 张截图 + DOM 定位 + 前端日志 + 最近 3 轮对话上下文。"""
    cat = category if category in ("bug", "latency", "token", "friction") else "friction"
    clean_title = (title or "").strip()[:160] or "前端界面视觉或交互问题（见附图）"

    saved_shots: list[dict[str, Any]] = []
    for idx, item in enumerate((screenshots or [])[:_MAX_SHOTS_PER_REPORT]):
        if isinstance(item, dict):
            data_url = item.get("data_url") or item.get("url") or ""
            lbl = item.get("label") or f"提报截图 #{idx + 1}"
            saved = save_data_url_screenshot(str(data_url), label=str(lbl), shot_type="before")
            if saved:
                saved_shots.append(saved)

    ev_parts = [f"[manual_report] session={session_id or 'global'} category={cat}", f"note={clean_title}"]
    if env:
        ev_parts.append(f"[env] {env}")
    if frontend_logs:
        ev_parts.append("[frontend_logs]\n  " + "\n  ".join(str(x)[:200] for x in frontend_logs[-15:]))
    if breadcrumbs:
        ev_parts.append("[breadcrumbs]\n  " + "\n  ".join(str(x)[:160] for x in breadcrumbs[-15:]))

    if session_id:
        try:
            msgs = db.get_messages(session_id) or []
            recent = [
                f"{m.get('role')}: {str(m.get('content') or '')[:180]}"
                for m in msgs[-6:]
                if m.get("role") in ("user", "assistant")
            ]
            if recent:
                ev_parts.append("[recent_turns]\n  " + "\n  ".join(recent))
        except Exception:
            pass

    log_tail = tail_backend_log(20)
    if log_tail:
        ev_parts.append(f"[backend_log_tail]\n{log_tail}")

    el_cap = None
    if isinstance(element_capture, dict) and element_capture.get("selector"):
        el_cap = {
            "selector": str(element_capture.get("selector") or "")[:300],
            "rect": str(element_capture.get("rect") or "")[:120],
            "styles": str(element_capture.get("styles") or "")[:400],
            "html": str(element_capture.get("html") or "")[:1024],
        }

    metric_bits = ["手动提报"]
    if saved_shots:
        metric_bits.append(f"{len(saved_shots)} 张图")
    if el_cap:
        metric_bits.append("已选元素")

    fp = f"fp_manual_{int(time.time())}_{uuid.uuid4().hex[:6]}"
    return db.upsert_evolution_item(
        fingerprint=fp,
        category=cat,
        level="L3",
        status="pending",
        title=clean_title,
        metric=" · ".join(metric_bits),
        summary=f"用户在会话 {(session_id or '全局')[:8]} 中手动提报，已自动打包前端日志、操作轨迹与最近对话上下文。",
        evidence="\n".join(ev_parts),
        element_capture=el_cap,
        shots=saved_shots,
        diff_text="+ 等待派发至 evolve/next 生成补丁",
        source="manual",
        session_id=session_id,
    )


def promote_intent_to_l1(session_id: str, rule_text: str, steer_count: int = 2) -> dict[str, Any]:
    """将意图守卫高频纠偏一键沉淀为 L1 可热生效规则。"""
    clean = (rule_text or "").strip()[:120] or "遵循用户明确约束，只读分析任务不修改项目源码"
    fp = f"fp_intent_l1_{_short_hash(clean)}"
    return db.upsert_evolution_item(
        fingerprint=fp,
        category="friction",
        level="L1",
        status="hot_ready",
        title=f"长期约束：{clean}",
        metric=f"来自意图守卫纠偏 {steer_count} 次 · L1 可热生效",
        summary="该会话多次触发同类型偏航纠偏。沉淀为 L1 规则后将直接注入后续系统提示词，0 重启即时生效。",
        evidence=f"[intent_guard_promote] session={session_id} steer_count={steer_count}\nrule={clean}",
        diff_text=f"+ [L1 规则] {clean}",
        source="intent_guard",
        session_id=session_id,
    )


def apply_hot_rule(item_id: str) -> dict[str, Any]:
    """L1/L2 热生效：直接写入 evolution_rules 并更新条目状态，无需重启服务。"""
    item = db.get_evolution_item(item_id)
    if not item:
        raise ValueError("进化条目不存在")
    if item["level"] not in ("L1", "L2"):
        raise ValueError("仅 L1 规则与 L2 参数支持 0 重启热生效，L3 源码请走 evolve/next 合并")
    if item["level"] == "L2":
        rule_key = f"l2:{item['fingerprint']}"
        rule_val = "6000" if "tool_output" in item["fingerprint"] else item["diff_text"] or item["title"]
    else:
        rule_key = f"l1:{item['fingerprint']}"
        rule_val = item["title"].replace("长期约束：", "").strip()
    rule = db.upsert_evolution_rule(
        item_id=item["id"],
        level=item["level"],
        rule_key=rule_key,
        rule_value=rule_val,
    )
    updated = db.update_evolution_item(item["id"], status="applied")
    return {"item": updated, "rule": rule}


def get_active_l1_rules_prompt() -> str:
    """读取所有已热生效的 L1 行为规则，供回合系统提示词注入（0 重启生效）。"""
    try:
        rules = db.list_evolution_rules(level="L1", enabled_only=True)
    except Exception:
        return ""
    if not rules:
        return ""
    lines = ["【已生效的自进化长期规则（请严格遵守）】"]
    for r in rules[:12]:
        lines.append(f"- {r['rule_value']}")
    return "\n".join(lines)
