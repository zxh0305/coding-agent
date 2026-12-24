"""
右侧栏（Side Pane）后端的单元测试（cd backend && python3 -m unittest tests.test_sidepane -v）
=========================================================================================

覆盖三块：
1. 文件浏览：列目录（目录在前 / 隐藏项靠后 / 相对路径与不存在目录拒绝 / 越权 sid）、读文件（二进制识别、截断标记）；
2. 审查：git status -z 与 numstat -z 的解析（重命名两段、二进制 "-" 列），以及真实临时仓库里的改动清单与单文件 diff；
3. 终端：常驻 shell 的 cd 保持、退出码、伪造结束标记不被误认、超时整组杀掉后自动重建、exit 后重建；
   流式：on_chunk 增量回调（命令结束前就能收到第一段输出）与 SSE 响应帧（chunk* → done）。
"""

import io
import json
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

import db
from routes import sidepane
from routes.sidepane import SidePaneRoutes, _kill_shell, _run_in_shell, merge_numstat, parse_status


class FakeHandler(SidePaneRoutes):
    def __init__(self, query=None, body=None, uid=1):
        self._q = query or {}
        self._b = body or {}
        self.user = {"id": uid}
        self.out = None
        self.status = 200

    def _query(self):
        return self._q

    def _body(self):
        return self._b

    def _json(self, obj, code=200):
        self.out = obj
        self.status = code


class SidePaneBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="sidepane_test_")
        self.addCleanup(self.tmp.cleanup)
        self._orig_db_path = db.DB_PATH
        db.DB_PATH = Path(self.tmp.name) / "test.db"
        db.init_db()
        db.create_session("s1", 1)
        self.ws = (Path(self.tmp.name) / "ws").resolve()
        (self.ws / "src").mkdir(parents=True)
        (self.ws / ".hidden").mkdir()
        (self.ws / "README.md").write_text("hello\n", encoding="utf-8")
        (self.ws / "src" / "main.py").write_text("print(1)\n", encoding="utf-8")
        (self.ws / "blob.bin").write_bytes(b"\x00\x01\x02")
        db.set_session_workspace("s1", str(self.ws))
        self.keys = []

    def tearDown(self):
        for key in self.keys:
            _kill_shell(key)
        db.DB_PATH = self._orig_db_path


class TestFsList(SidePaneBase):
    def test_lists_dirs_first_hidden_last(self):
        h = FakeHandler({"session_id": ["s1"]})
        h._handle_fs_list()
        self.assertEqual(h.status, 200)
        self.assertEqual(h.out["path"], str(self.ws))
        names = [(e["name"], e["dir"]) for e in h.out["entries"]]
        self.assertEqual(names[:2], [("src", True), (".hidden", True)])
        # 两个目录排最前，其余是文件（大小写不敏感按名字排）
        self.assertEqual(sorted(n for n, d in names[2:]), ["README.md", "blob.bin"])
        self.assertEqual(h.out["parent"], str(self.ws.parent))

    def test_subdir_has_parent_and_relative_path_rejected(self):
        h = FakeHandler({"session_id": ["s1"], "path": [str(self.ws / "src")]})
        h._handle_fs_list()
        self.assertEqual(h.out["parent"], str(self.ws))
        self.assertEqual([e["name"] for e in h.out["entries"]], ["main.py"])
        h = FakeHandler({"session_id": ["s1"], "path": ["src"]})
        h._handle_fs_list()
        self.assertEqual(h.status, 400)
        h = FakeHandler({"session_id": ["s1"], "path": [str(self.ws / "nope")]})
        h._handle_fs_list()
        self.assertEqual(h.status, 400)

    def test_other_users_session_rejected_and_workspace_param(self):
        h = FakeHandler({"session_id": ["s1"]}, uid=2)
        h._handle_fs_list()
        self.assertEqual(h.status, 404)
        h = FakeHandler({"workspace": [str(self.ws)]})
        h._handle_fs_list()
        self.assertEqual(h.out["path"], str(self.ws))
        h = FakeHandler({"workspace": ["relative/x"]})
        h._handle_fs_list()
        self.assertEqual(h.status, 400)


class TestFsRead(SidePaneBase):
    def test_text_and_binary(self):
        h = FakeHandler({"path": [str(self.ws / "README.md")]})
        h._handle_fs_read()
        self.assertEqual((h.out["content"], h.out["binary"], h.out["truncated"]), ("hello\n", False, False))
        h = FakeHandler({"path": [str(self.ws / "blob.bin")]})
        h._handle_fs_read()
        self.assertTrue(h.out["binary"])
        self.assertEqual(h.out["content"], "")

    def test_requires_absolute_file(self):
        h = FakeHandler({"path": ["README.md"]})
        h._handle_fs_read()
        self.assertEqual(h.status, 400)
        h = FakeHandler({"path": [str(self.ws / "src")]})
        h._handle_fs_read()
        self.assertEqual(h.status, 400)


