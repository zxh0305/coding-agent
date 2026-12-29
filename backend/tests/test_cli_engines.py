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
