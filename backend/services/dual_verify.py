"""双路交叉会诊编排器：内置 Agent + 外部 CLI 并行调查 → 单轮互审 → 主 Agent 实证验收
================================================================================

流程严格遵循 3 阶段，杜绝“私下和稀泥”与死循环，并通过 `dual_board` 事件向前端实时
推送左右分栏状态快照（告别黑盒等待）：
  1. 并行独立调查：路径 A（内置只读平权子代理）与路径 B（外部 CLI，挂载本地 MCP 数据库）
     各自携带最近多轮会话摘要并发取证，每步工具调用与思考摘要实时推送到左右两栏；
  2. 单轮结构化互审（严格限 1 轮）：两路均成功时并发互审，A 审 B 与 B 审 A 实时显示
     在底部互审对照带；任一路失败则自动跳过互审进入单路降级；
  3. 主 Agent 实证裁决：通过 `_synthetic` 注入双路材料（不污染用户原始气泡），由主窗口
     Agent 针对分歧点亲自调工具实证拍板，最终只交付 1 份定稿结论并自动折叠双路面板。
"""

from __future__ import annotations

import copy
import json
import logging
import queue
import threading
import time
import uuid

from services import cli_engines

log = logging.getLogger("dual_verify")

# 双路交叉会诊中路径 A（内置子代理）的只读平权工具集：
# 相比普通 SUBAGENT_TOOLSET，额外开放只读数据库查询与只读浏览器访问，
# 使其与挂载了本地 MCP 的外部 CLI 在查库和外网页面调研上具备对等取证能力。
DUAL_RECON_TOOLSET = (
    "read_file", "list_dir", "grep",
    "list_attachments", "read_attachment",
    "database_connections", "database_schema", "database_query",
    "browser_open", "browser_snapshot", "browser_wait",
)

_MAX_STEPS_PER_LANE = 16


def _extract_text_content(content) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text" and item.get("text"):
                parts.append(str(item["text"]))
        return "\n".join(parts).strip()
    return ""


def _build_context_brief(agent, plain: str) -> str:
    """提取当前会话最近 3 轮干净对话摘要，避免多轮追问时双路丢失前文指代。"""
    history = getattr(agent, "history", None) or []
    turns: list[tuple[str, str]] = []
    for m in history:
        if not isinstance(m, dict) or m.get("_synthetic"):
            continue
        role = m.get("role")
        if role not in ("user", "assistant"):
            continue
        txt = _extract_text_content(m.get("content"))
        if not txt:
            continue
        if role == "user" and txt == plain:
            continue
        limit = 320 if role == "user" else 520
        if len(txt) > limit:
            txt = txt[:limit] + "…"
        turns.append((role, txt))
    if not turns:
        return ""
    recent = turns[-6:]
    lines = []
    for role, txt in recent:
        prefix = "用户" if role == "user" else "助手结论"
        lines.append(f"- {prefix}：{txt}")
    brief = "\n".join(lines)
    if len(brief) > 1900:
        brief = brief[-1900:]
    return brief


def _tool_icon(name: str) -> str:
    n = (name or "").lower()
    if "database" in n or "db_" in n or "sql" in n:
        return "🗄"
    if "browser" in n or "web" in n or "fetch" in n:
        return "🌐"
    if "grep" in n or "search" in n or "glob" in n:
        return "🔍"
    if "read" in n or "list" in n or "attach" in n:
        return "📄"
    if "bash" in n or "shell" in n or "exec" in n:
        return "❯"
    if "mcp" in n:
        return "🔌"
    return "⚙"


def _tool_label(name: str, raw_args) -> str:
    args = {}
    if isinstance(raw_args, dict):
        args = raw_args
    elif isinstance(raw_args, str) and raw_args.strip():
        try:
            parsed = json.loads(raw_args)
            if isinstance(parsed, dict):
                args = parsed
        except Exception:
            pass
    hint = (
        args.get("command")
        or args.get("url")
        or args.get("path")
        or args.get("file_path")
        or args.get("pattern")
        or args.get("sql")
        or args.get("query")
        or args.get("connection_name")
        or args.get("id")
        or ""
    )
    hint_s = " ".join(str(hint).split())
    if len(hint_s) > 64:
        hint_s = hint_s[:61] + "…"
    return f"{name} {hint_s}".strip() if hint_s else (name or "tool")


