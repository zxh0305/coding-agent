"""会话意图识别与偏航监测旁路服务（Intent & Drift Guard）。

设计原则：
1. 零阻塞旁路：规则快检 <1ms 同步触发，LLM 语义校准完全跑在后台 daemon 线程，
   复用当前会话选中的模型（agent.llm.chat），绝不阻塞或拖慢主 Agent 回合；
2. 混合判定：
   - 硬规则即时拦截：只读约束下调用写文件工具、连续 3 次重复相同操作、最近 8 步反复在同一批目标间打转；
   - 轻量 LLM 语义校准：提炼一句话 goal + constraints[] + current_action，判断 aligned / drift
     并生成可直接作为 Steer 发送的 suggested_steer；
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

_LLM_EVAL_COOLDOWN_S = 12.0
_LLM_EVAL_STEP_INTERVAL = 3

INTENT_PROMPT = """你在为一个 AI 编程助手做「实时意图与偏航监测」。
请根据【用户最近提问】和【智能体当前执行的工具轨迹】，判断智能体是否偏离了用户的真实意图，并严格只输出一个 JSON 对象（不要 Markdown 代码块、不要多余解释）：
{{
  "goal": "用 1 句简明中文概括用户当前最核心的目标（12~36 字）",
  "constraints": ["关键约束标签1", "关键约束标签2"],
  "current_action": "用 1 句人话概括智能体此刻正在做什么（10~36 字）",
  "status": "aligned 或 drift",
  "drift_reason": "仅当 status=drift 时填写：明确指出哪里偏离了用户意图（15~50 字）；aligned 时为空字符串",
  "suggested_steer": "仅当 status=drift 时填写：给用户的 1 句纠偏指令（可直接发给智能体）；aligned 时为空字符串"
}}

判定偏航（drift）的标准：
1. 用户只要求查询/分析/列清单，但智能体开始改代码、建无用脚本或跑耗时全量测试；
2. 智能体陷入重复读同一文件或反复失败重试的死循环；
3. 智能体在无关模块兜圈子，明显偏离用户核心诉求。
其余正常调研或按要求开发均为 aligned。

【用户最近提问】
{prompts}

【智能体最近步骤（共 {total_steps} 步）】
{steps}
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
            detail = str(obj.get("command") or obj.get("path") or obj.get("file_path") or obj.get("pattern") or "")
    except Exception:
        detail = ""
    short = detail.strip().replace("\n", " ")[:44]
    if n in ("read_file", "list_dir", "grep", "glob"):
        return f"正在查阅 {short}" if short else "正在查阅工作区代码与文件"
    if n in ("run_bash", "bash", "run_command"):
        return f"正在执行命令：{short}" if short else "正在执行终端命令"
    if n in MUTATING_TOOLS:
        return f"正在修改文件：{short}" if short else "正在修改工作区文件"
    if n.startswith("database_"):
        return f"正在查询数据库：{short}" if short else "正在查询数据库结构与数据"
    return f"正在调用工具 {n}"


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
    # 注：正常的复杂只读排查（每次查不同文件/日志/表）哪怕超过 10~20 步也不应误报，
    #     是否调研过宽交由后台 LLM 语义校准结合上下文判断。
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


def parse_intent_json(raw: str) -> dict[str, Any] | None:
    """宽容解析 LLM 返回的 JSON（自动剥离 ```json 围栏或前后闲聊）。"""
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
        if not isinstance(data, dict):
            return None
        status = "drift" if str(data.get("status") or "").lower() == "drift" else "aligned"
        constraints = data.get("constraints")
        if not isinstance(constraints, list):
            constraints = []
        constraints = [str(c).strip()[:16] for c in constraints if str(c).strip()][:3]
        return {
            "goal": str(data.get("goal") or "").strip()[:80],
            "constraints": constraints,
            "current_action": str(data.get("current_action") or "").strip()[:80],
            "status": status,
            "drift_reason": str(data.get("drift_reason") or "").strip()[:120] if status == "drift" else "",
            "suggested_steer": str(data.get("suggested_steer") or "").strip()[:140] if status == "drift" else "",
        }
    except Exception:
        return None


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


_ACTIVE_TRACKERS_LOCK = threading.Lock()
_ACTIVE_TRACKERS: dict[str, "IntentGuardTracker"] = {}


