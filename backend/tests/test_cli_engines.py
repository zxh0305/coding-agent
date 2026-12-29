"""外部 CLI 引擎探测、系统模型注入与本地 MCP Bridge 测试。"""

import json
import subprocess
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from services import cli_engines  # noqa: E402


def test_probe_engines_reads_manifest_and_models():
    engines = cli_engines.probe_engines(force=True)
    ids = [e["id"] for e in engines]
    assert "claude" in ids
    assert "codex" in ids
    assert "gemini" in ids
    for e in engines:
        assert isinstance(e["compatible_models"], list)
        assert isinstance(e["installed"], bool)


def test_cli_env_injects_anthropic_and_openai_cleanly():
    ant_prov = {"api_format": "anthropic", "base_url": "https://example.com/code/v1", "api_key": "sk-test-ant"}
    env_c = cli_engines._cli_env("claude", ant_prov, "sid1", 1)
    assert env_c["ANTHROPIC_BASE_URL"] == "https://example.com/code"
    assert env_c["ANTHROPIC_AUTH_TOKEN"] == "sk-test-ant"
    assert env_c["AGENT_SESSION_ID"] == "sid1"

    oai_prov = {"api_format": "openai", "base_url": "https://api.deepseek.com/v1", "api_key": "sk-test-oai"}
    env_x = cli_engines._cli_env("codex", oai_prov, "sid2", 2)
    assert env_x["OPENAI_BASE_URL"] == "https://api.deepseek.com/v1"
    assert env_x["OPENAI_API_KEY"] == "sk-test-oai"


def test_mcp_bridge_stdio_handshake_and_tools_list():
    reqs = "\n".join([
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
    ]) + "\n"
    r = subprocess.run(
        [sys.executable, str(cli_engines.MCP_BRIDGE_PATH)],
        input=reqs, capture_output=True, text=True, timeout=10,
    )
    assert r.returncode == 0
    lines = [json.loads(ln) for ln in r.stdout.strip().splitlines() if ln.strip()]
    assert len(lines) == 2
    assert lines[0]["id"] == 1
    assert lines[0]["result"]["serverInfo"]["name"] == "coding-agent-bridge"
    tool_names = [t["name"] for t in lines[1]["result"]["tools"]]
    assert "coding_agent_db_connections" in tool_names
    assert "coding_agent_db_schema" in tool_names
    assert "coding_agent_db_query" in tool_names


def test_claude_command_sets_safe_effort_and_non_interactive_permissions():
    cmd = cli_engines._build_command("claude", "/usr/local/bin/claude", "hello", "deepseek-v4.1-flash", "/tmp/mcp.json", readonly=True)
    assert "--effort" in cmd
    assert cmd[cmd.index("--effort") + 1] == "high"
    assert "--permission-prompts" in cmd
    assert cmd[cmd.index("--permission-prompts") + 1] == "none"
    assert "--permission-mode" in cmd
    assert cmd[cmd.index("--permission-mode") + 1] == "plan"


def test_claude_stream_json_api_error_yields_error_not_success(monkeypatch, tmp_path):
    """回归：Claude 返回 is_error/API Error: 400 时必须判为 error，不能误判成功触发无效互审。"""
    fake_cli = tmp_path / "fake_claude.py"
    fake_cli.write_text(
        "import json, sys\n"
        "print(json.dumps({'type': 'assistant', 'error': 'invalid_request', 'message': {'content': [{'type': 'text', 'text': 'API Error: 400 bad effort'}]}}))\n"
        "print(json.dumps({'type': 'result', 'is_error': True, 'result': 'API Error: 400 bad effort'}))\n",
        encoding="utf-8",
    )

    class _DummyCtx:
        workspace = str(tmp_path)

    class _DummyAgent:
        ctx = _DummyCtx()
        cancel_event = None
        history = []

    monkeypatch.setattr(cli_engines, "get_engine", lambda eid: {
        "id": "claude", "name": "Claude Code", "installed": True,
        "path": sys.executable, "version": "test", "api_format": "anthropic", "supports_resume": False,
    })
    monkeypatch.setattr(cli_engines, "resolve_engine_provider", lambda *a, **k: (None, "deepseek-v4.1-flash"))
    monkeypatch.setattr(cli_engines, "_build_command", lambda *a, **k: [sys.executable, str(fake_cli)])
    monkeypatch.setattr(cli_engines.db, "session_owner", lambda sid: 1)

    events = list(cli_engines.run_cli_turn(
        "claude", "sid-err-test", _DummyAgent(), "test", {"role": "user", "content": "test"},
        readonly=True, append_history=False, use_resume=False,
    ))
    kinds = [k for k, _ in events]
    assert "error" in kinds
    assert "done" not in kinds
    assert "answer_delta" not in kinds


