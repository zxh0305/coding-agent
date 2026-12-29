"""双路交叉会诊编排器：内置 Agent + 外部 CLI 并行调查 → 单轮互审 → 主 Agent 实证验收
================================================================================

流程严格遵循 3 阶段，杜绝“私下和稀泥”与死循环：
  1. 并行独立调查：路径 A（内置只读子代理）与路径 B（外部 CLI，挂载本地 MCP 数据库）
     完全隔离上下文并发取证，各自产出带证据的结论；
  2. 单轮结构化互审（严格限 1 轮）：A 挑 B 的漏检/无证据断言，B 挑 A 的漏检/无证据断言；
  3. 主 Agent 实证裁决：主窗口 Agent 拿到两份结论 + 互审分歧清单，亲自调工具核实分歧点，
     最终只向主窗口交付 1 份去伪存真的定稿结论。
"""

from __future__ import annotations

import concurrent.futures
import json
import logging
import uuid

from services import cli_engines

log = logging.getLogger("dual_verify")


def _collect_cli_text(engine_id: str, sid: str, agent, prompt: str,
                      provider_id: str | None = None, model: str | None = None) -> tuple[bool, str]:
    parts: list[str] = []
    err = ""
    for kind, payload in cli_engines.run_cli_turn(
        engine_id, sid, agent, prompt, {"role": "user", "content": prompt},
        provider_id=provider_id, model=model,
        readonly=True, append_history=False, use_resume=False,
    ):
        if kind == "answer_delta" and payload.get("text"):
            parts.append(str(payload["text"]))
        elif kind == "error":
            err = str(payload.get("message") or "外部 CLI 执行失败")
    text = "".join(parts).strip()
    if err and not text:
        return False, err
    return True, text or "（外部 CLI 未返回内容）"


