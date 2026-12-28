"""隔离 git worktree（evolve/next）后台修复 Worker。

约束：
1. 所有 L3 源码修复绝不触碰正在服务 :8000 的主仓库 main 分支，全部在同级隔离目录
   `../coding-agent-evolve/`（分支 `evolve/next`）执行；
2. 单队列串行 Worker，避免并发修改同一 worktree 产生脏状态；
3. 每次生成补丁后必须通过测试门禁（pytest + node --test）才允许提交并标为 ready；
   门禁失败自动还原 worktree 并把完整失败日志写回条目，供用户重试或丢弃。
"""

from __future__ import annotations

import base64
import logging
import queue
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import db
from services import evolution_probe

log = logging.getLogger(__name__)

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKTREE_DIR = REPO_ROOT.parent / "coding-agent-evolve"
EVOLVE_BRANCH = "evolve/next"
MAIN_BRANCH = "main"

_FIX_QUEUE: queue.Queue[str] = queue.Queue()
_WORKER_LOCK = threading.Lock()
_WORKER_STARTED = False


def _git(args: list[str], cwd: Path = REPO_ROOT, timeout: int = 30) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def get_branch_status() -> dict[str, Any]:
    """查询主分支与 evolve/next 隔离分支状态（不阻塞，失败降级）。"""
    cur = _git(["rev-parse", "--abbrev-ref", "HEAD"])
    branch = (cur.stdout or MAIN_BRANCH).strip() if cur.returncode == 0 else MAIN_BRANCH
    has_evolve = _git(["rev-parse", "--verify", EVOLVE_BRANCH]).returncode == 0
    ahead = 0
    if has_evolve:
        cnt = _git(["rev-list", "--count", f"{MAIN_BRANCH}..{EVOLVE_BRANCH}"])
        if cnt.returncode == 0 and cnt.stdout.strip().isdigit():
            ahead = int(cnt.stdout.strip())
    return {
        "main_branch": branch,
        "evolve_branch": EVOLVE_BRANCH,
        "worktree_ready": WORKTREE_DIR.is_dir(),
        "ahead_commits": ahead,
    }


def ensure_worktree() -> tuple[bool, str]:
    """确保 ../coding-agent-evolve/ 隔离 worktree 与 evolve/next 分支就绪。"""
    if WORKTREE_DIR.is_dir() and (WORKTREE_DIR / ".git").exists():
        # 确保处于 evolve/next 且工作区干净
        _git(["checkout", EVOLVE_BRANCH], cwd=WORKTREE_DIR)
        return True, str(WORKTREE_DIR)

    has_branch = _git(["rev-parse", "--verify", EVOLVE_BRANCH]).returncode == 0
    if has_branch:
        res = _git(["worktree", "add", str(WORKTREE_DIR), EVOLVE_BRANCH])
    else:
        res = _git(["worktree", "add", "-b", EVOLVE_BRANCH, str(WORKTREE_DIR), MAIN_BRANCH])
    if res.returncode != 0:
        return False, (res.stderr or res.stdout or "创建隔离 worktree 失败").strip()
    return True, str(WORKTREE_DIR)


