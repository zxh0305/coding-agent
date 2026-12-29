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
