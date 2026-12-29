"""会话意图识别与偏航监测旁路服务 3.0（Intent & Drift Guard）。

设计原则：
1. 三阶段全生命周期：
   - 开始（init）：on_turn_start 1~2s 内由大模型识别核心目标、任务类型、硬约束与预期阶段；
   - 过程（running）：0ms 硬规则安全阀 + 15s 周期定时巡检（无变化自动跳过，零空转）+
     高优事件抢跑（连续报错/用户插话/手动触发），结合 tool_call + tool_result 日志与
     滚动进展摘要输出「此刻在做(含耗时) + 核心重点 + 硬约束实时校验态」；
   - 结束（done）：on_turn_end 停止定时器并触发收官大模型复盘，产出结果验收卡。
2. 零阻塞旁路：所有 LLM 调用均跑在后台 daemon 线程，复用当前会话模型（agent.llm.chat），
   绝不阻塞或拖慢主 Agent 回合。
3. 复用既有 SSE 事件总线（type="intent_status"）与 db.set_setting 持久化快照。
"""

from __future__ import annotations

import json
import re
import threading
import time
from typing import Any, Callable

import db

MUTATING_TOOLS = frozenset({
    "write_file", "edit_file", "apply_patch", "delete_file", "create_file",
})

_READONLY_PATTERNS = (
    "不要修改", "不要改", "别改", "不改代码", "不要动文件", "不要动代码",
    "只读", "只分析", "只查询", "列出来", "列出", "梳理", "总结", "分析下", "分析一下",
)

DEFAULT_POLL_INTERVAL_S = 15.0
_ALLOWED_POLL_INTERVALS = (10.0, 15.0, 30.0, 60.0)
_EVENT_TRIGGER_COOLDOWN_S = 6.0
_VALID_CONSTRAINT_STATES = frozenset({"pending", "doing", "done", "violated"})

INTENT_INIT_PROMPT = """你在为一个 AI 编程助手做「开局意图识别与任务定调」。
请根据【用户最近提问】与【用户已固定的约束（如有）】，提炼清晰的任务目标与约束，严格只输出一个 JSON 对象（不要 Markdown 代码块、不要多余解释）：
{{
  "goal": "用 1 句简明中文概括用户当前最核心的目标（12~48 字）",
  "task_type": "2~6 字任务类型，如：排查分析 / 修 Bug / 功能开发 / 代码重构 / 部署发布 / 方案设计",
  "phase": "2~8 字当前阶段，如：任务定调 / 代码排查 / 数据库核查",
  "planned_phases": ["预期阶段1（8~28字）", "预期阶段2（8~28字）", "预期阶段3（8~28字）"],
  "constraints": ["关键硬约束1（4~16字）", "关键硬约束2（4~16字）"],
  "current_action": "用 1 句人话概括智能体即将开始的动作（10~36 字）",
  "key_focus": "用 1 句人话指出本任务最需要盯紧的重点或易错点（12~50 字）",
  "status": "aligned",
  "drift_reason": "",
  "suggested_steer": ""
}}

【用户已固定的目标（若非空则必须尊重）】
{pinned_goal}

【用户已固定的硬约束（若非空则优先保留）】
{pinned_constraints}

【用户最近提问】
{prompts}
"""

INTENT_MONITOR_PROMPT = """你在为一个 AI 编程助手做「会话过程意图与日志实时监督」。
请像一位干练的项目经理，结合【核心目标与硬约束】、【此前滚动进展】和【最新执行轨迹与日志结果】，判断当前执行是否对齐，并严格只输出一个 JSON 对象（不要 Markdown 代码块、不要多余解释）：
{{
  "goal": "核心目标（若用户已固定目标请保持一致，12~48 字）",
  "task_type": "2~6 字任务类型",
  "phase": "2~10 字当前所处阶段（如：查生产日志 / 比对差异 / 修改代码 / 跑单测）",
  "constraints": ["硬约束1", "硬约束2"],
  "constraint_states": {{"硬约束1": "pending 或 doing 或 done 或 violated"}},
  "current_action": "用 1 句人话说明智能体此刻正在做什么；若有正在运行的工具请自然带上已跑秒数（12~56 字）",
  "key_focus": "结合最近工具返回日志与历史发现，指出当前最该盯紧的 1 个重点/风险/异常（14~64 字）",
  "progress_summary": "压缩后的累计进展摘要，供下次巡检继承，避免长会话失忆（20~90 字）",
  "status": "aligned 或 drift",
  "drift_reason": "仅当 status=drift 时填写：明确指出哪里偏离了意图或约束（15~55 字）；aligned 时为空字符串",
  "suggested_steer": "仅当 status=drift 时填写：给用户的 1 句纠偏指令（可直接发给智能体）；aligned 时为空字符串"
}}

判定偏航（drift）的标准：
1. 用户要求只读/分析/列清单，但智能体开始改代码、建无用脚本或跑耗时全量测试；
2. 违反了用户明确的硬约束；
3. 日志显示连续报错却反复用同样方式重试、陷入死循环或在无关模块兜圈子。
其余正常多步调研、按要求开发或遇到报错后合理切换思路均为 aligned。

【当前核心目标】
{pinned_goal}

【生效中的硬约束】
{pinned_constraints}

【用户最近提问】
{prompts}

【此前滚动进展摘要】
{prev_summary}

【当前正在执行的工具（若有）】
{active_tool}

【最近工具执行与日志轨迹（累计 {total_steps} 步）】
{steps}
"""