def _make_board_state(board_id: str, eng_name: str, agent, cli_model_label: str) -> dict:
    mtag = getattr(agent, "model_tag", None)
    if isinstance(mtag, (list, tuple)) and len(mtag) >= 2 and mtag[1]:
        prov_label = str(mtag[0] or "")
        if prov_label:
            try:
                import db
                prov_a = db.get_provider(prov_label)
                if isinstance(prov_a, dict) and prov_a.get("name"):
                    prov_label = str(prov_a["name"])
            except Exception:
                pass
        a_model = f"{prov_label} / {mtag[1]}" if prov_label else str(mtag[1])
    else:
        a_model = "系统当前模型"
    return {
        "id": board_id,
        "stage": 1,
        "done": False,
        "skipped_peer": False,
        "started_at": time.time(),
        "elapsed_s": 0.0,
        "engine_name": eng_name,
        "lane_a": {
            "title": "路径 A · 内置 Agent",
            "badge": "只读平权",
            "model": a_model,
            "status": "running",
            "status_text": "正在启动…",
            "round": 0,
            "elapsed_s": 0.0,
            "tokens": 0,
            "steps": [],
            "thinking": "",
            "conclusion_chars": 0,
        },
        "lane_b": {
            "title": f"路径 B · {eng_name}",
            "badge": "MCP 数据库",
            "model": cli_model_label,
            "status": "running",
            "status_text": "正在启动…",
            "round": 0,
            "elapsed_s": 0.0,
            "tokens": 0,
            "steps": [],
            "thinking": "",
            "conclusion_chars": 0,
        },
        "peer": {
            "active": False,
            "a_done": False,
            "b_done": False,
            "a_on_b": "",
            "b_on_a": "",
        },
    }


def _collect_cli_text(
    engine_id: str,
    sid: str,
    agent,
    prompt: str,
    provider_id: str | None = None,
    model: str | None = None,
    on_event=None,
) -> tuple[bool, str]:
    parts: list[str] = []
    err = ""
    for kind, payload in cli_engines.run_cli_turn(
        engine_id, sid, agent, prompt, {"role": "user", "content": prompt},
        provider_id=provider_id, model=model,
        readonly=True, append_history=False, use_resume=False,
    ):
        if on_event is not None:
            try:
                on_event(kind, payload)
            except Exception:
                pass
        if kind == "answer_delta" and payload.get("text"):
            parts.append(str(payload["text"]))
        elif kind == "error":
            err = str(payload.get("message") or "外部 CLI 执行失败")
    text = "".join(parts).strip()
    if err:
        return False, err
    if not text:
        return False, "外部 CLI 未返回有效内容"
    return True, text


def _run_builtin_recon(agent, prompt: str) -> tuple[bool, str]:
    try:
        runner = getattr(agent.ctx, "subagent_runner", None)
        if callable(runner):
            try:
                raw = runner([prompt], allowed_tools=DUAL_RECON_TOOLSET)
            except TypeError:
                raw = runner([prompt])
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    if isinstance(parsed.get("results"), list) and parsed["results"]:
                        first = parsed["results"][0]
                        if isinstance(first, dict):
                            if first.get("ok") and first.get("report"):
                                return True, str(first["report"])
                            if not first.get("ok") and first.get("error"):
                                return False, str(first["error"])
                    if parsed.get("result"):
                        return True, str(parsed["result"])
            except Exception:
                pass
            return True, str(raw or "")
        return False, "当前会话不支持只读子代理"
    except Exception as exc:
        return False, f"内置路径侦察失败：{exc}"


