"""Unit tests for multi-hunk apply_patch (edits) and list_dir empty-path fallback."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import code_tools
from services.file_observations import FileObservations
from tools import ToolContext


class TestMultiHunkPatchAndListDir(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ws = Path(self.tmp.name)
        self.ctx = ToolContext(workspace=self.ws)
        self.ctx.file_observations = FileObservations()

    def tearDown(self):
        self.tmp.cleanup()

    def test_multi_hunk_edits_applied_atomically(self):
        target = self.ws / "demo.py"
        target.write_text("a = 1\nb = 2\nc = 3\nd = 4\n", encoding="utf-8")
        code_tools.read_file("demo.py", ctx=self.ctx)

        res = json.loads(code_tools.apply_patch(
            "demo.py",
            edits=[
                {"search": "a = 1", "replace": "a = 10"},
                {"search": "d = 4", "replace": "d = 40"},
            ],
            ctx=self.ctx,
        ))
        self.assertTrue(res["ok"])
        self.assertEqual(res["edits_applied"], 2)
        self.assertIn("snippet", res)
        self.assertEqual(target.read_text(encoding="utf-8"), "a = 10\nb = 2\nc = 3\nd = 40\n")

    def test_multi_hunk_failure_leaves_file_untouched(self):
        target = self.ws / "demo.py"
        original = "a = 1\nb = 2\nc = 3\n"
        target.write_text(original, encoding="utf-8")
        code_tools.read_file("demo.py", ctx=self.ctx)

        res = json.loads(code_tools.apply_patch(
            "demo.py",
            edits=[
                {"search": "a = 1", "replace": "a = 10"},
                {"search": "nonexistent = 99", "replace": "x = 1"},
            ],
            ctx=self.ctx,
        ))
        self.assertFalse(res["ok"])
        self.assertIn("第 2/2 处编辑失败", res["error"])
        self.assertEqual(target.read_text(encoding="utf-8"), original)

    def test_list_dir_empty_string_defaults_to_workspace_root(self):
        (self.ws / "hello.txt").write_text("hi", encoding="utf-8")
        res = json.loads(code_tools.list_dir("", ctx=self.ctx))
        self.assertTrue(res["ok"])
        names = [e["name"] for e in res["result"]]
        self.assertIn("hello.txt", names)

    def test_consecutive_bash_only_rounds_trigger_convergence_reminder(self):
        from agent import Agent, BASH_STREAK_REMIND

        class _DummyLLM:
            pass

        ag = Agent(llm=_DummyLLM(), workspace=self.ws)
        ag._streak_sig = None
        ag._streak_count = 0
        ag._bash_only_streak = 0
        ag._reminders_used = 0
        ag._budget_remind_rounds = set()

        for r in range(1, BASH_STREAK_REMIND + 1):
            call = {"id": f"c{r}", "function": {"name": "run_bash", "arguments": json.dumps({"command": f"echo {r}"})}}
            ag._maybe_remind([call], round_no=r)

        synthetic = [m for m in ag.history if m.get("_synthetic")]
        self.assertEqual(len(synthetic), 1)
        self.assertIn("测试文件", synthetic[0]["content"])

    def test_same_file_repeated_apply_patch_triggers_rewrite_reminder(self):
        from agent import Agent, SAME_FILE_PATCH_REMIND

        class _DummyLLM:
            pass

        ag = Agent(llm=_DummyLLM(), workspace=self.ws)
        ag._streak_sig = None
        ag._streak_count = 0
        ag._bash_only_streak = 0
        ag._file_patch_counts = {}
        ag._reminded_patch_files = set()
        ag._reminders_used = 0
        ag._budget_remind_rounds = set()

        for r in range(1, SAME_FILE_PATCH_REMIND + 2):
            call = {
                "id": f"p{r}",
                "function": {
                    "name": "apply_patch",
                    "arguments": json.dumps({"path": "wal_kv/engine.py", "search": f"a{r}", "replace": f"b{r}"}),
                },
            }
            ag._maybe_remind([call], round_no=r)

        synthetic = [m for m in ag.history if m.get("_synthetic")]
        self.assertEqual(len(synthetic), 1)
        self.assertIn("wal_kv/engine.py", synthetic[0]["content"])
        self.assertIn("write_file", synthetic[0]["content"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