def update_intent_state(
    sid: str,
    *,
    goal: str | None = None,
    constraints: list[str] | None = None,
    allow_once: bool = False,
) -> dict[str, Any]:
    """前端意图守卫 2.0 主动修正目标、Pin/移除硬约束或放行本次偏航。"""
    with _ACTIVE_TRACKERS_LOCK:
        tracker = _ACTIVE_TRACKERS.get(sid)
    if tracker is not None:
        return tracker.apply_user_patch(goal=goal, constraints=constraints, allow_once=allow_once)

    st = get_saved_intent_status(sid) or {
        "goal": "",
        "constraints": [],
        "current_action": "准备就绪",
        "status": "aligned",
        "drift_reason": "",
        "suggested_steer": "",
        "running": False,
        "steps": 0,
        "steps_trail": [],
        "steer_count": 0,
    }
    if goal is not None and goal.strip():
        st["goal"] = goal.strip()[:120]
        st["user_edited_goal"] = True
    if constraints is not None:
        st["constraints"] = [str(c).strip()[:24] for c in constraints if str(c).strip()][:8]
        st["user_pinned_constraints"] = True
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
    """绑定到单个回合的零阻塞旁路监测器。"""

    def __init__(
        self,
        sid: str,
        prompts: list[str],
        chat_fn: Callable[..., Any] | None,
        publish_fn: Callable[[dict[str, Any]], None],
        model_tag: tuple[str, str] = ("", ""),
    ) -> None:
        self.sid = sid
        self.prompts = [p for p in prompts if (p or "").strip()][-4:]
        self.chat_fn = chat_fn
        self.publish_fn = publish_fn
        self.model_tag = model_tag if isinstance(model_tag, tuple) and len(model_tag) == 2 else ("", "")
        self.tool_events: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._inflight = False
        self._last_llm_at = 0.0
        self._last_llm_steps = 0
        self._stopped = False

        prev = get_saved_intent_status(sid) or {}
        latest = self.prompts[-1] if self.prompts else ""
        prev_constraints = prev.get("constraints") if prev.get("user_pinned_constraints") else None
        self.state: dict[str, Any] = {
            "goal": latest.strip().replace("\n", " ")[:48] or prev.get("goal") or "正在理解任务目标",
            "constraints": list(prev_constraints) if prev_constraints is not None else extract_quick_constraints(self.prompts),
            "user_pinned_constraints": bool(prev.get("user_pinned_constraints")),
            "user_edited_goal": False,
            "current_action": "正在分析你的提问并规划步骤…",
            "status": "aligned",
            "drift_reason": "",
            "suggested_steer": "",
            "running": True,
            "steps": 0,
            "steps_trail": [],
            "steer_count": int(prev.get("steer_count") or 0),
            "updated_at": time.time(),
        }
        with _ACTIVE_TRACKERS_LOCK:
            _ACTIVE_TRACKERS[sid] = self

    def apply_user_patch(
        self,
        *,
        goal: str | None = None,
        constraints: list[str] | None = None,
        allow_once: bool = False,
    ) -> dict[str, Any]:
        with self._lock:
            if goal is not None and goal.strip():
                self.state["goal"] = goal.strip()[:120]
                self.state["user_edited_goal"] = True
            if constraints is not None:
                self.state["constraints"] = [str(c).strip()[:24] for c in constraints if str(c).strip()][:8]
                self.state["user_pinned_constraints"] = True
            if allow_once:
                self.state["status"] = "aligned"
                self.state["drift_reason"] = ""
                self.state["suggested_steer"] = ""
                trail = list(self.state.get("steps_trail") or [])
                trail.append({"ok": True, "text": "用户放行本次偏离，继续执行"})
                self.state["steps_trail"] = trail[-6:]
        self._emit()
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
        self._trigger_llm_async(force=True)

    def on_tool_step(self, name: str, args_str: str) -> None:
        with self._lock:
            self.tool_events.append({"name": name, "arguments": args_str})
            self.state["steps"] = len(self.tool_events)
            action_txt = summarize_tool_action(name, args_str)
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
        self._emit()

        now = time.time()
        steps = len(self.tool_events)
        if (steps - self._last_llm_steps) >= _LLM_EVAL_STEP_INTERVAL and (now - self._last_llm_at) >= _LLM_EVAL_COOLDOWN_S:
            self._trigger_llm_async(force=False)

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
            self._emit()
            self._trigger_llm_async(force=True)

    def on_turn_end(self, outcome: str = "done") -> None:
        with self._lock:
            self._stopped = True
            self.state["running"] = False
            if outcome == "stopped":
                self.state["current_action"] = "已按你的要求停止执行"
            elif outcome == "error":
                self.state["current_action"] = "本回合执行异常中断"
            else:
                self.state["current_action"] = "本回合已完成输出"
        self._emit()
        with _ACTIVE_TRACKERS_LOCK:
            if _ACTIVE_TRACKERS.get(self.sid) is self:
                _ACTIVE_TRACKERS.pop(self.sid, None)

    def _trigger_llm_async(self, *, force: bool = False) -> None:
        if not self.chat_fn or self._stopped:
            return
        with self._lock:
            if self._inflight:
                return
            self._inflight = True
            self._last_llm_at = time.time()
            self._last_llm_steps = len(self.tool_events)
            prompts_snap = list(self.prompts)
            steps_snap = list(self.tool_events[-8:])
            total_steps = len(self.tool_events)

        def _worker() -> None:
            try:
                prompts_txt = "\n".join(f"- {p[:300]}" for p in prompts_snap) or "（无）"
                steps_txt = "\n".join(
                    f"{i+1}. {summarize_tool_action(str(s.get('name') or ''), str(s.get('arguments') or ''))}"
                    for i, s in enumerate(steps_snap)
                ) or "（刚开始，尚未调用工具）"
                prompt = INTENT_PROMPT.format(
                    prompts=prompts_txt,
                    total_steps=total_steps,
                    steps=steps_txt,
                )
                msg = self.chat_fn([{"role": "user", "content": prompt}], temperature=0)
                db.record_client_usage(self.sid, "intent_guard", msg, self.model_tag[0], self.model_tag[1])
                raw = msg.get("content") if isinstance(msg, dict) else str(msg or "")
                parsed = parse_intent_json(raw)
                if not parsed:
                    return
                with self._lock:
                    if not self.state.get("user_edited_goal") and parsed["goal"]:
                        self.state["goal"] = parsed["goal"]
                    if not self.state.get("user_pinned_constraints") and parsed["constraints"]:
                        self.state["constraints"] = parsed["constraints"]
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
                        elif not rule_hit:
                            self.state["status"] = "aligned"
                            self.state["drift_reason"] = ""
                            self.state["suggested_steer"] = ""
                self._emit()
            except Exception:
                pass
            finally:
                with self._lock:
                    self._inflight = False

        threading.Thread(target=_worker, name=f"intent-guard-{self.sid[:8]}", daemon=True).start()