def test_dual_verify_passes_multi_turn_context_and_streams_dual_board(monkeypatch):
    """验证多轮追问会把前文摘要传给双路，并实时产出 dual_board 左右分栏快照。"""
    from services import dual_verify

    seen_prompts = []

    class _DummyCtx:
        workspace = "."

        def subagent_runner(self, tasks, allowed_tools=None):
            seen_prompts.append(("a", tasks[0]))
            return json.dumps({"ok": True, "results": [{"ok": True, "report": "A 结论：905/906 已修"}]})

    class _DummyAgent:
        ctx = _DummyCtx()
        cancel_event = None
        event_sink = None
        model_tag = ("maiya生产", "deepseek-v4.1-flash")
        trace = []
        history = [
            {"role": "user", "content": "帮我查一下 ISS-905 和 ISS-906 的修复提交"},
            {"role": "assistant", "content": "已确认 commit 07ed83fb 修复了 ISS-905 和 ISS-906。"},
        ]

        def run(self, plain, user_message):
            yield ("answer_delta", {"delta": "最终定稿：已生效"})
            yield ("done", {"answer": "最终定稿：已生效", "stopped": False})

    monkeypatch.setattr(cli_engines, "get_engine", lambda eid: {
        "id": "claude", "name": "Claude Code", "installed": True,
        "path": "/usr/local/bin/claude", "version": "2.1", "api_format": "anthropic",
    })
    monkeypatch.setattr(cli_engines, "resolve_engine_provider", lambda *a, **k: (
        {"name": "maiya生产"}, "deepseek-v4.1-flash"
    ))

    def _fake_cli_turn(eid, sid, agent, prompt, *a, **k):
        seen_prompts.append(("b", prompt))
        yield ("tool_call", {"id": "t1", "name": "Read", "arguments": '{"file_path":"src/me.ts"}'})
        yield ("tool_result", {"id": "t1", "name": "Read", "result": "ok", "error": False})
        yield ("answer_delta", {"text": "B 结论：07ed83fb 已上线"})
        yield ("done", {"usage": {"prompt_tokens": 120, "completion_tokens": 30}})

    monkeypatch.setattr(cli_engines, "run_cli_turn", _fake_cli_turn)

    ag = _DummyAgent()
    evts = list(dual_verify.run_dual_turn(
        "claude", "sid-dual-1", ag, "验证一下生产环境这两个bug修复了吗",
        {"role": "user", "content": "验证一下生产环境这两个bug修复了吗"},
    ))
    boards = [p for k, p in evts if k == "dual_board"]
    assert len(boards) >= 3
    assert boards[-1]["done"] is True
    assert boards[-1]["stage"] == 3
    assert boards[-1]["lane_a"]["status"] == "done"
    assert boards[-1]["lane_b"]["status"] == "done"
    assert boards[-1]["peer"]["active"] is True
    assert any(t.get("type") == "dual_board" for t in ag.trace)
    # 验证前文背景摘要（ISS-905 / ISS-906）确实透传给了路径 A 和路径 B
    a_first = next(p for side, p in seen_prompts if side == "a")
    b_first = next(p for side, p in seen_prompts if side == "b")
    assert "ISS-905" in a_first and "ISS-906" in a_first
    assert "ISS-905" in b_first and "ISS-906" in b_first


