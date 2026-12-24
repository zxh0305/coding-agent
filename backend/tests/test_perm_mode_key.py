"""权限模式的设置键必须与权限闸门读取的键同口径（未绑定项目的任务也曾要一致）。"""
import unittest
from pathlib import Path

import app
import db
from services.workspace import effective_workspace_key
from tests.test_session_model import ApiTestBase


class PermModeKeyTests(ApiTestBase):
    def test_unbound_session_mode_is_read_by_gate(self):
        # s1 未绑定工作区：接口以前把模式记到空键，闸门却读默认目录的键
        _, body = self.call("POST", "/api/sessions/s1/perm_mode", {"mode": "readonly"})
        self.assertEqual(body["mode"], "readonly")
        key = effective_workspace_key("s1")
        self.assertTrue(key)
        self.assertEqual(db.get_setting(f"perm_mode:{key}"), "readonly")
        gate = app._build_permission_gate(Path(key), "s1")
        self.assertEqual(gate.mode, "readonly")
        verdict = gate.check("run_bash", {"command": "python3 -c 1"})
        self.assertEqual(verdict.verb, "ask")
        _, body = self.call("POST", "/api/sessions/s1/perm_mode", {"mode": "confirm"})
        self.assertEqual(gate.mode, "confirm")   # 闸门每次现读：切换立即生效


if __name__ == "__main__":
    unittest.main(verbosity=2)