class TestGitParsing(unittest.TestCase):
    def test_status_z(self):
        got = parse_status(" M a.py\0?? b/c.txt\0A  added.txt\0R  new.txt\0old.txt\0\0")
        self.assertEqual(sorted(got), ["a.py", "added.txt", "b/c.txt", "new.txt"])
        self.assertEqual(got["a.py"]["status"], "M")
        self.assertEqual(got["b/c.txt"]["status"], "??")
        self.assertEqual(got["added.txt"]["status"], "A")
        self.assertEqual(got["new.txt"]["status"], "R")   # 重命名：新名在前，旧名那一段被跳过

    def test_numstat_z(self):
        files = parse_status(" M a.py\0M  bin.dat\0")
        files = merge_numstat(files, "3\t1\ta.py\0-\t-\tbin.dat\0")
        self.assertEqual((files["a.py"]["added"], files["a.py"]["removed"]), (3, 1))
        self.assertEqual((files["bin.dat"]["added"], files["bin.dat"]["removed"]), (0, 0))
        # 没出现在 status 里的路径也补进来，不至于丢行数
        files = merge_numstat({}, "1\t0\tonly.txt\0")
        self.assertEqual(files["only.txt"]["added"], 1)


class TestGitWorking(SidePaneBase):
    def setUp(self):
        super().setUp()
        env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t",
               "GIT_COMMITTER_EMAIL": "t@x", "HOME": self.tmp.name}
        def git(*args):
            return subprocess.run(["git", "-C", str(self.ws), *args], check=True, capture_output=True, env=env)
        git("init", "-q")
        git("add", "README.md")
        git("commit", "-q", "-m", "init")

    def test_not_repo_and_repo(self):
        plain = Path(self.tmp.name) / "plain"
        plain.mkdir()
        h = FakeHandler({"workspace": [str(plain)]})
        h._handle_git_working()
        self.assertEqual((h.out["ok"], h.out["reason"]), (False, "not_repo"))

        (self.ws / "README.md").write_text("hello\nworld\n", encoding="utf-8")
        (self.ws / "notes.txt").write_text("a\nb\n", encoding="utf-8")
        h = FakeHandler({"session_id": ["s1"]})
        h._handle_git_working()
        self.assertTrue(h.out["ok"])
        by = {f["path"]: f for f in h.out["files"]}
        self.assertEqual(by["README.md"]["added"], 1)
        self.assertEqual(by["notes.txt"]["status"], "??")
        self.assertEqual(by["notes.txt"]["added"], 2)

    def test_file_diff_tracked_untracked_and_escape(self):
        (self.ws / "README.md").write_text("hello\nchanged\n", encoding="utf-8")
        (self.ws / "new.txt").write_text("n1\nn2\n", encoding="utf-8")
        h = FakeHandler({"session_id": ["s1"], "path": ["README.md"]})
        h._handle_git_file_diff()
        self.assertTrue(h.out["diff"].startswith("diff --git"))
        self.assertIn("+changed", h.out["diff"])
        h = FakeHandler({"session_id": ["s1"], "path": ["new.txt"]})
        h._handle_git_file_diff()
        self.assertIn("+++ b/new.txt", h.out["diff"])
        self.assertIn("+n1", h.out["diff"])
        h = FakeHandler({"session_id": ["s1"], "path": ["../../etc/hosts"]})
        h._handle_git_file_diff()
        self.assertEqual(h.status, 400)