INTENT_FINAL_PROMPT = """你在为一个 AI 编程助手做「会话收官 · 一针见血结论提炼」。
主对话里往往有一大长串排查过程和代码片段，用户希望在这里 3 秒内直接看到最核心的答案。
请对照【核心目标】、【生效中的硬约束】、【执行过程摘要】和【智能体最终回复】，严格只输出一个 JSON 对象（不要 Markdown 代码块、不要多余解释）：
{{
  "verdict": "achieved（已达成）或 partial（部分达成）或 interrupted（异常/中断）",
  "headline": "一句话定性结论，直接给出最终答案（例如：是否变化、根因是什么、改了什么，16~75 字）",
  "key_facts": [
    {{"label": "2~6字标签如：最新地址/根因/变更文件", "value": "最硬核的具体值、结论或数据（6~60字）"}}
  ],
  "summary": "1 句补充总结（可选，若 headline 已完整可与 headline 一致，16~80 字）",
  "constraint_states": {{"硬约束原文1": "done 或 pending 或 violated"}},
  "highlights": ["其他关键结论（最多2条，每条10~44字）"],
  "pending_items": ["未完全覆盖的遗留项或下一步建议（最多2条；若无则为空数组）"]
}}

要求：
1. key_facts 最多 3 条，必须从最终回复和日志里提取真实具体的事实（IP/配置/文件名/数字/原因），拒绝空话套话；
2. constraint_states 的 key 请尽量与【生效中的硬约束】逐字一致，已按要求完成的标为 done。

【回合结束状态】
{outcome}

【当前核心目标】
{pinned_goal}

【生效中的硬约束】
{pinned_constraints}

【累计执行进展摘要（共 {total_steps} 步）】
{prev_summary}

【最近关键日志】
{steps}

【智能体最终回复】
{final_answer}
"""


def has_readonly_intent(prompts: list[str]) -> bool:
    """判断用户最近提示词是否带有明显的只读/分析/列清单诉求。"""
    joined = " ".join(p or "" for p in prompts[-3:])
    if any(w in joined for w in ("修改", "修复", "实现", "重构", "新增", "加上", "帮我改", "写一个")):
        # 若显式要求"不要修改/不改"，仍视为只读
        if any(w in joined for w in ("不要修改", "不要改", "别改", "不改代码", "不要动文件")):
            return True
        return False
    return any(w in joined for w in _READONLY_PATTERNS)


def extract_quick_constraints(prompts: list[str]) -> list[str]:
    joined = " ".join(p or "" for p in prompts[-3:])
    tags: list[str] = []
    if has_readonly_intent(prompts):
        tags.append("只读分析")
    if any(w in joined for w in ("表格", "清单", "列出来", "列出")):
        tags.append("结构化输出")
    if any(w in joined for w in ("不要修改", "不要改", "别改", "不改代码")):
        tags.append("不改文件")
    if any(w in joined for w in ("测试", "实测", "验证")):
        tags.append("需要验证")
    return tags[:3]


def _normalize_tool_sig(name: str, args_str: str) -> str:
    raw = (args_str or "").strip()
    try:
        obj = json.loads(raw) if raw else {}
        if isinstance(obj, dict):
            key = obj.get("command") or obj.get("path") or obj.get("file_path") or obj.get("query") or raw[:80]
            return f"{name}:{str(key).strip()[:100]}"
    except Exception:
        pass
    return f"{name}:{raw[:100]}"


def summarize_tool_action(name: str, args_str: str) -> str:
    n = (name or "tool").strip()
    detail = ""
    try:
        obj = json.loads(args_str or "{}")
        if isinstance(obj, dict):
            detail = str(obj.get("command") or obj.get("path") or obj.get("file_path") or obj.get("pattern") or obj.get("query") or "")
    except Exception:
        detail = ""
    short = detail.strip().replace("\n", " ")[:48]
    if n in ("read_file", "list_dir", "grep", "glob"):
        return f"正在查阅 {short}" if short else "正在查阅工作区代码与文件"
    if n in ("run_bash", "bash", "run_command"):
        return f"正在执行命令：{short}" if short else "正在执行终端命令"
    if n in MUTATING_TOOLS:
        return f"正在修改文件：{short}" if short else "正在修改工作区文件"
    if n.startswith("database_"):
        return f"正在查询数据库：{short}" if short else "正在查询数据库结构与数据"
    return f"正在调用工具 {n}"