def test_gemini_api_format_and_auth_ready_probe(monkeypatch, tmp_path):
    """验证 Gemini CLI 协议为 gemini，且未配置鉴权时 auth_ready 为 False。"""
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_GENAI_USE_VERTEXAI", raising=False)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    engines = cli_engines.probe_engines(force=True)
    gem = next(e for e in engines if e["id"] == "gemini")
    assert gem["api_format"] == "gemini"
    assert gem["auth_ready"] is False
    assert gem["auth_hint"]


def test_make_board_state_translates_provider_id_to_name(monkeypatch):
    """验证 _make_board_state 会把 model_tag 中的 provider_id 翻译成可读名称。"""
    from services import dual_verify
    import db

    monkeypatch.setattr(db, "get_provider", lambda pid: {"id": pid, "name": "maiya生产"} if pid == "5690a6" else None)

    class _DummyAgent:
        model_tag = ("5690a6", "deepseek-v4.1-flash")

    st = dual_verify._make_board_state("b1", "Claude Code", _DummyAgent(), "maiya生产 / deepseek-v4.1-flash")
    assert st["lane_a"]["model"] == "maiya生产 / deepseek-v4.1-flash"


def test_dual_verify_failure_does_not_duplicate_error_in_thinking(monkeypatch):
    """验证某一路失败时，报错信息只在异常步骤卡展示，thinking 不重复填充。"""
    from services import dual_verify

    class _DummyCtx:
        workspace = "."

        def subagent_runner(self, tasks, allowed_tools=None):
            return json.dumps({"ok": True, "results": [{"ok": True, "report": "A ok"}]})

    class _DummyAgent:
        ctx = _DummyCtx()
        cancel_event = None
        event_sink = None
        model_tag = ("maiya生产", "deepseek-v4.1-flash")
        trace = []
        history = []

        def run(self, plain, user_message):
            yield ("done", {"answer": "降级完成", "stopped": False})

    monkeypatch.setattr(cli_engines, "get_engine", lambda eid: {
        "id": "gemini", "name": "Gemini CLI", "installed": True,
        "path": "/usr/local/bin/gemini", "version": "0.1", "api_format": "gemini",
    })
    monkeypatch.setattr(cli_engines, "resolve_engine_provider", lambda *a, **k: (None, ""))

    def _fail_cli(eid, sid, agent, prompt, *a, **k):
        yield ("error", {"message": "Gemini CLI 执行失败 (exit 41): missing auth"})

    monkeypatch.setattr(cli_engines, "run_cli_turn", _fail_cli)

    evts = list(dual_verify.run_dual_turn(
        "gemini", "sid-dual-err", _DummyAgent(), "查一下",
        {"role": "user", "content": "查一下"},
    ))
    boards = [p for k, p in evts if k == "dual_board"]
    last = boards[-1]
    assert last["skipped_peer"] is True
    assert last["lane_b"]["status"] == "error"
    assert last["lane_b"]["thinking"] == ""
    assert any("exit 41" in s.get("detail", "") for s in last["lane_b"]["steps"])


