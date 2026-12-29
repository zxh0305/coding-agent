"""外部 Agent CLI 引擎管理：自动探测、项目隔离安装、系统模型复用与流式执行适配
===========================================================================

设计原则：
1. 随代码走的是声明式清单 backend/cli_engines.json（绝不提交二进制），新设备启动自动探测
   PATH、~/.local/bin、/opt/homebrew/bin 与项目隔离目录 .cli-tools/node_modules/.bin/；
2. 新设备缺失某个 CLI 时静默降级，绝不影响启动与内置 Agent 正常使用，并支持一键隔离安装；
3. 模型复用：直接从系统模型中心（db.list_providers）按协议匹配供应商与模型，仅在子进程内存
   env 中注入 ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN 或 OPENAI_BASE_URL/OPENAI_API_KEY，
   密钥不落盘；
4. 工具平权：通过临时 --mcp-config 挂载 backend/mcp_bridge.py，让外部 CLI 直接访问当前会话的
   数据库工作台连接。
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

import config
import db
from services.model_resolve import _resolve_active

log = logging.getLogger("cli_engines")

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_ROOT = BACKEND_DIR.parent
MANIFEST_PATH = BACKEND_DIR / "cli_engines.json"
CLI_TOOLS_DIR = PROJECT_ROOT / ".cli-tools"
MCP_BRIDGE_PATH = BACKEND_DIR / "mcp_bridge.py"

_PROBE_LOCK = threading.Lock()
_PROBE_CACHE: list[dict] | None = None
_PROBE_AT = 0.0
_PROBE_TTL_S = 60.0

_INSTALL_LOCK = threading.Lock()
_INSTALLING: set[str] = set()


def _load_manifest() -> list[dict]:
    try:
        data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        engines = data.get("engines")
        return engines if isinstance(engines, list) else []
    except Exception as exc:
        log.warning("读取 cli_engines.json 失败: %s", exc)
        return []


def _search_dirs() -> list[Path]:
    home = Path.home()
    candidates = [
        CLI_TOOLS_DIR / "node_modules" / ".bin",
        home / ".local" / "bin",
        Path("/opt/homebrew/bin"),
        Path("/usr/local/bin"),
    ]
    for p in (os.environ.get("PATH") or "").split(os.pathsep):
        if p:
            candidates.append(Path(p))
    seen: set[str] = set()
    out: list[Path] = []
    for d in candidates:
        s = str(d)
        if s not in seen:
            seen.add(s)
            out.append(d)
    return out


def _find_binary(binary: str) -> str:
    for d in _search_dirs():
        cand = d / binary
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    found = shutil.which(binary)
    return found or ""


def _read_version(path: str, version_args: list[str]) -> str:
    try:
        r = subprocess.run(
            [path, *(version_args or ["--version"])],
            capture_output=True, text=True, timeout=4,
        )
        out = (r.stdout or r.stderr or "").strip().splitlines()
        return (out[0] if out else "")[:80]
    except Exception:
        return ""


def _compatible_models(api_format: str) -> list[dict]:
    fmt = (api_format or "").lower()
    items = []
    for p in db.list_providers():
        if not p.get("enabled"):
            continue
        pfmt = (p.get("api_format") or "openai").lower()
        if fmt and pfmt != fmt:
            continue
        for m in p.get("models") or []:
            if not m.get("enabled"):
                continue
            items.append({
                "provider_id": p["id"],
                "provider_name": p["name"],
                "api_format": pfmt,
                "model": m["name"],
            })
    return items


def _check_engine_auth(engine_id: str, compatible_models: list[dict]) -> tuple[bool, str]:
    """探测外部 CLI 是否已具备可用鉴权（避免未配 key 的 CLI 被选为默认双路引擎）。"""
    eid = (engine_id or "").lower()
    if eid == "claude":
        ok = bool(compatible_models or os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"))
        return ok, ("" if ok else "需在模型中心配置 anthropic 供应商或设置 ANTHROPIC_API_KEY")
    if eid == "codex":
        ok = bool(compatible_models or os.environ.get("OPENAI_API_KEY"))
        return ok, ("" if ok else "需在模型中心配置 openai 供应商或设置 OPENAI_API_KEY")
    if eid == "gemini":
        if os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or os.environ.get("GOOGLE_GENAI_USE_VERTEXAI"):
            return True, ""
        settings_path = Path.home() / ".gemini" / "settings.json"
        if settings_path.is_file():
            try:
                cfg = json.loads(settings_path.read_text(encoding="utf-8"))
                selected = (((cfg.get("security") or {}).get("auth") or {}).get("selectedType") or "").strip()
                if selected:
                    return True, ""
            except Exception:
                pass
        return False, "需先配置 GEMINI_API_KEY 或完成 gemini 登录"
    ok = bool(compatible_models)
    return ok, ("" if ok else "未检测到可用鉴权配置")


def probe_engines(force: bool = False) -> list[dict]:
    """探测所有声明的外部 CLI 引擎状态与兼容的系统模型列表。"""
    global _PROBE_CACHE, _PROBE_AT
    with _PROBE_LOCK:
        if not force and _PROBE_CACHE is not None and (time.time() - _PROBE_AT) < _PROBE_TTL_S:
            base = [dict(x) for x in _PROBE_CACHE]
        else:
            base = []
            for spec in _load_manifest():
                eid = str(spec.get("id") or "")
                binary = str(spec.get("binary") or eid)
                path = _find_binary(binary)
                ver = _read_version(path, spec.get("version_args") or ["--version"]) if path else ""
                base.append({
                    "id": eid,
                    "name": spec.get("name") or eid,
                    "binary": binary,
                    "api_format": spec.get("api_format") or "openai",
                    "npm_package": spec.get("npm_package") or "",
                    "supports_mcp": bool(spec.get("supports_mcp")),
                    "supports_resume": bool(spec.get("supports_resume")),
                    "description": spec.get("description") or "",
                    "installed": bool(path),
                    "path": path,
                    "version": ver,
                    "isolated": bool(path and str(CLI_TOOLS_DIR) in path),
                })
            _PROBE_CACHE = [dict(x) for x in base]
            _PROBE_AT = time.time()
    # 动态附带当前模型中心里协议匹配的供应商/模型列表与鉴权就绪态
    for item in base:
        models = _compatible_models(item["api_format"])
        item["compatible_models"] = models
        auth_ready, auth_hint = _check_engine_auth(item["id"], models)
        item["auth_ready"] = auth_ready
        item["auth_hint"] = auth_hint
        item["installing"] = item["id"] in _INSTALLING
    return base


def get_engine(engine_id: str) -> dict | None:
    for e in probe_engines(force=False):
        if e["id"] == engine_id:
            return e
    return None


def install_engine(engine_id: str) -> dict:
    """将缺失的 CLI 一键安装到项目隔离目录 .cli-tools/（不污染全局 npm）。"""
    spec = next((s for s in _load_manifest() if s.get("id") == engine_id), None)
    if not spec:
        return {"ok": False, "error": f"未知 CLI 引擎：{engine_id}"}
    pkg = str(spec.get("npm_package") or "").strip()
    if not pkg:
        return {"ok": False, "error": f"{engine_id} 未配置 npm 安装包"}
    npm_bin = _find_binary("npm")
    if not npm_bin:
        return {"ok": False, "error": "本机未找到 npm，请先安装 Node.js (>=18)"}
    with _INSTALL_LOCK:
        if engine_id in _INSTALLING:
            return {"ok": False, "error": f"{engine_id} 正在安装中，请稍候"}
        _INSTALLING.add(engine_id)
    try:
        CLI_TOOLS_DIR.mkdir(parents=True, exist_ok=True)
        r = subprocess.run(
            [npm_bin, "--prefix", str(CLI_TOOLS_DIR), "install", pkg, "--no-audit", "--no-fund"],
            capture_output=True, text=True, timeout=240,
        )
        engines = probe_engines(force=True)
        hit = next((e for e in engines if e["id"] == engine_id), None)
        if r.returncode != 0 or not (hit and hit.get("installed")):
            err = (r.stderr or r.stdout or "安装失败")[-600:]
            return {"ok": False, "error": err, "engine": hit}
        return {"ok": True, "engine": hit, "log": (r.stdout or "")[-400:]}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "安装超时（240s），请检查网络或 npm 镜像源"}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        with _INSTALL_LOCK:
            _INSTALLING.discard(engine_id)


def resolve_engine_provider(engine_id: str, sid: str | None = None,
                            provider_id: str | None = None,
                            model: str | None = None) -> tuple[dict | None, str]:
    """按 CLI 协议匹配系统模型中心已配置的供应商与模型。"""
    eng = get_engine(engine_id)
    need_fmt = (eng or {}).get("api_format", "").lower()

    # 1. 前端显式指定了 cli_provider_id / cli_model
    if provider_id:
        p = db.get_provider(str(provider_id))
        if p and p.get("enabled") and (not need_fmt or (p.get("api_format") or "openai").lower() == need_fmt):
            enabled_models = [m["name"] for m in p.get("models") or [] if m.get("enabled")]
            if enabled_models:
                chosen = model if model in enabled_models else enabled_models[0]
                return p, chosen

    # 2. 尝试当前会话激活模型（如果协议兼容）
    cur_p, cur_m = _resolve_active(sid)
    if cur_p and cur_m and (not need_fmt or (cur_p.get("api_format") or "openai").lower() == need_fmt):
        return cur_p, cur_m

    # 3. 回退到模型中心里第一个协议兼容的已启用供应商
    for p in db.list_providers():
        if not p.get("enabled"):
            continue
        if need_fmt and (p.get("api_format") or "openai").lower() != need_fmt:
            continue
        enabled_models = [m["name"] for m in p.get("models") or [] if m.get("enabled")]
        if enabled_models:
            return p, (model if model in enabled_models else enabled_models[0])

    return None, ""


def _build_mcp_config_file(sid: str, uid: int) -> str:
    """生成指向本系统 backend/mcp_bridge.py 的临时 MCP 配置文件（含会话作用域 env，不含密码）。"""
    cfg = {
        "mcpServers": {
            "coding-agent-db": {
                "command": sys.executable,
                "args": [str(MCP_BRIDGE_PATH)],
                "env": {
                    "AGENT_USER_ID": str(uid),
                    "AGENT_SESSION_ID": str(sid),
                },
            }
        }
    }
    fd, tmp_path = tempfile.mkstemp(prefix="cli-mcp-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
    return tmp_path


def _cli_env(engine_id: str, prov: dict | None, sid: str, uid: int) -> dict[str, str]:
    env = dict(os.environ)
    env["AGENT_USER_ID"] = str(uid)
    env["AGENT_SESSION_ID"] = str(sid)
    if prov:
        fmt = (prov.get("api_format") or "openai").lower()
        base_url = str(prov.get("base_url") or "").strip().rstrip("/")
        api_key = str(prov.get("api_key") or "").strip()
        if engine_id == "claude" or fmt == "anthropic":
            if base_url:
                # Claude Code 的 ANTHROPIC_BASE_URL 不带末尾 /v1（它会自动拼 /v1/messages）
                if base_url.endswith("/v1"):
                    base_url = base_url[:-3]
                env["ANTHROPIC_BASE_URL"] = base_url
            if api_key:
                env["ANTHROPIC_AUTH_TOKEN"] = api_key
                env["ANTHROPIC_API_KEY"] = api_key
        else:
            if base_url:
                env["OPENAI_BASE_URL"] = base_url
            if api_key:
                env["OPENAI_API_KEY"] = api_key
    return env


def _build_command(engine_id: str, binary_path: str, prompt: str, model: str,
                   mcp_path: str, resume_id: str = "", readonly: bool = False) -> list[str]:
    if engine_id == "claude":
        cmd = [
            binary_path, "-p", prompt,
            "--output-format", "stream-json",
            "--verbose",
            "--effort", "high",
            "--permission-prompts", "none",
            "--mcp-config", mcp_path,
        ]
        if model:
            cmd += ["--model", model]
        if resume_id:
            cmd += ["--resume", resume_id]
        if readonly:
            cmd += ["--permission-mode", "plan"]
        else:
            cmd += ["--dangerously-skip-permissions"]
        return cmd

    if engine_id == "codex":
        cmd = [binary_path, "exec", "--json", "--skip-git-repo-check"]
        if model:
            cmd += ["-m", model]
        if readonly:
            cmd += ["--sandbox", "read-only"]
        else:
            cmd += ["--full-auto"]
        cmd.append(prompt)
        return cmd

    # 通用兜底（如 gemini）
    cmd = [binary_path, "-p", prompt]
    if model:
        cmd += ["-m", model]
    return cmd


def run_cli_turn(
    engine_id: str,
    sid: str,
    agent,
    plain: str,
    user_message: dict,
    *,
    provider_id: str | None = None,
    model: str | None = None,
    readonly: bool = False,
    append_history: bool = True,
    use_resume: bool = True,
):
    """以流式生成器运行外部 CLI，产出与 Agent.run() 完全同构的 (kind, payload) 事件流。"""
    eng = get_engine(engine_id)
    if not eng or not eng.get("installed"):
        err_msg = f"外部 CLI「{engine_id}」未安装。请在输入框引擎面板点击「一键安装」，或切回「内置 Agent」。"
        yield ("error", {"message": err_msg, "retryable": False})
        return

    prov, resolved_model = resolve_engine_provider(engine_id, sid, provider_id=provider_id, model=model)
    uid = db.session_owner(sid) or 1
    ws = str(getattr(agent.ctx, "workspace", "") or PROJECT_ROOT)
    resume_key = f"cli_sid:{sid}:{engine_id}"
    resume_id = str(db.get_setting(resume_key) or "") if (use_resume and eng.get("supports_resume")) else ""

    mcp_path = _build_mcp_config_file(sid, uid)
    env = _cli_env(engine_id, prov, sid, uid)
    cmd = _build_command(engine_id, eng["path"], plain, resolved_model, mcp_path,
                         resume_id=resume_id, readonly=readonly)

    t0 = time.monotonic()
    answer_mid = uuid.uuid4().hex
    full_text_parts: list[str] = []
    stream_errors: list[str] = []
    captured_cli_sid = ""
    usage_stats: dict = {"prompt_tokens": 0, "completion_tokens": 0, "cached_tokens": 0}
    proc = None

    yield ("round", {"round": 1})
    prov_label = f"{prov['name']} / {resolved_model}" if prov else (resolved_model or "CLI 默认模型")
    yield ("reasoning_delta", {"text": f"已路由至外部引擎 {eng['name']}（{eng.get('version') or 'ready'}）· 模型：{prov_label} · 已挂载本地 MCP 数据库工作台"})

    try:
        proc = subprocess.Popen(
            cmd,
            cwd=ws,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        cancel = getattr(agent, "cancel_event", None)

        def _watch_cancel():
            while proc.poll() is None:
                if cancel is not None and cancel.is_set():
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    return
                time.sleep(0.15)

        if cancel is not None:
            threading.Thread(target=_watch_cancel, daemon=True).start()

        assert proc.stdout is not None
        for raw_line in proc.stdout:
            if cancel is not None and cancel.is_set():
                break
            line = raw_line.strip()
            if not line:
                continue
            try:
                evt = json.loads(line)
            except json.JSONDecodeError:
                # 非 JSON 输出直接作为正文流
                full_text_parts.append(line + "\n")
                yield ("answer_delta", {"mid": answer_mid, "text": line + "\n"})
                continue

            if not isinstance(evt, dict):
                continue

            # 1) Claude Code stream-json 事件适配
            etype = evt.get("type")
            if evt.get("session_id") and not captured_cli_sid:
                captured_cli_sid = str(evt["session_id"])

            if etype == "assistant":
                msg = evt.get("message") or {}
                evt_err = evt.get("error")
                for blk in msg.get("content") or []:
                    if not isinstance(blk, dict):
                        continue
                    btype = blk.get("type")
                    if btype == "thinking" and blk.get("thinking"):
                        yield ("reasoning_delta", {"text": str(blk["thinking"])})
                    elif btype == "tool_use":
                        tid = str(blk.get("id") or uuid.uuid4().hex[:8])
                        tname = str(blk.get("name") or "cli_tool")
                        targs = json.dumps(blk.get("input") or {}, ensure_ascii=False)
                        yield ("tool_call", {"id": tid, "name": tname, "arguments": targs})
                    elif btype == "text" and blk.get("text"):
                        txt = str(blk["text"])
                        if evt_err or txt.lstrip().startswith("API Error:"):
                            stream_errors.append(txt.strip())
                        else:
                            full_text_parts.append(txt)
                            yield ("answer_delta", {"mid": answer_mid, "text": txt})
                u = msg.get("usage") or {}
                if u:
                    usage_stats["prompt_tokens"] += int(u.get("input_tokens") or 0)
                    usage_stats["completion_tokens"] += int(u.get("output_tokens") or 0)
                    usage_stats["cached_tokens"] += int(u.get("cache_read_input_tokens") or 0)
            elif etype == "user":
                msg = evt.get("message") or {}
                for blk in msg.get("content") or []:
                    if isinstance(blk, dict) and blk.get("type") == "tool_result":
                        tid = str(blk.get("tool_use_id") or "")
                        content = blk.get("content")
                        out_s = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)
                        yield ("tool_result", {
                            "id": tid,
                            "name": "cli_tool",
                            "result": json.dumps({"ok": not blk.get("is_error"), "result": out_s[:4000]}, ensure_ascii=False),
                            "error": bool(blk.get("is_error")),
                        })
            elif etype == "result":
                if evt.get("session_id"):
                    captured_cli_sid = str(evt["session_id"])
                res_txt = evt.get("result")
                if evt.get("is_error"):
                    err_detail = str(res_txt or evt.get("error") or "外部 CLI 返回错误").strip()
                    stream_errors.append(err_detail)
                elif isinstance(res_txt, str) and res_txt.strip() and not full_text_parts:
                    if res_txt.lstrip().startswith("API Error:"):
                        stream_errors.append(res_txt.strip())
                    else:
                        full_text_parts.append(res_txt)
                        yield ("answer_delta", {"mid": answer_mid, "text": res_txt})
                u = evt.get("usage") or {}
                if u and not usage_stats["prompt_tokens"]:
                    usage_stats["prompt_tokens"] = int(u.get("input_tokens") or 0)
                    usage_stats["completion_tokens"] = int(u.get("output_tokens") or 0)
                    usage_stats["cached_tokens"] = int(u.get("cache_read_input_tokens") or 0)
            # 2) Codex exec --json 事件适配
            elif etype == "item.completed":
                item = evt.get("item") or {}
                itype = item.get("type")
                if itype == "reasoning" and item.get("text"):
                    yield ("reasoning_delta", {"text": str(item["text"])})
                elif itype == "command_execution":
                    cid = str(item.get("id") or uuid.uuid4().hex[:8])
                    cmd_s = str(item.get("command") or "")
                    yield ("tool_call", {"id": cid, "name": "run_bash", "arguments": json.dumps({"command": cmd_s}, ensure_ascii=False)})
                    yield ("tool_result", {
                        "id": cid,
                        "name": "run_bash",
                        "result": json.dumps({
                            "ok": int(item.get("exit_code") or 0) == 0,
                            "exit_code": int(item.get("exit_code") or 0),
                            "result": str(item.get("aggregated_output") or "")[:4000],
                        }, ensure_ascii=False),
                        "error": int(item.get("exit_code") or 0) != 0,
                    })
                elif itype == "agent_message" and item.get("text"):
                    txt = str(item["text"])
                    full_text_parts.append(txt)
                    yield ("answer_delta", {"mid": answer_mid, "text": txt})
            elif etype == "thread.started" and evt.get("thread_id"):
                captured_cli_sid = str(evt["thread_id"])

        rc = proc.wait(timeout=15)
        stderr_txt = (proc.stderr.read() if proc.stderr else "").strip()
        if captured_cli_sid and use_resume:
            db.set_setting(resume_key, captured_cli_sid)

        final_text = "".join(full_text_parts).strip()
        if (stream_errors or rc != 0) and not final_text:
            err_body = (stream_errors[-1] if stream_errors else "") or stderr_txt or "无详细错误输出"
            err_msg = f"{eng['name']} 执行失败 (exit {rc})：{err_body[-500:]}"
            yield ("error", {"message": err_msg, "retryable": True})
            return

        if not final_text:
            final_text = f"（{eng['name']} 已执行完成，但未返回文本内容）"
            yield ("answer_delta", {"mid": answer_mid, "text": final_text})

        elapsed = round(time.monotonic() - t0, 2)
        has_usage = bool(usage_stats["prompt_tokens"] or usage_stats["completion_tokens"] or usage_stats["cached_tokens"])
        recorded_usage = bool(prov and has_usage)
        std_usage = {
            "prompt_tokens": usage_stats["prompt_tokens"],
            "completion_tokens": usage_stats["completion_tokens"],
            "prompt_cache_hit_tokens": usage_stats["cached_tokens"],
        }
        if append_history:
            agent.history.append(user_message)
            agent.history.append({
                "role": "assistant",
                "content": final_text,
                "_mid": answer_mid,
                "_engine": engine_id,
                "_stats": {
                    "elapsed_s": elapsed,
                    "provider_id": str(prov.get("id") or "") if prov else "",
                    "model": resolved_model,
                    "usage_recorded": recorded_usage,
                    "usage": std_usage,
                },
            })
        if recorded_usage:
            try:
                db.record_usage(
                    sid,
                    "cli",
                    {
                        "engine": engine_id,
                        "usage": std_usage,
                    },
                    str(prov.get("id") or ""),
                    resolved_model,
                )
            except Exception:
                pass
        yield ("done", {
            "mid": answer_mid,
            "elapsed_s": elapsed,
            "usage": usage_stats,
            "stopped": bool(cancel is not None and cancel.is_set()),
            "engine": engine_id,
        })
    except Exception as exc:
        log.exception("[会话 %s] 外部 CLI %s 运行异常", sid, engine_id)
        yield ("error", {"message": f"{eng['name']} 运行异常：{exc}", "retryable": True})
    finally:
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass
        try:
            os.unlink(mcp_path)
        except OSError:
            pass