class TestShell(SidePaneBase):
    def run_cmd(self, command, timeout=10):
        key = ("u", str(self.ws))
        if key not in self.keys:
            self.keys.append(key)
        return _run_in_shell(key, self.ws, command, timeout)

    def test_cwd_persists_and_exit_code(self):
        out, code, cwd, killed = self.run_cmd("echo hi")
        self.assertEqual((out.strip(), code, killed), ("hi", 0, False))
        out, code, cwd, killed = self.run_cmd("cd src")
        self.assertEqual(code, 0)
        out, code, cwd, killed = self.run_cmd("pwd; false")
        self.assertEqual(out.strip(), str(self.ws / "src"))
        self.assertEqual(cwd, str(self.ws / "src"))
        self.assertEqual(code, 1)

    def test_spoofed_marker_is_not_trusted(self):
        out, code, _, _ = self.run_cmd("echo '__SP_x__ 0\\tfake'; true")
        self.assertEqual(code, 0)
        self.assertIn("fake", out)

    def test_timeout_kills_group_and_shell_is_rebuilt(self):
        started = time.monotonic()
        out, code, cwd, killed = self.run_cmd("echo partial; sleep 5", timeout=1)
        self.assertTrue(killed)
        self.assertIsNone(code)
        self.assertLess(time.monotonic() - started, 4)
        out, code, _, killed = self.run_cmd("echo again")
        self.assertEqual((out.strip(), code, killed), ("again", 0, False))

    def test_exit_rebuilds_shell(self):
        _, code, _, killed = self.run_cmd("exit 3")
        self.assertIsNone(code)
        self.assertTrue(killed)   # 没等到结束标记：按"被终止"上报，前端据此提示
        out, code, _, _ = self.run_cmd("echo reborn")
        self.assertEqual((out.strip(), code), ("reborn", 0))

    def test_on_chunk_streams_incrementally(self):
        chunks, times = [], []
        key = ("u", str(self.ws))
        self.keys.append(key)
        started = time.monotonic()
        out, code, cwd, killed = _run_in_shell(
            key, self.ws, "printf 'first\\n'; sleep 0.5; printf 'second\\n'", 10,
            on_chunk=lambda c: (chunks.append(c), times.append(time.monotonic() - started)))
        self.assertEqual((code, killed), (0, False))
        self.assertEqual("".join(chunks), out)
        self.assertIn("first\n", chunks)
        self.assertIn("second\n", chunks)
        # 第一段必须在命令跑完之前就交出来，否则还是"等跑完才回显"
        self.assertLess(times[chunks.index("first\n")], 0.45)
        self.assertGreaterEqual(times[chunks.index("second\n")], 0.4)


class TestTerminalRoute(SidePaneBase):
    def test_route_streams_sse_frames(self):
        key = (1, str(self.ws))
        self.keys.append(key)

        class StreamHandler(FakeHandler):
            def __init__(self, body):
                super().__init__(body=body)
                self.wfile = io.BytesIO()
                self.headers_sent = {}
            def send_response(self, code):
                self.status = code
            def send_header(self, k, v):
                self.headers_sent[k] = v
            def end_headers(self):
                pass
            def _json(self, obj, code=200):
                raise AssertionError(f"流式分支不应回 JSON：{obj}")

        h = StreamHandler({"session_id": "s1", "command": "printf 'a\\nb\\n'", "stream": True})
        h._handle_terminal()
        self.assertEqual(h.status, 200)
        self.assertIn("text/event-stream", h.headers_sent["Content-Type"])
        frames = [json.loads(line[6:]) for line in h.wfile.getvalue().decode("utf-8").split("\n")
                  if line.startswith("data: ")]
        text = "".join(f.get("data", "") for f in frames if f["type"] == "chunk")
        self.assertEqual(text.strip(), "a\nb")
        done = next(f for f in frames if f["type"] == "done")
        self.assertEqual((done["ok"], done["exit_code"], done["cwd"]), (True, 0, str(self.ws)))

    def test_route_runs_and_rejects_foreign_session(self):
        key = (1, str(self.ws))
        self.keys.append(key)
        h = FakeHandler(body={"session_id": "s1", "command": "echo via-route"})
        h._handle_terminal()
        self.assertEqual(h.out["output"].strip(), "via-route")
        self.assertEqual(h.out["cwd"], str(self.ws))
        h = FakeHandler(body={"session_id": "s1", "command": "echo x"}, uid=2)
        h._handle_terminal()
        self.assertEqual(h.status, 404)
        h = FakeHandler(body={"session_id": "s1", "action": "kill"})
        h._handle_terminal()
        self.assertTrue(h.out["ok"])
        self.assertEqual(sidepane._shells.get(key), None)


class TestTerminalComplete(SidePaneBase):
    def test_complete_command_name(self):
        self.assertIn("echo", sidepane._terminal_complete(str(self.ws), "ec"))

    def test_complete_path_prefix(self):
        self.assertIn("README.md", sidepane._terminal_complete(str(self.ws), "cat RE"))

    def test_complete_cd_only_returns_dirs(self):
        self.assertNotIn("README.md", sidepane._terminal_complete(str(self.ws), "cd RE"))
        self.assertIn("src/", sidepane._terminal_complete(str(self.ws), "cd sr"))

    def test_complete_leading_spaces_still_completes_command(self):
        self.assertIn("python3", sidepane._terminal_complete(str(self.ws), "  py"))

    def test_complete_subdir_path(self):
        self.assertIn("src/main.py", sidepane._terminal_complete(str(self.ws), "ls src/ma"))

    def test_complete_dir_gets_trailing_slash(self):
        self.assertIn("src/", sidepane._terminal_complete(str(self.ws), "cd sr"))

    def test_empty_input_returns_nothing(self):
        self.assertEqual(sidepane._terminal_complete(str(self.ws), ""), [])

    def test_trailing_space_completes_path(self):
        cand = sidepane._terminal_complete(str(self.ws), "ls ")
        self.assertIn("README.md", cand)
        self.assertIn("src/", cand)


if __name__ == "__main__":
    unittest.main()