def run_dual_turn(
    cli_engine_id: str,
    sid: str,
    agent,
    plain: str,
    user_message: dict,
    *,
    cli_provider_id: str | None = None,
    cli_model: str | None = None,
):
    """运行双路交叉会诊并实时推送左右分栏状态，最终由主 Agent 验收交付唯一结论。"""
    eng = cli_engines.get_engine(cli_engine_id)
    if not eng or not eng.get("installed"):
        yield ("reasoning_delta", {"delta": f"外部 CLI「{cli_engine_id}」未安装，已自动降级为内置 Agent 单路执行。"})
        yield from agent.run(plain, user_message)
        return

    eng_name = eng.get("name") or cli_engine_id
    prov, resolved_model = cli_engines.resolve_engine_provider(
        cli_engine_id, sid, provider_id=cli_provider_id, model=cli_model,
    )
    cli_model_label = f"{prov['name']} / {resolved_model}" if prov else (resolved_model or "CLI 默认模型")

    board_id = "dual-" + uuid.uuid4().hex[:8]
    t0 = time.monotonic()
    state = _make_board_state(board_id, eng_name, agent, cli_model_label)
    lock = threading.Lock()
    dirty = queue.Queue()

    def _snapshot() -> dict:
        with lock:
            state["elapsed_s"] = round(time.monotonic() - t0, 1)
            if state["lane_a"]["status"] == "running":
                state["lane_a"]["elapsed_s"] = state["elapsed_s"]
            if state["lane_b"]["status"] == "running":
                state["lane_b"]["elapsed_s"] = state["elapsed_s"]
            return copy.deepcopy(state)

    def _notify():
        try:
            dirty.put_nowait(True)
        except Exception:
            pass

    def _upsert_step(lane_key: str, step_id: str, icon: str, label: str,
                     status: str = "running", dur_s: float | None = None, detail: str = ""):
        with lock:
            lane = state[lane_key]
            steps = lane["steps"]
            found = None
            if step_id:
                for s in steps:
                    if s.get("id") == step_id:
                        found = s
                        break
            if found is not None:
                found["status"] = status
                if dur_s is not None:
                    found["dur_s"] = round(dur_s, 1)
                if detail:
                    found["detail"] = detail[:220]
            else:
                steps.append({
                    "id": step_id or uuid.uuid4().hex[:8],
                    "icon": icon,
                    "label": label,
                    "status": status,
                    "dur_s": round(dur_s, 1) if dur_s is not None else None,
                    "detail": detail[:220] if detail else "",
                    "_t0": time.monotonic(),
                })
                if len(steps) > _MAX_STEPS_PER_LANE:
                    del steps[:-_MAX_STEPS_PER_LANE]
        _notify()

    def _finish_step(lane_key: str, step_id: str, name: str, ok: bool, detail: str = ""):
        with lock:
            steps = state[lane_key]["steps"]
            target = None
            if step_id:
                for s in reversed(steps):
                    if s.get("id") == step_id:
                        target = s
                        break
            if target is None:
                for s in reversed(steps):
                    if s.get("status") == "running" and (not name or name in s.get("label", "")):
                        target = s
                        break
            if target is not None:
                target["status"] = "done" if ok else "error"
                started = target.pop("_t0", None)
                if started is not None:
                    target["dur_s"] = round(max(0.1, time.monotonic() - started), 1)
                if detail and not ok:
                    target["detail"] = detail[:220]
        _notify()

    def _clean_snapshot() -> dict:
        snap = _snapshot()
        for lk in ("lane_a", "lane_b"):
            for s in snap[lk]["steps"]:
                s.pop("_t0", None)
        return snap

    # 初始推送左右分栏面板
    yield ("dual_board", _clean_snapshot())

    # ---------- 阶段 1：并行独立调查（带多轮前文摘要） ----------
    ctx_brief = _build_context_brief(agent, plain)
    if ctx_brief:
        recon_prompt = (
            f"【当前会话前文背景摘要（用于理解代词/指代，请基于此核查最新问题）】\n"
            f"{ctx_brief}\n\n"
            f"【本轮用户最新问题】\n{plain}\n\n"
            f"请独立、客观、全面地调查上述最新问题，必须给出精确的代码路径/行号、接口返回或数据库查询依据，"
            f"禁止臆测未验证的事实。"
        )
    else:
        recon_prompt = (
            f"请独立、客观、全面地调查以下问题，必须给出精确的代码路径/行号、接口返回或数据库查询依据，"
            f"禁止臆测未验证的事实：\n\n{plain}"
        )

    orig_sink = getattr(agent, "event_sink", None)

    def _intercept_subagent_sink(evt: dict):
        if isinstance(evt, dict) and evt.get("type") == "subagent":
            kind = evt.get("kind") or ""
            if kind == "round":
                with lock:
                    state["lane_a"]["round"] = int(evt.get("round") or state["lane_a"]["round"] + 1)
                    state["lane_a"]["status_text"] = f"执行中 · 第 {state['lane_a']['round']} 轮"
                _notify()
            elif kind == "tool_call":
                tname = str(evt.get("name") or "tool")
                tid = str(evt.get("id") or "")
                with lock:
                    state["lane_a"]["status_text"] = f"调工具 · {tname}"
                _upsert_step("lane_a", tid, _tool_icon(tname), _tool_label(tname, evt.get("arguments")), "running")
            elif kind == "tool_result":
                tname = str(evt.get("name") or "")
                tid = str(evt.get("id") or "")
                res_s = str(evt.get("result") or "")
                ok_r = True
                try:
                    p = json.loads(res_s)
                    if isinstance(p, dict) and p.get("ok") is False:
                        ok_r = False
                except Exception:
                    pass
                _finish_step("lane_a", tid, tname, ok_r, "" if ok_r else res_s[:180])
            elif kind == "done":
                u = evt.get("usage") or {}
                tok = int(u.get("prompt_tokens") or 0) + int(u.get("completion_tokens") or 0)
                if tok:
                    with lock:
                        state["lane_a"]["tokens"] = tok
                    _notify()
            return
        if callable(orig_sink):
            orig_sink(evt)

    def _on_cli_event(kind: str, payload: dict):
        if kind == "reasoning_delta" and payload.get("text"):
            txt = " ".join(str(payload["text"]).split())
            if txt:
                with lock:
                    state["lane_b"]["thinking"] = txt[-180:]
                    if state["lane_b"]["status"] == "running":
                        state["lane_b"]["status_text"] = "思考中…"
                _notify()
        elif kind == "tool_call":
            tname = str(payload.get("name") or "cli_tool")
            tid = str(payload.get("id") or "")
            with lock:
                state["lane_b"]["round"] += 1
                state["lane_b"]["status_text"] = f"调工具 · {tname}"
            _upsert_step("lane_b", tid, _tool_icon(tname), _tool_label(tname, payload.get("arguments")), "running")
        elif kind == "tool_result":
            tname = str(payload.get("name") or "")
            tid = str(payload.get("id") or "")
            is_err = bool(payload.get("error"))
            _finish_step("lane_b", tid, tname, not is_err, str(payload.get("result") or "")[:180] if is_err else "")
        elif kind == "done":
            u = payload.get("usage") or {}
            tok = int(u.get("prompt_tokens") or 0) + int(u.get("completion_tokens") or 0)
            if tok:
                with lock:
                    state["lane_b"]["tokens"] = tok
                _notify()

    res_box: dict[str, tuple[bool, str]] = {}
    done_a = threading.Event()
    done_b = threading.Event()

    def _worker_a():
        try:
            ok, txt = _run_builtin_recon(agent, recon_prompt)
        except Exception as exc:
            ok, txt = False, f"内置路径异常：{exc}"
        res_box["a"] = (ok, txt)
        with lock:
            la = state["lane_a"]
            la["elapsed_s"] = round(time.monotonic() - t0, 1)
            la["status"] = "done" if ok else "error"
            la["conclusion_chars"] = len(txt)
            if ok:
                la["status_text"] = f"取证完成 · {len(la['steps'])} 步"
                la["thinking"] = f"独立结论已产出（{len(txt)} 字），等待合流。"
            else:
                la["status_text"] = "执行失败"
                la["thinking"] = ""
                la["steps"].append({
                    "id": "err-a", "icon": "⚠", "label": "内置 Agent 异常",
                    "status": "error", "dur_s": la["elapsed_s"], "detail": txt[:220],
                })
        done_a.set()
        _notify()

    def _worker_b():
        try:
            ok, txt = _collect_cli_text(
                cli_engine_id, sid, agent, recon_prompt,
                cli_provider_id, cli_model, on_event=_on_cli_event,
            )
        except Exception as exc:
            ok, txt = False, f"{eng_name} 异常：{exc}"
        res_box["b"] = (ok, txt)
        with lock:
            lb = state["lane_b"]
            lb["elapsed_s"] = round(time.monotonic() - t0, 1)
            lb["status"] = "done" if ok else "error"
            lb["conclusion_chars"] = len(txt)
            if ok:
                lb["status_text"] = f"取证完成 · {len(lb['steps'])} 步"
                lb["thinking"] = f"独立结论已产出（{len(txt)} 字），等待合流。"
            else:
                lb["status_text"] = "执行失败"
                lb["thinking"] = ""
                lb["steps"].append({
                    "id": "err-b", "icon": "⚠", "label": f"{eng_name} 异常",
                    "status": "error", "dur_s": lb["elapsed_s"], "detail": txt[:220],
                })
        done_b.set()
        _notify()

    agent.event_sink = _intercept_subagent_sink
    try:
        ta = threading.Thread(target=_worker_a, daemon=True)
        tb = threading.Thread(target=_worker_b, daemon=True)
        ta.start()
        tb.start()

        last_push = 0.0
        while not (done_a.is_set() and done_b.is_set()):
            try:
                dirty.get(timeout=0.5)
                while not dirty.empty():
                    try:
                        dirty.get_nowait()
                    except queue.Empty:
                        break
            except queue.Empty:
                pass
            now = time.monotonic()
            if now - last_push >= 0.25:
                last_push = now
                yield ("dual_board", _clean_snapshot())
        ta.join(timeout=2)
        tb.join(timeout=2)
    finally:
        agent.event_sink = orig_sink

    ok_a, res_a = res_box.get("a", (False, "路径 A 未返回结果"))
    ok_b, res_b = res_box.get("b", (False, "路径 B 未返回结果"))
    yield ("dual_board", _clean_snapshot())

    # ---------- 阶段 2：单轮结构化互审（仅当两路都成功且未取消） ----------
    critique_a_on_b = ""
    critique_b_on_a = ""
    cancelled = bool(agent.cancel_event and agent.cancel_event.is_set())
    if ok_a and ok_b and not cancelled:
        with lock:
            state["stage"] = 2
            state["peer"]["active"] = True
        yield ("dual_board", _clean_snapshot())

        review_for_a = (
            f"用户原始问题：{plain}\n\n"
            f"这是另一条路径（{eng_name}）的独立调查结论：\n{res_b[:4500]}\n\n"
            f"请对照你自己的调查结果，严格做 1 轮简洁互审（260 字以内）：\n"
            f"1) 共识：哪些结论与你一致？\n"
            f"2) 质疑/遗漏：哪些结论有误、无证据支撑或遗漏了关键细节（写明依据）？"
        )
        review_for_b = (
            f"用户原始问题：{plain}\n\n"
            f"这是另一条路径（内置 Agent）的独立调查结论：\n{res_a[:4500]}\n\n"
            f"请对照你自己的调查结果，严格做 1 轮简洁互审（260 字以内）：\n"
            f"1) 共识：哪些结论与你一致？\n"
            f"2) 质疑/遗漏：哪些结论有误、无证据支撑或遗漏了关键细节（写明依据）？"
        )

        peer_done_a = threading.Event()
        peer_done_b = threading.Event()
        peer_box: dict[str, str] = {}

        def _peer_a():
            try:
                _, txt = _run_builtin_recon(agent, review_for_a)
            except Exception as exc:
                txt = f"互审异常：{exc}"
            peer_box["a"] = txt
            with lock:
                state["peer"]["a_done"] = True
                state["peer"]["a_on_b"] = txt[:600]
            peer_done_a.set()
            _notify()

        def _peer_b():
            try:
                _, txt = _collect_cli_text(
                    cli_engine_id, sid, agent, review_for_b,
                    cli_provider_id, cli_model,
                )
            except Exception as exc:
                txt = f"互审异常：{exc}"
            peer_box["b"] = txt
            with lock:
                state["peer"]["b_done"] = True
                state["peer"]["b_on_a"] = txt[:600]
            peer_done_b.set()
            _notify()

        # 互审期间同样吞掉子代理平铺 subagent 事件，避免干扰主时间线
        agent.event_sink = lambda evt: None if (isinstance(evt, dict) and evt.get("type") == "subagent") else (orig_sink(evt) if callable(orig_sink) else None)
        try:
            pa = threading.Thread(target=_peer_a, daemon=True)
            pb = threading.Thread(target=_peer_b, daemon=True)
            pa.start()
            pb.start()
            while not (peer_done_a.is_set() and peer_done_b.is_set()):
                try:
                    dirty.get(timeout=0.5)
                    while not dirty.empty():
                        try:
                            dirty.get_nowait()
                        except queue.Empty:
                            break
                except queue.Empty:
                    pass
                yield ("dual_board", _clean_snapshot())
            pa.join(timeout=2)
            pb.join(timeout=2)
        finally:
            agent.event_sink = orig_sink

        critique_a_on_b = peer_box.get("a", "")
        critique_b_on_a = peer_box.get("b", "")
    else:
        with lock:
            state["skipped_peer"] = True

    # ---------- 阶段 3：主 Agent 实证裁决并交付唯一结论 ----------
    with lock:
        state["stage"] = 3
    snap_s3 = _clean_snapshot()
    yield ("dual_board", snap_s3)

    status_a = "成功" if ok_a else "失败"
    status_b = "成功" if ok_b else "失败"
    arbiter_context = (
        f"[系统内部双路交叉会诊材料，请结合下一条用户原始提问进行实证验收并输出唯一最终结论]\n\n"
        f"【路径 A（内置 Agent）独立结论 · {status_a}】\n{res_a[:5000]}\n\n"
        f"【路径 B（{eng_name}）独立结论 · {status_b}】\n{res_b[:5000]}\n\n"
        f"【A 对 B 的互审质疑】\n{critique_a_on_b[:2000] or '（未进入互审或无质疑）'}\n\n"
        f"【B 对 A 的互审质疑】\n{critique_b_on_a[:2000] or '（未进入互审或无质疑）'}\n\n"
        f"请严格按以下要求验收并输出唯一最终结论：\n"
        f"1. 双方达成共识且有明确代码/数据证据的部分，直接整合进结论；\n"
        f"2. 对互审暴露的分歧点、存疑点，或某一路失败缺失的取证，禁止凭文字猜测——请直接调用工具回源码、数据库或网页实证拍板；\n"
        f"3. 如果用户要求的是代码修改，确认方案无误后由你统一落地修改并验证；\n"
        f"4. 最终只输出一份清晰、完整的定稿结论，并在末尾用简短的「双路交叉求证摘要」表列出：共识项、暴露并修正的分歧点及实证依据。"
    )

    # 通过 _synthetic 注入裁决材料：发给模型完整可见，但不落库、不污染用户原始气泡
    agent.history.append({
        "role": "user",
        "_synthetic": True,
        "content": arbiter_context,
    })

    for kind, payload in agent.run(plain, user_message):
        if kind == "done":
            with lock:
                state["done"] = True
            final_snap = _clean_snapshot()
            # 写入 agent.trace 供刷新/切会话回放完整双路摘要条与左右分栏详情
            try:
                if isinstance(getattr(agent, "trace", None), list):
                    agent.trace.insert(0, {"type": "dual_board", "state": final_snap, "ts": time.time()})
            except Exception:
                pass
            yield ("dual_board", final_snap)
        yield (kind, payload)