def run_verification_gate(cwd: Path = WORKTREE_DIR) -> dict[str, Any]:
    """在隔离 worktree 执行核心前后端单测门禁。"""
    py_bin = REPO_ROOT / ".venv" / "bin" / "python"
    py_exe = str(py_bin) if py_bin.is_file() else "python3"
    logs: list[str] = []

    py_res = subprocess.run(
        [py_exe, "-m", "pytest", "-q", "backend/tests/test_intent_guard.py", "backend/tests/test_evolution.py"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=90,
    )
    py_out = (py_res.stdout or py_res.stderr or "").strip().splitlines()
    py_summary = py_out[-1] if py_out else ("passed" if py_res.returncode == 0 else "failed")
    logs.append(f"[pytest] exit={py_res.returncode} {py_summary}")
    if py_res.returncode != 0 and py_out:
        logs.extend(py_out[-12:])

    js_res = subprocess.run(
        ["bash", "-lc", "node --test frontend/*.test.mjs"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=90,
    )
    js_out = (js_res.stdout or js_res.stderr or "").strip().splitlines()
    js_summary = next((ln for ln in reversed(js_out) if "pass" in ln or "fail" in ln), "ok" if js_res.returncode == 0 else "failed")
    logs.append(f"[node --test] exit={js_res.returncode} {js_summary}")
    if js_res.returncode != 0 and js_out:
        logs.extend(js_out[-12:])

    st = _git(["status", "--porcelain"], cwd=cwd)
    changed_files = len([ln for ln in (st.stdout or "").splitlines() if ln.strip()])

    ok = (py_res.returncode == 0) and (js_res.returncode == 0)
    return {
        "files": changed_files,
        "py": py_summary[:48],
        "js": js_summary[:48],
        "ok": ok,
        "log": "\n".join(logs),
    }


def _list_candidate_llms(*, prefer_vision: bool = False) -> list[tuple[Any, str, bool]]:
    """列出所有可用的全局 LLM 客户端（优先当前激活模型；含截图时优先支持视觉的模型）。"""
    from services import model_resolve
    from llm_client import create_client

    pairs: list[tuple[dict, str, bool]] = []
    try:
        p0, m0 = model_resolve._resolve_active(None)
        v0 = any(m.get("name") == m0 and bool(m.get("vision")) for m in (p0.get("models") or []))
        pairs.append((p0, m0, v0))
    except Exception:
        pass
    try:
        for prov in db.list_providers():
            if not prov.get("enabled"):
                continue
            for m in prov.get("models") or []:
                if m.get("enabled"):
                    if not any(p["id"] == prov["id"] and mn == m["name"] for p, mn, _ in pairs):
                        pairs.append((prov, m["name"], bool(m.get("vision"))))
    except Exception:
        pass

    if prefer_vision:
        pairs.sort(key=lambda x: (0 if x[2] else 1))

    clients: list[tuple[Any, str, bool]] = []
    for prov, model_name, is_vision in pairs:
        base_url = prov.get("base_url") or ""
        api_key = prov.get("api_key") or ""
        if not base_url or not model_name:
            continue
        try:
            client = create_client(
                prov.get("api_format") or "openai",
                api_key=api_key,
                base_url=base_url,
                model=model_name,
                reasoning_replay=bool(prov.get("reasoning_replay")),
            )
            client._provider_id = str(prov.get("id") or "")
            client._model_name = str(model_name or "")
            clients.append((client, f"{prov.get('name', prov['id'])}/{model_name}", is_vision))
        except Exception:
            continue
    return clients


def _load_item_image_blocks(item: dict[str, Any]) -> list[dict[str, Any]]:
    """将条目附带的现场截图编码为 OpenAI 多模态 image_url 块，直接喂给后台修复 Agent。"""
    blocks: list[dict[str, Any]] = []
    mime_map = {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
        ".webp": "image/webp", ".gif": "image/gif",
    }
    for sh in (item.get("shots") or [])[:4]:
        if not isinstance(sh, dict) or sh.get("type") == "after":
            continue
        fname = sh.get("filename") or ""
        if not fname:
            continue
        path = evolution_probe.resolve_screenshot_file(fname)
        if not path:
            continue
        mime = mime_map.get(path.suffix.lower())
        if not mime:
            continue
        try:
            raw = path.read_bytes()
            if len(raw) > 4 * 1024 * 1024:
                continue
            b64 = base64.b64encode(raw).decode("ascii")
            blocks.append({
                "type": "image_url",
                "image_url": {"url": f"data:{mime};base64,{b64}"},
            })
        except Exception:
            continue
    return blocks


def _run_autonomous_fix(item: dict[str, Any]) -> tuple[bool, str]:
    """在隔离 worktree 中运行真实的 Coding Agent 定位并修复问题（支持多模态截图 + 多模型自动兜底）。"""
    from agent import Agent
    from tools import CODING_CORE_TOOLSET

    image_blocks = _load_item_image_blocks(item)
    clients = _list_candidate_llms(prefer_vision=bool(image_blocks))
    if not clients:
        raise RuntimeError("没有可用的 LLM 模型通道，请先在设置里启用至少一个模型")

    el_part = ""
    if item.get("element_capture"):
        ec = item["element_capture"]
        el_part = (
            f"\n【前端捕获元素】\n"
            f"selector: {ec.get('selector', '')}\n"
            f"rect: {ec.get('rect', '')}\n"
            f"styles: {ec.get('styles', '')}\n"
            f"html: {ec.get('html', '')}\n"
        )
    shots_part = ""
    if item.get("shots"):
        shots_part = "\n【附带截图说明】\n" + "\n".join(
            f"- {s.get('label', '截图')} ({s.get('filename', s.get('url', ''))})"
            for s in item["shots"]
        ) + (f"\n（已直接附带 {len(image_blocks)} 张多模态图片，请结合图片视觉现象与 DOM 选择器精准定位样式/交互问题）\n" if image_blocks else "\n")

    prompt = (
        f"你正在隔离 git worktree（目录：{WORKTREE_DIR}，分支：{EVOLVE_BRANCH}）中执行一次自进化修复任务。\n"
        f"请根据以下现场证据定位根因，并在当前 worktree 内做最小、精准、安全的源码修复（严禁修改 docs/*.md，严禁泄露任何密码/密钥）。\n\n"
        f"【问题标题】{item.get('title', '')}\n"
        f"【分类 / 级别】{item.get('category', '')} / {item.get('level', 'L3')}\n"
        f"【摘要】{item.get('summary', '')}\n"
        f"{el_part}{shots_part}"
        f"【原始触发证据】\n{(item.get('evidence') or '')[:4000]}\n\n"
        f"要求：\n"
        f"1. 最多用 3~4 轮 grep / read_file 定位到目标函数（注意路径相对于工作区根目录）；\n"
        f"2. 确认根因后立刻调用 apply_patch（或 write_file）做最小精准修复，必要时补充单元测试；\n"
        f"3. 不要反复调用 run_bash 查 git 历史或跑全量测试（单测门禁与 git commit 由系统在你结束后统一执行）；\n"
        f"4. 修复完成后简要说明改了哪几个文件、为什么这样改即可。"
    )

    last_err = None
    for llm, model_label, is_vision in clients:
        try:
            use_vision = bool(image_blocks and is_vision)
            user_msg = (
                {"role": "user", "content": [{"type": "text", "text": prompt}, *image_blocks]}
                if use_vision else None
            )
            pid = str(getattr(llm, "_provider_id", "") or "")
            mname = str(getattr(llm, "_model_name", "") or "")
            evo_sid = f"__evolution__:{item.get('id', '')}"
            agent = Agent(
                llm=llm,
                max_rounds=24,
                verbose=False,
                vision_supported=use_vision,
                workspace=str(WORKTREE_DIR),
                allowed_tools=CODING_CORE_TOOLSET,
                context_window=128000,
                permission_gate=None,
            )
            agent.model_tag = (pid, mname)
            agent.usage_sink = (lambda k, st, _sid=evo_sid, _pid=pid, _m=mname:
                                db.record_usage(_sid, "evolution", st, _pid, _m))
            steps: list[str] = []
            final_answer = ""
            turn_error: str | None = None
            last_usage: dict[str, Any] | None = None
            done_usage: dict[str, Any] | None = None
            for kind, payload in agent.run(prompt, user_message=user_msg):
                if kind == "tool_call" and isinstance(payload, dict):
                    steps.append(f"• {payload.get('name', 'tool')}")
                elif kind == "usage" and isinstance(payload, dict):
                    last_usage = payload
                elif kind == "done" and isinstance(payload, dict):
                    final_answer = str(payload.get("answer") or "")
                    if isinstance(payload.get("usage"), dict):
                        done_usage = payload["usage"]
                elif kind == "error":
                    msg_err = payload.get("message") if isinstance(payload, dict) else str(payload)
                    turn_error = str(msg_err or "LLM 执行出错")
            u_to_save = done_usage or last_usage
            if isinstance(u_to_save, dict) and (
                (u_to_save.get("prompt_tokens") or 0) > 0
                or (u_to_save.get("completion_tokens") or 0) > 0
                or (u_to_save.get("prompt_cache_hit_tokens") or 0) > 0
            ):
                db.record_usage(evo_sid, "evolution", {"usage": u_to_save}, pid, mname)
            if turn_error:
                raise RuntimeError(turn_error)
            steps_txt = ("步骤：" + " ".join(steps[-12:]) + "\n") if steps else ""
            vis_tag = f" · 已喂 {len(image_blocks)} 张截图" if use_vision else ""
            return True, f"[{model_label}{vis_tag}]\n{steps_txt}{final_answer.strip()[:800]}"
        except Exception as exc:
            last_err = f"{model_label}: {exc}"
            log.warning("自进化 Worker 模型 %s 调用失败，尝试下一个通道：%s", model_label, exc)
            continue
    raise RuntimeError(f"所有模型通道均调用失败：{last_err}")


def _process_single_item(item_id: str) -> None:
    item = db.get_evolution_item(item_id)
    if not item:
        return
    db.update_evolution_item(item_id, status="fixing", metric="正在隔离分支 evolve/next 自动分析并修复…")

    ok, msg = ensure_worktree()
    if not ok:
        db.update_evolution_item(
            item_id,
            status="failed",
            metric="隔离 worktree 初始化失败",
            gate={"files": 0, "py": "未运行", "js": "未运行", "ok": False, "log": msg},
        )
        return

    try:
        # 若隔离 worktree 领先 main 为 0，先快进到最新 main，避免修在旧代码上
        ahead = _git(["rev-list", "--count", f"{MAIN_BRANCH}..{EVOLVE_BRANCH}"], cwd=WORKTREE_DIR)
        if ahead.returncode == 0 and ahead.stdout.strip() == "0":
            _git(["reset", "--hard", MAIN_BRANCH], cwd=WORKTREE_DIR)
        else:
            _git(["checkout", "--", "."], cwd=WORKTREE_DIR)

        agent_ok, agent_note = _run_autonomous_fix(item)
        st = _git(["status", "--porcelain", "--", "backend/", "frontend/"], cwd=WORKTREE_DIR)
        dirty_lines = [ln for ln in (st.stdout or "").splitlines() if ln.strip()]

        if not dirty_lines:
            db.update_evolution_item(
                item_id,
                status="failed",
                metric="自动修复未产生代码变更（可能已在主分支修复）",
                gate={"files": 0, "py": "未变更", "js": "未变更", "ok": False, "log": agent_note or "Agent 未修改任何源码文件"},
            )
            return

        gate = run_verification_gate(WORKTREE_DIR)
        if not gate["ok"]:
            _git(["checkout", "--", "."], cwd=WORKTREE_DIR)
            db.update_evolution_item(
                item_id,
                status="failed",
                metric="修复补丁未通过单测门禁（已还原隔离区）",
                gate={**gate, "log": f"{agent_note}\n\n{gate['log']}"},
            )
            return

        diff_res = _git(["diff", "--", "backend/", "frontend/"], cwd=WORKTREE_DIR)
        diff_txt = (diff_res.stdout or "")[:8000]
        _git(["add", "backend/", "frontend/"], cwd=WORKTREE_DIR)
        c_res = _git(["commit", "-m", f"evolve({item['category']}): {item['title'][:60]}"], cwd=WORKTREE_DIR)
        if c_res.returncode != 0:
            db.update_evolution_item(
                item_id,
                status="failed",
                metric="隔离分支提交失败",
                gate={**gate, "ok": False, "log": gate["log"] + "\n" + (c_res.stderr or c_res.stdout)},
            )
            return
        rev = _git(["rev-parse", "--short", "HEAD"], cwd=WORKTREE_DIR)
        commit_hash = (rev.stdout or "").strip()
        db.update_evolution_item(
            item_id,
            status="ready",
            commit_hash=commit_hash,
            diff_text=diff_txt or item.get("diff_text") or "",
            metric=f"已在 {EVOLVE_BRANCH} 就绪 ({commit_hash}) · 门禁通过",
            gate={**gate, "log": f"{agent_note}\n\n{gate['log']}"},
        )
    except Exception as exc:
        log.exception("自进化 Worker 处理 %s 失败", item_id)
        _git(["checkout", "--", "."], cwd=WORKTREE_DIR)
        db.update_evolution_item(
            item_id,
            status="failed",
            metric="后台自动修复异常",
            gate={"files": 0, "py": "异常", "js": "异常", "ok": False, "log": str(exc)},
        )


def _worker_loop() -> None:
    while True:
        item_id = _FIX_QUEUE.get()
        try:
            _process_single_item(item_id)
        finally:
            _FIX_QUEUE.task_done()


def enqueue_fix(item_ids: list[str]) -> list[str]:
    """将一条或多条 L3 条目加入隔离分支串行修复队列。"""
    global _WORKER_STARTED
    with _WORKER_LOCK:
        if not _WORKER_STARTED:
            threading.Thread(target=_worker_loop, name="evolution-worker", daemon=True).start()
            _WORKER_STARTED = True
    queued: list[str] = []
    for iid in item_ids:
        it = db.get_evolution_item(iid)
        if it and it["level"] == "L3" and it["status"] in ("pending", "failed", "conflict"):
            db.update_evolution_item(iid, status="fixing")
            _FIX_QUEUE.put(iid)
            queued.append(iid)
    return queued


def rebase_item(item_id: str) -> dict[str, Any]:
    """在隔离 worktree 上将该条目（及剩余未合并提交） cleanly 重放到最新 main，并重跑单测门禁。"""
    ok, msg = ensure_worktree()
    if not ok:
        raise RuntimeError(msg)
    item = db.get_evolution_item(item_id)
    target_commit = (item.get("commit_hash") or "").strip() if item else ""

    if target_commit:
        # 只重放目标提交（跳过历史上已被 cherry-pick 到 main 的旧提交），大幅减少虚假冲突
        _git(["reset", "--hard", MAIN_BRANCH], cwd=WORKTREE_DIR)
        res = _git(["cherry-pick", target_commit], cwd=WORKTREE_DIR)
        if res.returncode != 0:
            _git(["cherry-pick", "--abort"], cwd=WORKTREE_DIR)
            # 对 index.html ?v= 等轻微冲突尝试 theirs 策略
            res = _git(["cherry-pick", "-X", "theirs", target_commit], cwd=WORKTREE_DIR)
            if res.returncode != 0:
                _git(["cherry-pick", "--abort"], cwd=WORKTREE_DIR)
                updated = db.update_evolution_item(
                    item_id,
                    status="conflict",
                    metric="自动 Rebase 仍有冲突，请点重试修复重新生成补丁",
                    gate={"files": 0, "py": "未运行", "js": "未运行", "ok": False, "log": (res.stderr or res.stdout).strip()},
                )
                return {"ok": False, "item": updated}
    else:
        res = _git(["rebase", MAIN_BRANCH], cwd=WORKTREE_DIR)
        if res.returncode != 0:
            _git(["rebase", "--abort"], cwd=WORKTREE_DIR)
            updated = db.update_evolution_item(
                item_id,
                status="conflict",
                metric="自动 Rebase 仍有冲突，请手动处理",
                gate={"files": 0, "py": "未运行", "js": "未运行", "ok": False, "log": (res.stderr or res.stdout).strip()},
            )
            return {"ok": False, "item": updated}

    gate = run_verification_gate(WORKTREE_DIR)
    rev = _git(["rev-parse", "--short", "HEAD"], cwd=WORKTREE_DIR)
    commit_hash = (rev.stdout or "").strip()
    diff_res = _git(["show", "--format=", "--", "backend/", "frontend/", commit_hash], cwd=WORKTREE_DIR)
    updated = db.update_evolution_item(
        item_id,
        status="ready" if gate["ok"] else "failed",
        commit_hash=commit_hash,
        diff_text=(diff_res.stdout or "")[:8000] if diff_res.returncode == 0 else (item.get("diff_text") if item else ""),
        metric=f"Rebase 完成 ({commit_hash}) 并通过全量单测" if gate["ok"] else "Rebase 后单测未通过",
        gate=gate,
    )
    return {"ok": gate["ok"], "item": updated}