def test_run_cli_turn_records_usage_with_provider_id_and_cli_kind(monkeypatch, tmp_path):
    """验证 run_cli_turn 落账时传入 kind='cli'、provider_id=prov['id'] 和标准 usage 信封。"""
    fake_cli = tmp_path / "fake_claude_ok.py"
    fake_cli.write_text(
        "import json\n"
        "print(json.dumps({'type': 'assistant', 'message': {'content': [{'type': 'text', 'text': 'OK'}], 'usage': {'input_tokens': 123, 'output_tokens': 45, 'cache_read_input_tokens': 678}}}))\n"
        "print(json.dumps({'type': 'result', 'session_id': 's1', 'result': 'OK'}))\n",
        encoding="utf-8",
    )
    recorded = []

    class _DummyCtx:
        workspace = str(tmp_path)

    class _DummyAgent:
        ctx = _DummyCtx()
        cancel_event = None
        history = []

    monkeypatch.setattr(cli_engines, "get_engine", lambda eid: {
        "id": "claude", "name": "Claude Code", "installed": True,
        "path": sys.executable, "version": "test", "api_format": "anthropic", "supports_resume": False,
    })
    monkeypatch.setattr(cli_engines, "resolve_engine_provider", lambda *a, **k: (
        {"id": "5690a6", "name": "maiya生产", "api_format": "anthropic"}, "deepseek-v4.1-flash"
    ))
    monkeypatch.setattr(cli_engines, "_build_command", lambda *a, **k: [sys.executable, str(fake_cli)])
    monkeypatch.setattr(cli_engines.db, "session_owner", lambda sid: 1)
    monkeypatch.setattr(cli_engines.db, "record_usage", lambda sid, kind, stats, pid, model: recorded.append(
        {"sid": sid, "kind": kind, "stats": stats, "provider_id": pid, "model": model}
    ))

    evts = list(cli_engines.run_cli_turn(
        "claude", "sid-usage-test", _DummyAgent(), "hi", {"role": "user", "content": "hi"},
        readonly=True, append_history=False, use_resume=False,
    ))
    assert any(k == "done" for k, _ in evts)
    assert len(recorded) == 1
    rec = recorded[0]
    assert rec["kind"] == "cli"
    assert rec["provider_id"] == "5690a6"
    assert rec["model"] == "deepseek-v4.1-flash"
    assert rec["stats"]["usage"] == {
        "prompt_tokens": 123,
        "completion_tokens": 45,
        "prompt_cache_hit_tokens": 678,
    }


def test_cleanup_orphans_preserves_system_llm_usage(monkeypatch, tmp_path):
    """验证 cleanup_orphans 保留自进化/数据库 AI 等系统级通道用量，同时正常清理孤儿会话 turn。"""
    import db

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test_orphans.db")
    db.init_db()
    db.record_usage("__evolution__:evo_1", "evolution", {"usage": {"prompt_tokens": 10, "completion_tokens": 5}}, "p1", "m1")
    db.record_usage("__database_ai__", "database_ai", {"usage": {"prompt_tokens": 20, "completion_tokens": 8}}, "p1", "m1")
    db.record_usage("deleted_sess_1", "turn", {"usage": {"prompt_tokens": 30, "completion_tokens": 1}}, "p1", "m1")

    db.cleanup_orphans()
    with db._conn() as conn:
        kinds = sorted(r[0] for r in conn.execute("SELECT kind FROM message_usage").fetchall())
    assert kinds == ["database_ai", "evolution"]


def test_save_messages_skips_usage_when_already_recorded(monkeypatch, tmp_path):
    """验证外部 CLI 已独立归账（usage_recorded=True）时，save_messages 不再重复写入 turn 行。"""
    import db

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test_skip_dup.db")
    db.init_db()
    uid = db.create_user("dup_u", "pw")["id"]
    db.create_session("s_dup", uid)
    msg = {
        "role": "assistant",
        "content": "OK",
        "_mid": "m_cli_1",
        "_stats": {
            "elapsed_s": 1.2,
            "provider_id": "p1",
            "model": "m1",
            "usage_recorded": True,
            "usage": {"prompt_tokens": 100, "completion_tokens": 2, "prompt_cache_hit_tokens": 0},
        },
    }
    db.save_messages("s_dup", [msg], {})
    with db._conn() as conn:
        cnt = conn.execute("SELECT COUNT(*) FROM message_usage WHERE session_id='s_dup'").fetchone()[0]
    assert cnt == 0
