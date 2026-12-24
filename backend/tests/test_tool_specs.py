"""ToolSpec 统一注册表的契约测试：覆盖面、与旧标记一致、权限/调度同源。"""
import unittest

import tools
from permissions import READONLY_TOOLS, _WRITE_TOOLS
from tool_specs import TOOL_SPECS, spec_for


class ToolSpecTests(unittest.TestCase):
    def test_every_registered_tool_has_spec_and_vice_versa(self):
        names = {s["function"]["name"] for s in tools.TOOL_SCHEMAS}
        self.assertEqual(names, set(TOOL_SPECS), "TOOL_SPECS 必须与 TOOL_SCHEMAS 一一对应")

    def test_read_only_flags_match_legacy_table(self):
        for name in TOOL_SPECS:
            self.assertEqual(tools.is_read_only(name), TOOL_SPECS[name].read_only, name)

    def test_readonly_mode_and_write_sets_derive_from_specs(self):
        self.assertEqual(READONLY_TOOLS, {"read_file", "list_dir", "grep", "analyze_image",
                                          "todo_write", "create_doc"})
        self.assertEqual(_WRITE_TOOLS, {"write_file", "apply_patch"})
        for name in READONLY_TOOLS:
            self.assertEqual(spec_for(name).permission, "read")
        for name in _WRITE_TOOLS:
            self.assertEqual(spec_for(name).permission, "write")

    def test_scheduling_uses_concurrent_safe(self):
        self.assertTrue(tools.is_concurrent_safe("read_file"))
        self.assertTrue(tools.is_concurrent_safe("grep"))
        # 只读但外部调用/串行：不并行
        self.assertFalse(tools.is_concurrent_safe("analyze_image"))
        self.assertFalse(tools.is_concurrent_safe("spawn_subagent"))
        # 写操作永不并行
        self.assertFalse(tools.is_concurrent_safe("write_file"))
        self.assertFalse(tools.is_concurrent_safe("run_bash"))
        self.assertFalse(tools.is_concurrent_safe("unknown_tool"))

    def test_destructive_flags_marked(self):
        for name in ("write_file", "run_bash", "browser_click", "database_execute"):
            self.assertTrue(spec_for(name).destructive, name)
        self.assertFalse(spec_for("read_file").destructive)

    def test_unknown_tool_falls_back_to_safe_side(self):
        spec = spec_for("no_such_tool")
        self.assertFalse(spec.read_only)
        self.assertFalse(spec.concurrent_safe)
        self.assertEqual(spec.permission, "rules")


if __name__ == "__main__":
    unittest.main(verbosity=2)