def _run_builtin_recon(agent, prompt: str) -> tuple[bool, str]:
    try:
        runner = getattr(agent.ctx, "subagent_runner", None)
        if callable(runner):
            raw = runner([prompt])
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict) and parsed.get("result"):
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
    """运行双路交叉会诊并最终由主 Agent 验收交付唯一结论。"""
    eng = cli_engines.get_engine(cli_engine_id)
    if not eng or not eng.get("installed"):
        # 优雅降级：外部 CLI 不可用时，不报错阻断，直接由内置 Agent 完成
        yield ("reasoning_delta", {"text": f"外部 CLI「{cli_engine_id}」未安装，已自动降级为内置 Agent 单路执行。"})
        yield from agent.run(plain, user_message)
        return

    eng_name = eng.get("name") or cli_engine_id
    yield ("round", {"round": 1})
    yield ("reasoning_delta", {
        "text": f"已启动「双路交叉会诊」：路径 A（内置 Agent）与路径 B（{eng_name} · 已挂载本地 MCP）将并行独立取证，互审 1 轮后由主 Agent 实证裁决并交付唯一结论。"
    })

    # ---------- 阶段 1：并行独立调查 ----------
    c1_id = "dual-s1-" + uuid.uuid4().hex[:6]
    yield ("tool_call", {
        "id": c1_id,
        "name": "dual_parallel_recon",
        "arguments": json.dumps({
            "path_a": "内置 Agent（只读侦察）",
            "path_b": f"{eng_name}（MCP 平权）",
            "task": plain[:120],
        }, ensure_ascii=False),
    })

    recon_prompt = (
        f"请独立、客观、全面地调查以下问题，必须给出精确的代码路径/行号或数据库查询依据，"
        f"禁止臆测未验证的事实：\n\n{plain}"
    )

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        fut_a = pool.submit(_run_builtin_recon, agent, recon_prompt)
        fut_b = pool.submit(_collect_cli_text, cli_engine_id, sid, agent, recon_prompt,
                            cli_provider_id, cli_model)
        ok_a, res_a = fut_a.result()
        ok_b, res_b = fut_b.result()

    yield ("tool_result", {
        "id": c1_id,
        "name": "dual_parallel_recon",
        "result": json.dumps({
            "ok": ok_a or ok_b,
            "result": f"路径 A（内置 Agent）：{'完成' if ok_a else '异常'}（{len(res_a)} 字）\n"
                      f"路径 B（{eng_name}）：{'完成' if ok_b else '异常'}（{len(res_b)} 字）",
        }, ensure_ascii=False),
        "error": not (ok_a or ok_b),
    })

    # ---------- 阶段 2：单轮结构化互审（仅当两路都产出有效结论时） ----------
    critique_a_on_b = ""
    critique_b_on_a = ""
    if ok_a and ok_b and not (agent.cancel_event and agent.cancel_event.is_set()):
        c2_id = "dual-s2-" + uuid.uuid4().hex[:6]
        yield ("tool_call", {
            "id": c2_id,
            "name": "dual_peer_review",
            "arguments": json.dumps({
                "rule": "严格限 1 轮结构化互审（不私下合稿，只列共识与带证据的分歧点）"
            }, ensure_ascii=False),
        })
        review_for_a = (
            f"用户原始问题：{plain}\n\n"
            f"这是另一条路径（{eng_name}）的独立调查结论：\n{res_b[:4500]}\n\n"
            f"请对照你自己的调查结果，严格做 1 轮简洁互审（300 字以内）：\n"
            f"1) 哪些结论与你一致（共识）？\n"
            f"2) 哪些结论你认为有误、无证据支撑或遗漏了关键细节（必须写明依据）？"
        )
        review_for_b = (
            f"用户原始问题：{plain}\n\n"
            f"这是另一条路径（内置 Agent）的独立调查结论：\n{res_a[:4500]}\n\n"
            f"请对照你自己的调查结果，严格做 1 轮简洁互审（300 字以内）：\n"
            f"1) 哪些结论与你一致（共识）？\n"
            f"2) 哪些结论你认为有误、无证据支撑或遗漏了关键细节（必须写明依据）？"
        )
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            fa = pool.submit(_run_builtin_recon, agent, review_for_a)
            fb = pool.submit(_collect_cli_text, cli_engine_id, sid, agent, review_for_b,
                             cli_provider_id, cli_model)
            _, critique_a_on_b = fa.result()
            _, critique_b_on_a = fb.result()

        yield ("tool_result", {
            "id": c2_id,
            "name": "dual_peer_review",
            "result": json.dumps({
                "ok": True,
                "result": f"A 审 B 意见（{len(critique_a_on_b)} 字）| B 审 A 意见（{len(critique_b_on_a)} 字）—— 已移交主 Agent 实证裁决",
            }, ensure_ascii=False),
            "error": False,
        })

    # ---------- 阶段 3：主 Agent 实证裁决并交付唯一结论 ----------
    arbiter_prompt = (
        f"你现在是主窗口的「验收与裁决主 Agent」。用户的原始需求如下：\n"
        f"---\n{plain}\n---\n\n"
        f"系统已并行派出两条独立路径完成初步调查，并完成 1 轮互审，材料如下：\n\n"
        f"【路径 A（内置 Agent）独立结论】\n{res_a[:5000]}\n\n"
        f"【路径 B（{eng_name}）独立结论】\n{res_b[:5000]}\n\n"
        f"【A 对 B 的互审质疑】\n{critique_a_on_b[:2000] or '（无）'}\n\n"
        f"【B 对 A 的互审质疑】\n{critique_b_on_a[:2000] or '（无）'}\n\n"
        f"请严格按以下要求验收并输出唯一最终结论：\n"
        f"1. 双方达成共识且有明确代码/数据证据的部分，直接整合进结论；\n"
        f"2. 对互审暴露的**分歧点或存疑点**，禁止凭文字猜谁对——请直接调用工具（read_file / grep / database_query 等）回源码或数据库实证拍板；\n"
        f"3. 如果用户要求的是代码修改，确认方案无误后由你统一落地修改并验证；\n"
        f"4. 最终只输出**一份清晰、完整的定稿结论**，并在末尾用简短的「双路交叉求证摘要」表列出：共识项、暴露并修正的分歧点及实证依据。"
    )

    arbiter_msg = dict(user_message)
    arbiter_msg["content"] = arbiter_prompt
    yield from agent.run(arbiter_prompt, arbiter_msg)