def summarize_tool_output(output: Any, *, is_error: bool = False, max_len: int = 240) -> str:
    """将工具返回压缩为适合喂给旁路大模型的短日志摘要（优先保留报错信息）。"""
    if output is None:
        return ""
    if isinstance(output, (dict, list)):
        try:
            text = json.dumps(output, ensure_ascii=False)
        except Exception:
            text = str(output)
    else:
        text = str(output)
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return ""
    if len(text) <= max_len:
        return text
    if is_error:
        # 报错日志末尾通常含核心堆栈/错误原因，首尾各取一段
        head = text[: max_len // 2]
        tail = text[-(max_len // 2):]
        return f"{head} … {tail}"
    return text[:max_len] + "…"


def check_drift_rules(
    prompts: list[str],
    tool_events: list[dict[str, Any]],
    pinned_constraints: list[str] | None = None,
) -> dict[str, Any] | None:
    """0ms 确定性规则快检。命中偏航返回 {drift_reason, suggested_steer}，否则返回 None。"""
    if not tool_events:
        return None
    pinned = [str(c or "").strip() for c in (pinned_constraints or []) if str(c or "").strip()]
    readonly = has_readonly_intent(prompts) or any(
        w in c for c in pinned for w in ("只读", "不改", "不要改", "只查", "只分析")
    )
    last = tool_events[-1]
    last_name = str(last.get("name") or "").lower()

    # 规则 1：只读诉求下调用写文件工具
    if readonly and last_name in MUTATING_TOOLS:
        return {
            "drift_reason": f"你的诉求偏向只读查询/分析，但智能体正在调用写操作工具（{last_name}）。",
            "suggested_steer": "请不要修改或新建任何文件，保持只读分析并直接给出结论。",
        }

    # 规则 2：连续 3 次以高度相似参数调用同一工具（空转循环）
    if len(tool_events) >= 3:
        sigs = [
            _normalize_tool_sig(str(e.get("name") or ""), str(e.get("arguments") or ""))
            for e in tool_events[-3:]
        ]
        if sigs[0] == sigs[1] == sigs[2]:
            return {
                "drift_reason": f"智能体已连续 3 次重复执行相同操作（{last_name}），疑似陷入低效循环。",
                "suggested_steer": "不要再重复执行相同操作，请基于已有信息直接总结结果或换一种排查路径。",
            }

    # 规则 3：最近 8 步内反复在极少数目标间打转（如 A→B→A→B 兜圈子），而非正常多步调研
    if len(tool_events) >= 8:
        recent_sigs = [
            _normalize_tool_sig(str(e.get("name") or ""), str(e.get("arguments") or ""))
            for e in tool_events[-8:]
        ]
        if len(set(recent_sigs)) <= 3:
            return {
                "drift_reason": "智能体最近 8 步反复在相同目标间来回查询，疑似原地打转。",
                "suggested_steer": "不要再重复查询同一批位置，请基于已有信息直接汇总结论或换一条排查路径。",
            }

    return None


def _extract_json_obj(raw: str) -> dict[str, Any] | None:
    text = (raw or "").strip()
    if not text:
        return None
    text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.I)
    text = re.sub(r"\s*```$", "", text)
    m = re.search(r"\{[\s\S]*\}", text)
    if not m:
        return None
    try:
        data = json.loads(m.group(0))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _clean_constraint_states(raw_map: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    if not isinstance(raw_map, dict):
        return out
    for k, v in raw_map.items():
        key = str(k or "").strip()[:24]
        val = str(v or "").strip().lower()
        if key and val in _VALID_CONSTRAINT_STATES:
            out[key] = val
    return out


def parse_intent_json(raw: str) -> dict[str, Any] | None:
    """宽容解析 LLM 返回的意图与监控 JSON（兼容旧字段并扩展 3.0 字段）。"""
    data = _extract_json_obj(raw)
    if not data:
        return None
    status = "drift" if str(data.get("status") or "").lower() == "drift" else "aligned"
    constraints = data.get("constraints")
    if not isinstance(constraints, list):
        constraints = []
    constraints = [str(c).strip()[:24] for c in constraints if str(c).strip()][:5]
    planned_raw = data.get("planned_phases")
    planned_phases = (
        [str(p).strip()[:40] for p in planned_raw if str(p).strip()][:4]
        if isinstance(planned_raw, list)
        else []
    )
    return {
        "goal": str(data.get("goal") or "").strip()[:100],
        "task_type": str(data.get("task_type") or "").strip()[:16],
        "phase": str(data.get("phase") or "").strip()[:24],
        "planned_phases": planned_phases,
        "constraints": constraints,
        "constraint_states": _clean_constraint_states(data.get("constraint_states")),
        "current_action": str(data.get("current_action") or "").strip()[:120],
        "key_focus": str(data.get("key_focus") or "").strip()[:140],
        "progress_summary": str(data.get("progress_summary") or "").strip()[:180],
        "status": status,
        "drift_reason": str(data.get("drift_reason") or "").strip()[:140] if status == "drift" else "",
        "suggested_steer": str(data.get("suggested_steer") or "").strip()[:160] if status == "drift" else "",
    }


def _merge_constraint_states(
    constraints: list[str],
    existing: dict[str, str] | None,
    incoming: dict[str, str] | None,
    *,
    verdict: str | None = None,
) -> dict[str, str]:
    """合并硬约束状态：支持精确匹配与去空白模糊匹配，收官达成时避免漏标 0/N。"""
    out = dict(existing or {})
    inc = incoming or {}
    norm_inc = {re.sub(r"\s+", "", k): v for k, v in inc.items()}
    for c in constraints:
        if c in inc:
            out[c] = inc[c]
            continue
        nc = re.sub(r"\s+", "", c)
        if nc in norm_inc:
            out[c] = norm_inc[nc]
            continue
        matched = None
        for k, v in norm_inc.items():
            if k and nc and (k in nc or nc in k):
                matched = v
                break
        if matched:
            out[c] = matched
        elif verdict == "achieved" and out.get(c) != "violated":
            out[c] = "done"
        elif c not in out:
            out[c] = "pending"
    return out


def parse_final_review_json(raw: str) -> dict[str, Any] | None:
    """解析回合结束「一针见血 · 会话结论」JSON。"""
    data = _extract_json_obj(raw)
    if not data:
        return None
    verdict = str(data.get("verdict") or "achieved").strip().lower()
    if verdict not in ("achieved", "partial", "interrupted"):
        verdict = "achieved"
    headline = str(data.get("headline") or "").strip()[:140]
    summary = str(data.get("summary") or headline).strip()[:180]
    if not headline:
        headline = summary[:140]
    raw_facts = data.get("key_facts")
    key_facts: list[dict[str, str]] = []
    if isinstance(raw_facts, list):
        for item in raw_facts:
            if not isinstance(item, dict):
                continue
            lbl = str(item.get("label") or "").strip()[:16]
            val = str(item.get("value") or "").strip()[:90]
            if lbl and val:
                key_facts.append({"label": lbl, "value": val})
            if len(key_facts) >= 3:
                break
    highlights = data.get("highlights")
    pending = data.get("pending_items")
    return {
        "verdict": verdict,
        "headline": headline,
        "key_facts": key_facts,
        "summary": summary,
        "constraint_states": _clean_constraint_states(data.get("constraint_states")),
        "highlights": [str(x).strip()[:80] for x in highlights if str(x).strip()][:3] if isinstance(highlights, list) else [],
        "pending_items": [str(x).strip()[:80] for x in pending if str(x).strip()][:2] if isinstance(pending, list) else [],
    }


def get_saved_intent_status(sid: str) -> dict[str, Any] | None:
    if not sid:
        return None
    try:
        raw = db.get_setting(f"intent_guard:{sid}")
        if not raw:
            return None
        return json.loads(raw) if isinstance(raw, str) else raw
    except Exception:
        return None


def save_intent_status(sid: str, state: dict[str, Any]) -> None:
    if not sid:
        return
    try:
        db.set_setting(f"intent_guard:{sid}", json.dumps(state, ensure_ascii=False))
    except Exception:
        pass


def _clamp_poll_interval(val: Any) -> float:
    try:
        f = float(val)
    except Exception:
        return DEFAULT_POLL_INTERVAL_S
    if f <= 0:
        return DEFAULT_POLL_INTERVAL_S
    return min(_ALLOWED_POLL_INTERVALS, key=lambda x: abs(x - f))


_ACTIVE_TRACKERS_LOCK = threading.Lock()
_ACTIVE_TRACKERS: dict[str, "IntentGuardTracker"] = {}


def notify_steer(sid: str, text: str) -> None:
    """将用户运行中插话纠偏同步给当前活跃的意图守卫实例。"""
    if not sid or not (text or "").strip():
        return
    with _ACTIVE_TRACKERS_LOCK:
        tracker = _ACTIVE_TRACKERS.get(sid)
    if tracker is not None:
        tracker.on_steer(text)


def regenerate_session_summary(
    sid: str,
    *,
    publish_fn: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """对已结束或历史会话主动重新提炼「一针见血 · 会话结论」。"""
    st = get_saved_intent_status(sid)
    if not st:
        return {"ok": False, "triggered": False, "intent_status": None}

    def _worker() -> None:
        t0 = time.time()
        try:
            from services.model_resolve import _resolve_client
            prov, client, model, _, _ = _resolve_client(sid)
            chat_fn = getattr(client, "chat", None)
            if not chat_fn:
                return
            msgs = db.load_messages(sid) or []
            final_answer = ""
            recent_users: list[str] = []
            for m in reversed(msgs):
                if not isinstance(m, dict):
                    continue
                role = m.get("role")
                c = m.get("content")
                txt = c if isinstance(c, str) else ""
                if role == "assistant" and not final_answer and txt.strip():
                    final_answer = txt.strip()
                elif role == "user" and len(recent_users) < 3 and txt.strip():
                    recent_users.append(txt.strip()[:260])
            if not final_answer:
                return
            constraints = list(st.get("constraints") or [])
            prompt = INTENT_FINAL_PROMPT.format(
                outcome="已完成（用户手动提炼会话结论）",
                pinned_goal=str(st.get("goal") or (recent_users[0] if recent_users else "（未识别）")),
                pinned_constraints="、".join(constraints) if constraints else "（无）",
                total_steps=int(st.get("steps") or 0),
                prev_summary=str(st.get("progress_summary") or "（无过程摘要）"),
                steps="（请直接基于最终回复提炼硬核结论）",
                final_answer=final_answer[:2400],
            )
            msg = chat_fn([{"role": "user", "content": prompt}], temperature=0)
            db.record_client_usage(sid, "intent_guard", msg, str(prov.get("id") or ""), str(model or ""))
            raw = msg.get("content") if isinstance(msg, dict) else str(msg or "")
            parsed = parse_final_review_json(raw)
            if not parsed:
                return
            latest = get_saved_intent_status(sid) or dict(st)
            latest["analysis_count"] = int(latest.get("analysis_count") or 0) + 1
            latest["last_trigger"] = "提炼"
            latest["last_analysis_at"] = time.time()
            latest["last_analysis_duration_s"] = round(max(0.1, time.time() - t0), 1)
            latest["result_summary"] = {
                "verdict": parsed["verdict"],
                "headline": parsed["headline"],
                "key_facts": parsed["key_facts"],
                "summary": parsed["summary"],
                "highlights": parsed["highlights"],
                "pending_items": parsed["pending_items"],
            }
            latest["constraint_states"] = _merge_constraint_states(
                list(latest.get("constraints") or []),
                latest.get("constraint_states"),
                parsed["constraint_states"],
                verdict=parsed["verdict"],
            )
            latest["current_action"] = parsed["headline"] or parsed["summary"] or "已完成结论提炼"
            tl = list(latest.get("timeline") or [])
            tl.insert(0, {
                "at": time.time(),
                "kind": "提炼",
                "status": "ok" if parsed["verdict"] == "achieved" else "warn",
                "text": (parsed["headline"] or parsed["summary"])[:120],
            })
            latest["timeline"] = tl[:20]
            latest["updated_at"] = time.time()
            save_intent_status(sid, latest)
            if publish_fn:
                try:
                    publish_fn({"type": "intent_status", "session_id": sid, **latest})
                except Exception:
                    pass
        except Exception:
            pass

    threading.Thread(target=_worker, name=f"intent-sum-{sid[:8]}", daemon=True).start()
    return {"ok": True, "triggered": True, "intent_status": st}


def trigger_manual_analysis(
    sid: str,
    *,
    publish_fn: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """前端点击「立即分析 / 重新提炼」时触发：运行中跑实时监督，已结束则重新提炼会话结论。"""
    with _ACTIVE_TRACKERS_LOCK:
        tracker = _ACTIVE_TRACKERS.get(sid)
    if tracker is not None:
        started = tracker.trigger_manual()
        return {"ok": True, "triggered": started, "intent_status": dict(tracker.state)}
    return regenerate_session_summary(sid, publish_fn=publish_fn)


def update_intent_state(
    sid: str,
    *,
    goal: str | None = None,
    constraints: list[str] | None = None,
    allow_once: bool = False,
    poll_interval_s: float | None = None,
) -> dict[str, Any]:
    """前端意图守卫主动修正目标、Pin/移除硬约束、放行本次偏航或调整巡检周期。"""
    with _ACTIVE_TRACKERS_LOCK:
        tracker = _ACTIVE_TRACKERS.get(sid)
    if tracker is not None:
        return tracker.apply_user_patch(
            goal=goal,
            constraints=constraints,
            allow_once=allow_once,
            poll_interval_s=poll_interval_s,
        )

    st = get_saved_intent_status(sid) or {
        "goal": "",
        "constraints": [],
        "constraint_states": {},
        "current_action": "准备就绪",
        "status": "aligned",
        "drift_reason": "",
        "suggested_steer": "",
        "running": False,
        "lifecycle": "done",
        "steps": 0,
        "steps_trail": [],
        "timeline": [],
        "steer_count": 0,
        "poll_interval_s": DEFAULT_POLL_INTERVAL_S,
    }
    if goal is not None and goal.strip():
        st["goal"] = goal.strip()[:120]
        st["user_edited_goal"] = True
    if constraints is not None:
        cleaned = [str(c).strip()[:24] for c in constraints if str(c).strip()][:8]
        st["constraints"] = cleaned
        st["user_pinned_constraints"] = True
        old_states = st.get("constraint_states") if isinstance(st.get("constraint_states"), dict) else {}
        st["constraint_states"] = {c: old_states.get(c, "pending") for c in cleaned}
    if poll_interval_s is not None:
        st["poll_interval_s"] = _clamp_poll_interval(poll_interval_s)
    if allow_once:
        st["status"] = "aligned"
        st["drift_reason"] = ""
        st["suggested_steer"] = ""
        trail = list(st.get("steps_trail") or [])
        trail.append({"ok": True, "text": "用户放行本次偏离，继续执行"})
        st["steps_trail"] = trail[-6:]
    st["updated_at"] = time.time()
    save_intent_status(sid, st)
    return st


class IntentGuardTracker:
    """绑定到单个回合的零阻塞旁路意图守卫 3.0。"""

    def __init__(
        self,
        sid: str,
        prompts: list[str],
        chat_fn: Callable[..., Any] | None,
        publish_fn: Callable[[dict[str, Any]], None],
        model_tag: tuple[str, str] = ("", ""),
        poll_interval_s: float | None = None,
    ) -> None:
        self.sid = sid
        self.prompts = [p for p in prompts if (p or "").strip()][-4:]
        self.chat_fn = chat_fn
        self.publish_fn = publish_fn
        self.model_tag = model_tag if isinstance(model_tag, tuple) and len(model_tag) == 2 else ("", "")
        self.tool_events: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._inflight = False
        self._dirty = False
        self._consecutive_errors = 0
        self._last_llm_at = 0.0
        self._last_llm_steps = 0
        self._stopped = False
        self._active_tool: dict[str, Any] | None = None

        prev = get_saved_intent_status(sid) or {}
        latest = self.prompts[-1] if self.prompts else ""
        prev_constraints = prev.get("constraints") if prev.get("user_pinned_constraints") else None
        init_constraints = (
            list(prev_constraints)
            if prev_constraints is not None
            else extract_quick_constraints(self.prompts)
        )
        resolved_interval = _clamp_poll_interval(
            poll_interval_s if poll_interval_s is not None else prev.get("poll_interval_s", DEFAULT_POLL_INTERVAL_S)
        )
        now = time.time()
        self.state: dict[str, Any] = {
            "goal": latest.strip().replace("\n", " ")[:48] or prev.get("goal") or "正在理解任务目标",
            "task_type": "",
            "phase": "识别意图中",
            "planned_phases": [],
            "constraints": init_constraints,
            "constraint_states": {c: "pending" for c in init_constraints},
            "user_pinned_constraints": bool(prev.get("user_pinned_constraints")),
            "user_edited_goal": False,
            "current_action": "正在分析你的提问并规划步骤…",
            "key_focus": "",
            "progress_summary": "",
            "result_summary": None,
            "status": "aligned",
            "drift_reason": "",
            "suggested_steer": "",
            "running": True,
            "lifecycle": "init",
            "steps": 0,
            "steps_trail": [],
            "timeline": [],
            "analysis_count": 0,
            "last_trigger": "首轮",
            "last_analysis_at": 0.0,
            "last_analysis_duration_s": 0.0,
            "poll_interval_s": resolved_interval,
            "next_poll_at": now + resolved_interval,
            "started_at": now,
            "steer_count": int(prev.get("steer_count") or 0),
            "updated_at": now,
        }
        with _ACTIVE_TRACKERS_LOCK:
            _ACTIVE_TRACKERS[sid] = self

    def _append_timeline(self, kind: str, text: str, status: str = "ok") -> None:
        tl = list(self.state.get("timeline") or [])
        tl.insert(0, {
            "at": time.time(),
            "kind": kind,
            "status": status,
            "text": (text or "").strip()[:120],
        })
        self.state["timeline"] = tl[:20]

    def apply_user_patch(
        self,
        *,
        goal: str | None = None,
        constraints: list[str] | None = None,
        allow_once: bool = False,
        poll_interval_s: float | None = None,
    ) -> dict[str, Any]:
        should_reanalyze = False
        with self._lock:
            if goal is not None and goal.strip():
                self.state["goal"] = goal.strip()[:120]
                self.state["user_edited_goal"] = True
                self._dirty = True
                should_reanalyze = True
                self._append_timeline("修订", f"用户修正核心意图：{self.state['goal'][:48]}", "ok")
            if constraints is not None:
                cleaned = [str(c).strip()[:24] for c in constraints if str(c).strip()][:8]
                self.state["constraints"] = cleaned
                self.state["user_pinned_constraints"] = True
                old_states = self.state.get("constraint_states") or {}
                self.state["constraint_states"] = {c: old_states.get(c, "pending") for c in cleaned}
                self._dirty = True
                should_reanalyze = True
            if poll_interval_s is not None:
                interval = _clamp_poll_interval(poll_interval_s)
                self.state["poll_interval_s"] = interval
                if not self._stopped:
                    self.state["next_poll_at"] = time.time() + interval
            if allow_once:
                self.state["status"] = "aligned"
                self.state["drift_reason"] = ""
                self.state["suggested_steer"] = ""
                trail = list(self.state.get("steps_trail") or [])
                trail.append({"ok": True, "text": "用户放行本次偏离，继续执行"})
                self.state["steps_trail"] = trail[-6:]
                self._append_timeline("放行", "用户放行本次偏离，继续执行", "ok")
        self._emit()
        if should_reanalyze and not self._stopped:
            self._trigger_llm_async(trigger="修订", force=True)
        return dict(self.state)

    def _emit(self) -> None:
        self.state["updated_at"] = time.time()
        snap = dict(self.state)
        save_intent_status(self.sid, snap)
        try:
            self.publish_fn({"type": "intent_status", "session_id": self.sid, **snap})
        except Exception:
            pass

    def on_turn_start(self) -> None:
        self._emit()
        self._trigger_llm_async(trigger="首轮", force=True, mode="init")
        if self.chat_fn:
            threading.Thread(
                target=self._poll_loop,
                name=f"intent-timer-{self.sid[:8]}",
                daemon=True,
            ).start()

    def _poll_loop(self) -> None:
        """回合期间定时巡检线程：默认每 15s 醒来一次，无变化跳过不烧 Token。"""
        while not self._stopped:
            interval = float(self.state.get("poll_interval_s") or DEFAULT_POLL_INTERVAL_S)
            with self._lock:
                self.state["next_poll_at"] = time.time() + interval
            if self._stop_event.wait(timeout=interval):
                break
            if self._stopped:
                break
            now = time.time()
            with self._lock:
                active = self._active_tool
                active_elapsed = (now - active["started_at"]) if active else 0.0
                should_run = (
                    not self._inflight
                    and (self._dirty or active_elapsed >= interval)
                )
            if should_run:
                self._trigger_llm_async(trigger="周期", force=False, mode="monitor")

    def on_tool_step(self, name: str, args_str: str, *, call_id: str | None = None) -> None:
        now = time.time()
        with self._lock:
            action_txt = summarize_tool_action(name, args_str)
            ev: dict[str, Any] = {
                "id": call_id or "",
                "name": name,
                "arguments": args_str,
                "summary": action_txt,
                "started_at": now,
                "duration_s": None,
                "error": False,
                "result_summary": "",
            }
            self.tool_events.append(ev)
            self._active_tool = {"name": name, "summary": action_txt, "started_at": now, "id": call_id or ""}
            self._dirty = True
            self.state["steps"] = len(self.tool_events)
            if self.state.get("lifecycle") == "init":
                self.state["lifecycle"] = "running"
            self.state["current_action"] = action_txt
            rule_hit = check_drift_rules(
                self.prompts, self.tool_events,
                pinned_constraints=self.state.get("constraints"),
            )
            trail = list(self.state.get("steps_trail") or [])
            trail.append({"ok": rule_hit is None, "text": action_txt})
            self.state["steps_trail"] = trail[-6:]
            if rule_hit:
                self.state["status"] = "drift"
                self.state["drift_reason"] = rule_hit["drift_reason"]
                self.state["suggested_steer"] = rule_hit["suggested_steer"]
                self._append_timeline("拦截", rule_hit["drift_reason"], "err")
        self._emit()

    def on_tool_result(
        self,
        name: str,
        output: Any = "",
        *,
        error: bool = False,
        call_id: str | None = None,
    ) -> None:
        """记录工具返回摘要与耗时；若连续报错则抢跑触发一次 LLM 日志分析。"""
        now = time.time()
        should_rush = False
        with self._lock:
            summary = summarize_tool_output(output, is_error=error)
            target = None
            for ev in reversed(self.tool_events):
                if call_id and ev.get("id") == call_id:
                    target = ev
                    break
                if not call_id and ev.get("name") == name and ev.get("duration_s") is None:
                    target = ev
                    break
            if target is not None:
                target["duration_s"] = round(max(0.0, now - float(target.get("started_at") or now)), 2)
                target["error"] = bool(error)
                target["result_summary"] = summary
            if self._active_tool and (
                (call_id and self._active_tool.get("id") == call_id)
                or self._active_tool.get("name") == name
            ):
                self._active_tool = None
            self._dirty = True
            if error:
                self._consecutive_errors += 1
                self._append_timeline(
                    "异常",
                    f"{name} 执行报错：{summary[:70]}" if summary else f"{name} 执行报错",
                    "warn",
                )
                if self._consecutive_errors >= 2 and (now - self._last_llm_at) >= _EVENT_TRIGGER_COOLDOWN_S:
                    should_rush = True
            else:
                self._consecutive_errors = 0
        if should_rush and not self._stopped:
            self._trigger_llm_async(trigger="异常", force=False, mode="monitor")

    def on_steer(self, text: str) -> None:
        if (text or "").strip():
            with self._lock:
                self.prompts = (self.prompts + [text.strip()])[-4:]
                self.state["status"] = "aligned"
                self.state["drift_reason"] = ""
                self.state["suggested_steer"] = ""
                self.state["steer_count"] = int(self.state.get("steer_count") or 0) + 1
                self.state["current_action"] = "已收到你的纠偏补充，正在调整方向…"
                trail = list(self.state.get("steps_trail") or [])
                trail.append({"ok": True, "text": f"用户纠偏：{text.strip()[:28]}"})
                self.state["steps_trail"] = trail[-6:]
                self._append_timeline("纠偏", f"用户插话：{text.strip()[:60]}", "ok")
                self._dirty = True
            self._emit()
            self._trigger_llm_async(trigger="纠偏", force=True, mode="monitor")

    def trigger_manual(self) -> bool:
        if not self.chat_fn or self._stopped:
            return False
        with self._lock:
            if self._inflight:
                return False
        self._trigger_llm_async(trigger="手动", force=True, mode="monitor")
        return True

    def on_turn_end(self, outcome: str = "done", *, final_answer: str = "") -> None:
        with self._lock:
            self._stopped = True
            self._stop_event.set()
            self._active_tool = None
            self.state["running"] = False
            self.state["lifecycle"] = "done"
            self.state["phase"] = "收官验收"
            self.state["next_poll_at"] = 0.0
            if outcome == "stopped":
                self.state["current_action"] = "已按你的要求停止执行"
            elif outcome == "error":
                self.state["current_action"] = "本回合执行异常中断"
            else:
                self.state["current_action"] = "本回合已完成输出，正在生成结果验收…" if self.chat_fn else "本回合已完成输出"
        self._emit()
        with _ACTIVE_TRACKERS_LOCK:
            if _ACTIVE_TRACKERS.get(self.sid) is self:
                _ACTIVE_TRACKERS.pop(self.sid, None)
        if self.chat_fn:
            self._trigger_final_review(outcome=outcome, final_answer=final_answer)

    def _format_steps_for_llm(self, events: list[dict[str, Any]]) -> str:
        if not events:
            return "（刚开始，尚未调用工具）"
        lines: list[str] = []
        for i, s in enumerate(events, 1):
            action = s.get("summary") or summarize_tool_action(str(s.get("name") or ""), str(s.get("arguments") or ""))
            dur = s.get("duration_s")
            dur_txt = f" ({dur:.1f}s)" if isinstance(dur, (int, float)) else ""
            err_txt = " [报错]" if s.get("error") else ""
            res = str(s.get("result_summary") or "").strip()
            line = f"{i}. {action}{dur_txt}{err_txt}"
            if res:
                line += f"\n   ↳ 返回摘要: {res[:180]}"
            lines.append(line)
        return "\n".join(lines)

    def _trigger_llm_async(self, *, trigger: str = "周期", force: bool = False, mode: str = "monitor") -> None:
        if not self.chat_fn or self._stopped:
            return
        with self._lock:
            if self._inflight:
                return
            self._inflight = True
            self._dirty = False
            self._last_llm_at = time.time()
            self._last_llm_steps = len(self.tool_events)
            prompts_snap = list(self.prompts)
            steps_snap = list(self.tool_events[-10:])
            total_steps = len(self.tool_events)
            pinned_goal = self.state.get("goal") if self.state.get("user_edited_goal") else (
                self.state.get("goal") if mode != "init" else ""
            )
            pinned_constraints = list(self.state.get("constraints") or [])
            prev_summary = str(self.state.get("progress_summary") or "")
            active_snap = dict(self._active_tool) if self._active_tool else None

        def _worker() -> None:
            t0 = time.time()
            try:
                prompts_txt = "\n".join(f"- {p[:300]}" for p in prompts_snap) or "（无）"
                constraints_txt = "、".join(pinned_constraints) if pinned_constraints else "（无）"
                if mode == "init" and total_steps == 0:
                    prompt = INTENT_INIT_PROMPT.format(
                        pinned_goal=pinned_goal or "（由你从提问中提炼）",
                        pinned_constraints=constraints_txt,
                        prompts=prompts_txt,
                    )
                else:
                    if active_snap:
                        elapsed = max(0, int(time.time() - float(active_snap.get("started_at") or t0)))
                        active_txt = f"{active_snap.get('summary') or active_snap.get('name')}（已执行 {elapsed} 秒，尚未返回）"
                    else:
                        active_txt = "（无正在等待的工具）"
                    prompt = INTENT_MONITOR_PROMPT.format(
                        pinned_goal=pinned_goal or "（由你从提问中提炼）",
                        pinned_constraints=constraints_txt,
                        prompts=prompts_txt,
                        prev_summary=prev_summary or "（尚无历史摘要）",
                        active_tool=active_txt,
                        total_steps=total_steps,
                        steps=self._format_steps_for_llm(steps_snap),
                    )
                msg = self.chat_fn([{"role": "user", "content": prompt}], temperature=0)
                db.record_client_usage(self.sid, "intent_guard", msg, self.model_tag[0], self.model_tag[1])
                raw = msg.get("content") if isinstance(msg, dict) else str(msg or "")
                parsed = parse_intent_json(raw)
                if not parsed:
                    return
                dur_s = round(max(0.1, time.time() - t0), 1)
                with self._lock:
                    self.state["analysis_count"] = int(self.state.get("analysis_count") or 0) + 1
                    self.state["last_trigger"] = trigger
                    self.state["last_analysis_at"] = time.time()
                    self.state["last_analysis_duration_s"] = dur_s
                    if not self._stopped:
                        self.state["next_poll_at"] = time.time() + float(self.state.get("poll_interval_s") or DEFAULT_POLL_INTERVAL_S)
                    if not self.state.get("user_edited_goal") and parsed["goal"]:
                        self.state["goal"] = parsed["goal"]
                    if parsed["task_type"]:
                        self.state["task_type"] = parsed["task_type"]
                    if parsed["phase"] and not self._stopped:
                        self.state["phase"] = parsed["phase"]
                    if parsed["planned_phases"]:
                        self.state["planned_phases"] = parsed["planned_phases"]
                    if not self.state.get("user_pinned_constraints") and parsed["constraints"]:
                        self.state["constraints"] = parsed["constraints"]
                    if parsed["constraint_states"]:
                        self.state["constraint_states"] = _merge_constraint_states(
                            list(self.state.get("constraints") or []),
                            self.state.get("constraint_states"),
                            parsed["constraint_states"],
                        )
                    if parsed["key_focus"]:
                        self.state["key_focus"] = parsed["key_focus"]
                    if parsed["progress_summary"]:
                        self.state["progress_summary"] = parsed["progress_summary"]
                    if not (self._stopped and parsed["status"] == "aligned"):
                        if parsed["current_action"] and not self._stopped:
                            self.state["current_action"] = parsed["current_action"]
                        rule_hit = check_drift_rules(
                            self.prompts, self.tool_events,
                            pinned_constraints=self.state.get("constraints"),
                        )
                        if parsed["status"] == "drift":
                            self.state["status"] = "drift"
                            self.state["drift_reason"] = parsed["drift_reason"] or "执行方向与用户目标存在偏差"
                            self.state["suggested_steer"] = parsed["suggested_steer"] or "请回到我刚才的核心需求，直接完成目标。"
                            self._append_timeline(trigger, self.state["drift_reason"], "err")
                        elif not rule_hit:
                            self.state["status"] = "aligned"
                            self.state["drift_reason"] = ""
                            self.state["suggested_steer"] = ""
                            note = parsed["key_focus"] or parsed["current_action"] or parsed["goal"]
                            if note:
                                self._append_timeline(trigger, note, "ok")
                self._emit()
            except Exception:
                pass
            finally:
                with self._lock:
                    self._inflight = False

        threading.Thread(target=_worker, name=f"intent-guard-{self.sid[:8]}", daemon=True).start()

    def _trigger_final_review(self, *, outcome: str, final_answer: str) -> None:
        with self._lock:
            pinned_goal = str(self.state.get("goal") or "")
            pinned_constraints = list(self.state.get("constraints") or [])
            prev_summary = str(self.state.get("progress_summary") or "")
            steps_snap = list(self.tool_events[-8:])
            total_steps = len(self.tool_events)

        def _worker() -> None:
            t0 = time.time()
            try:
                outcome_label = {
                    "done": "正常完成",
                    "stopped": "用户主动停止",
                    "error": "执行异常中断",
                }.get(outcome, outcome)
                prompt = INTENT_FINAL_PROMPT.format(
                    outcome=outcome_label,
                    pinned_goal=pinned_goal or "（未识别）",
                    pinned_constraints="、".join(pinned_constraints) if pinned_constraints else "（无）",
                    total_steps=total_steps,
                    prev_summary=prev_summary or "（无过程摘要）",
                    steps=self._format_steps_for_llm(steps_snap),
                    final_answer=(final_answer or "").strip()[:2400] or "（无文本回答）",
                )
                msg = self.chat_fn([{"role": "user", "content": prompt}], temperature=0)
                db.record_client_usage(self.sid, "intent_guard", msg, self.model_tag[0], self.model_tag[1])
                raw = msg.get("content") if isinstance(msg, dict) else str(msg or "")
                parsed = parse_final_review_json(raw)
                if not parsed:
                    return
                dur_s = round(max(0.1, time.time() - t0), 1)
                with self._lock:
                    self.state["analysis_count"] = int(self.state.get("analysis_count") or 0) + 1
                    self.state["last_trigger"] = "收官"
                    self.state["last_analysis_at"] = time.time()
                    self.state["last_analysis_duration_s"] = dur_s
                    self.state["result_summary"] = {
                        "verdict": parsed["verdict"],
                        "headline": parsed["headline"],
                        "key_facts": parsed["key_facts"],
                        "summary": parsed["summary"],
                        "highlights": parsed["highlights"],
                        "pending_items": parsed["pending_items"],
                    }
                    self.state["constraint_states"] = _merge_constraint_states(
                        list(self.state.get("constraints") or []),
                        self.state.get("constraint_states"),
                        parsed["constraint_states"],
                        verdict=parsed["verdict"],
                    )
                    self.state["current_action"] = parsed["headline"] or parsed["summary"] or "本回合已完成验收"
                    self._append_timeline(
                        "收官",
                        parsed["headline"] or parsed["summary"] or "完成回合结果验收",
                        "ok" if parsed["verdict"] == "achieved" else "warn",
                    )
                self._emit()
            except Exception:
                pass

        threading.Thread(target=_worker, name=f"intent-final-{self.sid[:8]}", daemon=True).start()
