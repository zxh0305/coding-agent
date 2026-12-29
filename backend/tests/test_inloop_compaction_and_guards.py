"""Tests for in-loop proactive compaction, 400 overflow recovery, and periodic bash_streak guard."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from agent import Agent, BASH_STREAK_REMIND, BASH_STREAK_REPEAT, MAX_TURN_REMINDERS, _is_context_overflow_error
from llm_client import ApiHTTPError


class TestInLoopCompactionAndGuards(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.ws = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_overflow_error_detection(self):
        self.assertTrue(_is_context_overflow_error(ApiHTTPError(400, "maximum context length exceeded")))
        self.assertTrue(_is_context_overflow_error(ApiHTTPError(413, "request too large")))
        self.assertTrue(_is_context_overflow_error(RuntimeError("Anthropic API 错误：prompt is too long")))
        self.assertFalse(_is_context_overflow_error(ApiHTTPError(500, "maximum context length")))
        self.assertFalse(_is_context_overflow_error(ApiHTTPError(400, "invalid tool_choice")))
        self.assertFalse(_is_context_overflow_error(RuntimeError("connection reset")))

    def test_inloop_proactive_compaction_runs_before_next_round(self):
        (self.ws / "a.txt").write_text("hello world\n" * 50, encoding="utf-8")

        class _SeqLLM:
            def __init__(self):
                self.calls = 0

            def chat_stream(self, messages, tools=None, cancel=None):
                self.calls += 1
                if self.calls == 1:
                    yield "message", {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{
                            "id": "tc1",
                            "type": "function",
                            "function": {"name": "read_file", "arguments": json.dumps({"path": "a.txt"})},
                        }],
                    }
                else:
                    yield "message", {"role": "assistant", "content": "all done"}

        llm = _SeqLLM()
        ag = Agent(llm=llm, workspace=self.ws, context_window=4096)
        compact_calls = []

        def _fake_maybe_compact(force=False):
            compact_calls.append(force)
            if len(compact_calls) == 1:
                return {"summary": "mid-turn summary", "prompt_tokens": 500, "context": {"user": 100}}
            return None

        ag._maybe_compact = _fake_maybe_compact  # type: ignore[method-assign]
        events = list(ag.run("check a.txt"))
        compacted_events = [p for k, p in events if k == "compacted"]
        self.assertEqual(len(compacted_events), 1)
        self.assertEqual(compacted_events[0]["summary"], "mid-turn summary")
        self.assertGreaterEqual(len(compact_calls), 1)

    def test_reactive_overflow_recovery_clears_and_retries_round(self):
        (self.ws / "big.txt").write_text("x" * 6000, encoding="utf-8")

        class _OverflowOnceLLM:
            def __init__(self):
                self.calls = 0

            def chat_stream(self, messages, tools=None, cancel=None):
                self.calls += 1
                if self.calls == 1:
                    yield "message", {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{
                            "id": "tc1",
                            "type": "function",
                            "function": {"name": "read_file", "arguments": json.dumps({"path": "big.txt"})},
                        }],
                    }
                elif self.calls == 2:
                    raise ApiHTTPError(400, "prompt is too long: context_length_exceeded")
                else:
                    yield "message", {"role": "assistant", "content": "recovered after compact"}

        llm = _OverflowOnceLLM()
        ag = Agent(llm=llm, workspace=self.ws, context_window=0)
        # Seed older tool results so _clear_old_tool_results(keep_recent=2) has something to clear
        for i in range(4):
            ag.history.append({
                "role": "assistant",
                "content": "",
                "tool_calls": [{"id": f"old{i}", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}],
            })
            ag.history.append({
                "role": "tool",
                "tool_call_id": f"old{i}",
                "name": "read_file",
                "content": json.dumps({"ok": True, "result": "A" * 5000}),
            })

        # Keep _maybe_compact deterministic without extra LLM summary call
        ag._maybe_compact = lambda force=False: None  # type: ignore[method-assign]

        events = list(ag.run("summarize big.txt"))
        done = [p for k, p in events if k == "done"]
        self.assertEqual(len(done), 1)
        self.assertEqual(done[0]["answer"], "recovered after compact")
        self.assertEqual(llm.calls, 3)

    def test_periodic_bash_streak_triggers_structural_reminder_even_when_budget_exhausted(self):
        class _DummyLLM:
            pass

        ag = Agent(llm=_DummyLLM(), workspace=self.ws)
        ag._streak_sig = None
        ag._streak_count = 0
        ag._bash_only_streak = 0
        ag._file_patch_counts = {}
        ag._reminded_patch_files = set()
        ag._reminders_used = MAX_TURN_REMINDERS  # normal budget already exhausted
        ag._budget_remind_rounds = set()

        total_rounds = BASH_STREAK_REMIND + BASH_STREAK_REPEAT
        for r in range(1, total_rounds + 1):
            call = {"id": f"b{r}", "function": {"name": "run_bash", "arguments": json.dumps({"command": f"echo {r}"})}}
            ag._maybe_remind([call], round_no=r)

        synthetic = [m for m in ag.history if m.get("_synthetic")]
        # Round 5 was blocked by exhausted normal budget; Round 10 must fire as structural=True
        self.assertEqual(len(synthetic), 1)
        self.assertIn("系统强提醒", synthetic[0]["content"])
        self.assertIn(str(total_rounds), synthetic[0]["content"])


class WorkspaceBashGuardTests(unittest.TestCase):
    def test_blocks_out_of_workspace_find_scans(self):
        import code_tools

        for cmd in [
            "find / -name query.py 2>/dev/null",
            "find /Users/meta -path '*site-packages/django*' 2>/dev/null",
            "cd /tmp && find ~ -name '*.py'",
        ]:
            res = json.loads(code_tools.run_bash(cmd))
            self.assertFalse(res["ok"], f"should block: {cmd}")
            self.assertEqual(res.get("error_code"), "OUT_OF_WORKSPACE_SCAN")

    def test_blocks_external_pip_download(self):
        import code_tools

        for cmd in [
            "pip download django==4.2 --no-deps",
            "cd /tmp && /path/to/.venv/bin/python -m pip download django==4.1 -d /tmp/djdl",
            "pip3 download requests",
        ]:
            res = json.loads(code_tools.run_bash(cmd))
            self.assertFalse(res["ok"], f"should block: {cmd}")
            self.assertEqual(res.get("error_code"), "EXTERNAL_DOWNLOAD_BLOCKED")

    def test_blocks_remote_ssh_commands(self):
        import code_tools

        for cmd in [
            "ssh -o ConnectTimeout=15 maiya-aliyun 'grep -c ^BRAND_LOGO_FETCH_ENABLED /opt/maiya/app/.env'",
            "ssh -p 32122 -o ConnectTimeout=12 -o BatchMode=yes deploy@47.93.227.168 'echo OK'",
            "cd /tmp && scp ./a.txt deploy@47.93.227.168:/tmp/a.txt",
            "FOO=1 ssh host uptime",
            "timeout 20 ssh host uptime",
        ]:
            res = json.loads(code_tools.run_bash(cmd))
            self.assertFalse(res["ok"], f"should block: {cmd}")
            self.assertEqual(res.get("error_code"), "REMOTE_SSH_BLOCKED")

    def test_blocks_ssh_credential_dir_access(self):
        import code_tools

        for cmd in [
            "ls ~/.ssh/ 2>/dev/null; grep -n maiya-aliyun ~/.ssh/config 2>/dev/null | head",
            "cut -d' ' -f1 ~/.ssh/known_hosts | tr ',' '\\n' | sort -u | head -20",
            "cat $HOME/.ssh/id_rsa",
            "grep -n '^Host' /Users/meta/.ssh/config | head -20",
        ]:
            res = json.loads(code_tools.run_bash(cmd))
            self.assertFalse(res["ok"], f"should block: {cmd}")
            self.assertEqual(res.get("error_code"), "SSH_SECRET_PATH_BLOCKED")

    def test_ssh_guard_no_false_positive_on_search_commands(self):
        import code_tools

        for cmd in [
            "grep -rn 'ssh' .agents/skills/maiya-geo-pg/ | head",
            "grep -n '^Host' deploy/nginx.conf | head -20",
            "grep -n '7897\\|ProxyCommand\\|ssh_host\\|MAIYA_PG\\|ssh ' .agents/skills/maiya-geo-pg/SKILL.md",
            'grep -E "Host|ssh" deploy/app.conf',
            "echo ssh host",
            "rg -n 'sshd' backend | head",
        ]:
            self.assertIsNone(code_tools._check_workspace_bash_guard(cmd), f"should allow: {cmd}")

    def test_allows_workspace_find_and_normal_commands(self):
        import code_tools

        for cmd in [
            "find . -maxdepth 1 -name '*.py'",
            "echo ok",
        ]:
            self.assertIsNone(code_tools._check_workspace_bash_guard(cmd))

    def test_token_efficiency_limits_and_core_toolset(self):
        import code_tools
        import tools
        from tools import ToolContext

        self.assertEqual(len(tools.CODING_CORE_TOOLSET), 9)
        self.assertNotIn("browser_open", tools.CODING_CORE_TOOLSET)
        self.assertNotIn("database_query", tools.CODING_CORE_TOOLSET)

        with tempfile.TemporaryDirectory() as td:
            ws = Path(td)
            # Single file with long lines exceeding MAX_READ_CHARS
            (ws / "wide.txt").write_text("\n".join(f"line_{i}_" + ("x" * 400) for i in range(100)), encoding="utf-8")
            ctx = ToolContext(workspace=ws)
            r = json.loads(code_tools.read_file("wide.txt", limit=100, ctx=ctx))
            self.assertTrue(r["ok"])
            self.assertLess(r["shown"][1], 100)
            self.assertIn("已截断", r["result"])

            # grep truncates excessively long lines
            g = json.loads(code_tools.grep("line_0_", path="wide.txt", ctx=ctx))
            self.assertTrue(g["ok"])
            self.assertTrue(g["result"][0]["text"].endswith("..."))

    def test_transient_stream_error_retries_and_recovers(self):
        import agent as agent_mod
        from agent import Agent

        class _FlakyStreamLLM:
            def __init__(self):
                self.calls = 0

            def chat_stream(self, messages, tools=None, cancel=None, allow_thinking=True):
                self.calls += 1
                if self.calls == 1:
                    raise RuntimeError("LLM 连接中断（网络断开或读取超时）")
                yield "usage", {"prompt_tokens": 50, "completion_tokens": 10, "total_tokens": 60}
                yield "message", {"role": "assistant", "content": "recovered after stream drop"}

        orig_backoffs = agent_mod.STREAM_RETRY_BACKOFFS
        agent_mod.STREAM_RETRY_BACKOFFS = (0.01, 0.01)
        try:
            with tempfile.TemporaryDirectory() as td:
                llm = _FlakyStreamLLM()
                ag = Agent(llm=llm, workspace=Path(td))
                events = list(ag.run("hi"))
                done = [p for k, p in events if k == "done"]
                self.assertEqual(len(done), 1)
                self.assertEqual(done[0]["answer"], "recovered after stream drop")
                self.assertEqual(llm.calls, 2)
        finally:
            agent_mod.STREAM_RETRY_BACKOFFS = orig_backoffs

    def test_adaptive_thinking_disables_after_clean_readonly_round(self):
        from agent import Agent

        class _ThinkingProbeLLM:
            def __init__(self):
                self.thinking_flags = []

            def chat_stream(self, messages, tools=None, cancel=None, allow_thinking=True):
                self.thinking_flags.append(allow_thinking)
                if len(self.thinking_flags) == 1:
                    yield "usage", {"prompt_tokens": 50, "completion_tokens": 10, "total_tokens": 60}
                    yield "message", {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [{
                            "id": "tc1",
                            "type": "function",
                            "function": {"name": "read_file", "arguments": json.dumps({"path": "a.txt"})},
                        }],
                    }
                else:
                    yield "usage", {"prompt_tokens": 80, "completion_tokens": 10, "total_tokens": 90}
                    yield "message", {"role": "assistant", "content": "all done"}

        with tempfile.TemporaryDirectory() as td:
            ws = Path(td)
            (ws / "a.txt").write_text("hello\n", encoding="utf-8")
            llm = _ThinkingProbeLLM()
            ag = Agent(llm=llm, workspace=ws)
            list(ag.run("inspect a.txt"))
            # Tool loop keeps thinking consistently enabled to preserve KV Prompt Cache
            self.assertEqual(llm.thinking_flags, [True, True])

    def test_apply_patch_accepts_field_aliases_and_inline_unique_match(self):
        import code_tools
        from tools import ToolContext

        with tempfile.TemporaryDirectory() as td:
            ws = Path(td)
            (ws / "demo.py").write_text("alpha = 1\nbeta = foo(bar)\n", encoding="utf-8")
            ctx = ToolContext(workspace=ws)
            # Inline unique match (not at line start)
            r1 = json.loads(code_tools.apply_patch("demo.py", search="foo(bar)", replace="baz(bar)", ctx=ctx))
            self.assertTrue(r1["ok"], r1)
            # Field aliases old_str / new_str in edits
            r2 = json.loads(code_tools.apply_patch("demo.py", edits=[{"old_str": "alpha = 1", "new_str": "alpha = 2"}], ctx=ctx))
            self.assertTrue(r2["ok"], r2)
            self.assertEqual((ws / "demo.py").read_text(encoding="utf-8"), "alpha = 2\nbeta = baz(bar)\n")

    def test_bash_error_streak_injects_structural_reminder(self):
        from agent import Agent, BASH_ERR_STREAK_REMIND

        class _DummyLLM:
            pass

        with tempfile.TemporaryDirectory() as td:
            ag = Agent(llm=_DummyLLM(), workspace=Path(td))
            ag._streak_sig = None
            ag._streak_count = 0
            ag._bash_only_streak = 0
            ag._bash_err_streak = 0
            ag._file_patch_counts = {}
            ag._reminded_patch_files = set()
            ag._reminders_used = 99  # exhausted normal budget
            ag._budget_remind_rounds = set()

            for r in range(1, BASH_ERR_STREAK_REMIND + 1):
                call = {"id": f"e{r}", "function": {"name": "run_bash", "arguments": json.dumps({"command": f"false {r}"})}}
                ag.history.append({"role": "tool", "tool_call_id": f"e{r}", "content": json.dumps({"ok": False, "exit_code": 1})})
                ag._maybe_remind([call], round_no=r)

            synthetic = [m for m in ag.history if m.get("_synthetic")]
            self.assertEqual(len(synthetic), 1)
            self.assertIn("run_bash 报错", synthetic[0]["content"])

    def test_truncated_empty_reply_recovers_instead_of_premature_exit(self):
        from agent import Agent

        class _TruncatedThenOkLLM:
            def __init__(self):
                self.calls = 0

            def chat_stream(self, messages, tools=None, cancel=None, allow_thinking=True):
                self.calls += 1
                if self.calls == 1:
                    yield "usage", {"prompt_tokens": 100, "completion_tokens": 8000, "total_tokens": 8100}
                    yield "message", {"role": "assistant", "content": None, "_truncated": "length"}
                else:
                    yield "usage", {"prompt_tokens": 150, "completion_tokens": 20, "total_tokens": 170}
                    yield "message", {"role": "assistant", "content": "recovered from length truncation"}

        with tempfile.TemporaryDirectory() as td:
            llm = _TruncatedThenOkLLM()
            ag = Agent(llm=llm, workspace=Path(td))
            events = list(ag.run("fix bug"))
            done = [p for k, p in events if k == "done"]
            self.assertEqual(len(done), 1)
            self.assertEqual(done[0]["answer"], "recovered from length truncation")
            self.assertEqual(llm.calls, 2)

    def test_truncated_tool_args_error_recovers_with_reminder(self):
        from agent import Agent

        class _TruncatedToolLLM:
            def __init__(self):
                self.calls = 0

            def chat_stream(self, messages, tools=None, cancel=None, allow_thinking=True):
                self.calls += 1
                if self.calls == 1:
                    raise RuntimeError("LLM 输出达到 max_tokens 上限，工具调用参数未输出完：已放弃执行本轮工具调用")
                yield "usage", {"prompt_tokens": 120, "completion_tokens": 20, "total_tokens": 140}
                yield "message", {"role": "assistant", "content": "recovered after split"}

        with tempfile.TemporaryDirectory() as td:
            llm = _TruncatedToolLLM()
            ag = Agent(llm=llm, workspace=Path(td))
            events = list(ag.run("refactor"))
            done = [p for k, p in events if k == "done"]
            self.assertEqual(len(done), 1)
            self.assertEqual(done[0]["answer"], "recovered after split")
            self.assertEqual(llm.calls, 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
