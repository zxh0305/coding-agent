"""
文件夹路径引用附件的单元测试（cd backend && python3 -m unittest tests.test_folder_reference -v）
================================================================================================

覆盖 ZCode local_ref 同款设计的两端：
1. 名字解析（routes/workspace._handle_fs_resolve_folder）：浏览器拖拽只给名字，
   服务端在绑定工作区/主目录下找同名目录——唯一命中、多候选、黑洞目录跳过、
   非法名字拒绝、越权 sid 拒绝；
2. 消息注入（services/messages._build_user_message）：folder 附件只注入路径
   说明（不落附件区），引用失效静默跳过，纯文件夹消息不算空输入。
"""

import shutil
import tempfile
import unittest
from pathlib import Path

import db
from routes.workspace import WorkspaceRoutes, _find_dir_by_name
from services.messages import _build_user_message
from services.workspace import project_directory


class ResolveTestBase(unittest.TestCase):
    """临时库 + 临时工作区树：ws/skills、ws/docs、ws/node_modules/skills。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="folder_ref_test_")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self._orig_db_path = db.DB_PATH
        db.DB_PATH = Path(self.tmp) / "test.db"
        db.init_db()
        db.create_session("s1", 1)
        # resolve() 对齐：/var → /private/var 的 macOS 符号链接，工作区登记
        # 与路由候选都返回解析后的真实路径，断言必须同口径。
        self.ws = (Path(self.tmp) / "ws").resolve()
        for rel in ("skills/sub", "docs", "node_modules/skills", "deep/a/b/c/skills"):
            (self.ws / rel).mkdir(parents=True, exist_ok=True)
        (self.ws / "skills" / "SKILL.md").write_text("---\nname: t\n---\nhi", encoding="utf-8")
        db.set_session_workspace("s1", str(self.ws))

    def tearDown(self):
        db.DB_PATH = self._orig_db_path


class TestFindDirByName(ResolveTestBase):

    def test_finds_by_name_skips_blackholes(self):
        """同名目录全部命中，但 node_modules 里的同名目录被跳过。"""
        got = list(_find_dir_by_name(self.ws, "skills", 6, 20))
        names = sorted(str(p) for p in got)
        self.assertIn(str(self.ws / "skills"), names)
        self.assertIn(str(self.ws / "deep" / "a" / "b" / "c" / "skills"), names)
        self.assertNotIn(str(self.ws / "node_modules" / "skills"), names)

    def test_depth_limit(self):
        """max_depth=2 时深层命中不可见。"""
        got = list(_find_dir_by_name(self.ws, "skills", 2, 20))
        self.assertEqual([str(p) for p in got], [str(self.ws / "skills")])


class FakeHandler(WorkspaceRoutes):
    """只实现路由 Handler 用到的三个口子，直接单测 mixin 逻辑。"""

    def __init__(self, query, uid=1):
        self._q = query
        self.user = {"id": uid}
        self.out = None
        self.status = 200

    def _query(self):
        return self._q

    def _json(self, obj, code=200):
        self.out = obj
        self.status = code


class TestResolveFolderRoute(ResolveTestBase):

    def test_unique_hit_from_workspace(self):
        """「docs」在工作区唯一 → 直接给出绝对路径候选。"""
        h = FakeHandler({"name": ["docs"], "session_id": ["s1"]})
        h._handle_fs_resolve_folder()
        self.assertEqual(h.status, 200)
        self.assertEqual(h.out["candidates"], [str((self.ws / "docs").resolve())])

    def test_multiple_candidates_shallow_first(self):
        """「skills」在工作区有两个（黑洞里的被跳过）→ 浅的排前。"""
        h = FakeHandler({"name": ["skills"], "session_id": ["s1"]})
        h._handle_fs_resolve_folder()
        cands = h.out["candidates"]
        self.assertEqual(len(cands), 2)
        self.assertLess(cands[0].count("/"), cands[1].count("/"))
        self.assertEqual(cands[0], str((self.ws / "skills").resolve()))

    def test_unknown_name_no_candidates(self):
        """没有同名目录 → 空候选（前端据此打开目录浏览器）。"""
        h = FakeHandler({"name": ["zz_no_such_dir"], "session_id": ["s1"]})
        h._handle_fs_resolve_folder()
        self.assertEqual(h.out["candidates"], [])

    def test_workspace_hit_excludes_home(self):
        """工作区命中后不再并入主目录结果：大众名（docs）不被 home 撞车。"""
        import routes.workspace as rw
        fake_home = Path(self.tmp) / "fakehome"
        (fake_home / "docs").mkdir(parents=True)
        orig = rw._home
        rw._home = lambda: fake_home
        try:
            h = FakeHandler({"name": ["docs"], "session_id": ["s1"]})
            h._handle_fs_resolve_folder()
            self.assertEqual(h.out["candidates"], [str((self.ws / "docs").resolve())])
        finally:
            rw._home = orig

    def test_workspace_child_mismatch_falls_back_to_desktop(self):
        """绑定工作区里有同名目录但子项指纹完全不匹配 → 回落到 Desktop 精准命中真身。"""
        import routes.workspace as rw
        (self.ws / "skills" / "pptx").mkdir(parents=True, exist_ok=True)
        fake_home = Path(self.tmp) / "fakehome"
        desk_skills = fake_home / "Desktop" / "skills"
        (desk_skills / "mai-portal-db").mkdir(parents=True)
        (desk_skills / "geo-db-connect").mkdir(parents=True)
        orig = rw._home
        rw._home = lambda: fake_home
        try:
            h = FakeHandler({
                "name": ["skills"],
                "children": ["mai-portal-db,geo-db-connect"],
                "session_id": ["s1"],
            })
            h._handle_fs_resolve_folder()
            self.assertEqual(h.status, 200)
            self.assertEqual(h.out["best"], str(desk_skills.resolve()))
        finally:
            rw._home = orig

    def test_home_fallback_when_no_workspace(self):
        """没绑工作区：按主目录浅层兜底（主目录指向临时目录，不碰真 home）。"""
        import routes.workspace as rw
        fake_home = Path(self.tmp) / "fakehome"
        (fake_home / "report").mkdir(parents=True)
        orig = rw._home
        rw._home = lambda: fake_home
        try:
            db.create_session("s3", 1)
            h = FakeHandler({"name": ["report"], "session_id": ["s3"]})
            h._handle_fs_resolve_folder()
            self.assertEqual(h.out["candidates"], [str((fake_home / "report").resolve())])
        finally:
            rw._home = orig

    def test_illegal_name_rejected(self):
        for bad in ("", "..", ".", "a/b", "a\\b"):
            h = FakeHandler({"name": [bad], "session_id": ["s1"]})
            h._handle_fs_resolve_folder()
            self.assertEqual(h.status, 400, bad)

    def test_other_users_session_rejected(self):
        db.create_session("s2", 99)  # 别人的任务
        h = FakeHandler({"name": ["docs"], "session_id": ["s2"]}, uid=1)
        h._handle_fs_resolve_folder()
        self.assertEqual(h.status, 404)

    def test_session_without_workspace_falls_back_to_home(self):
        """未绑定工作区的任务：只扫主目录（浅层），不报错。"""
        db.create_session("s3", 1)
        h = FakeHandler({"name": ["zz_no_such_dir"], "session_id": ["s3"]})
        h._handle_fs_resolve_folder()
        self.assertEqual(h.status, 200)
        self.assertEqual(h.out["candidates"], [])

    def test_project_directory_registered(self):
        """工作区已登记：project_directory 能取回（resolve_folder 的根）。"""
        self.assertEqual(str(project_directory(1, "s1")), str(self.ws))


class TestFolderMessageInjection(ResolveTestBase):

    @staticmethod
    def _all_text(msg):
        """content 可能是单段字符串或 parts 列表：统一拼成一段便于断言。"""
        content = msg["content"]
        return content if isinstance(content, str) else \
            "\n".join(p["text"] for p in content if p["type"] == "text")

    def test_folder_note_injected_with_path(self):
        plain, msg = _build_user_message({"message": "看看这个", "attachments": [
            {"kind": "folder", "name": "skills", "path": str(self.ws / "skills"), "data": ""}]}, "s1")
        text = self._all_text(msg)
        self.assertIn(str(self.ws / "skills"), text)
        self.assertIn("路径引用", text)
        self.assertIn("文件工具", text)
        # 不落附件区：附件列表仍为空
        self.assertEqual(db.list_attachments("s1"), [])

    def test_stale_reference_skipped_silently(self):
        """目录已被删/移动：引用失效，静默跳过，不让消息失败。"""
        plain, msg = _build_user_message({"message": "hi", "attachments": [
            {"kind": "folder", "name": "gone", "path": str(self.ws / "deleted_dir"), "data": ""}]}, "s1")
        self.assertEqual(plain, "hi")
        self.assertEqual(self._all_text(msg), "hi")

    def test_folder_only_message_not_empty(self):
        """只附文件夹不打字：plain 走 [附件] 兜底，不算空输入。"""
        plain, msg = _build_user_message({"message": "", "attachments": [
            {"kind": "folder", "name": "skills", "path": str(self.ws / "skills"), "data": ""}]}, "s1")
        self.assertTrue(plain.startswith("[附件]"))
        self.assertIsNotNone(msg)

    def test_mixed_folder_and_file(self):
        import base64
        b64 = base64.b64encode("hello".encode()).decode()
        plain, msg = _build_user_message({"message": "", "attachments": [
            {"kind": "folder", "name": "skills", "path": str(self.ws / "skills"), "data": ""},
            {"kind": "text", "name": "note.txt", "mime": "text/plain", "data": b64}]}, "s1")
        text = self._all_text(msg)
        self.assertIn("附件文件夹", text)
        self.assertIn("附件文件：note.txt", text)
        self.assertEqual(db.list_attachments("s1")[0]["name"], "note.txt")


class TestHomeResolveRanking(ResolveTestBase):
    """没绑工作区时，主目录兜底的分层排序与子项指纹消歧。"""

    def _fake_home(self):
        import routes.workspace as rw
        fake_home = Path(self.tmp) / "fakehome"
        # 常见拖拽来源：桌面/下载各一个 skills
        (fake_home / "Desktop" / "skills").mkdir(parents=True)
        (fake_home / "Desktop" / "skills" / "geo-x").mkdir()
        (fake_home / "Desktop" / "skills" / "mai-y").mkdir()
        (fake_home / "Downloads" / "skills").mkdir(parents=True)
        # 非隐藏但空的占位目录
        (fake_home / "Doubao" / "skills").mkdir(parents=True)
        # 隐藏配置目录里的同名 skills（旧逻辑会被排到前面）
        (fake_home / ".agents" / "skills").mkdir(parents=True)
        (fake_home / ".agents" / "skills" / "orca-cli").mkdir()
        orig = rw._home
        rw._home = lambda: fake_home
        self.addCleanup(lambda: setattr(rw, "_home", orig))
        db.create_session("s9", 1)
        return fake_home

    def test_prefer_drop_dir_over_hidden_config(self):
        """无指纹：桌面/下载等可见目录排在隐藏配置目录前面，best 为空（多候选不直接附带）。"""
        fake_home = self._fake_home()
        h = FakeHandler({"name": ["skills"], "session_id": ["s9"]})
        h._handle_fs_resolve_folder()
        cands = h.out["candidates"]
        self.assertEqual(cands[0], str((fake_home / "Desktop" / "skills").resolve()))
        self.assertIn(str((fake_home / "Downloads" / "skills").resolve()), cands)
        # 隐藏配置目录排到最后
        self.assertEqual(cands[-1], str((fake_home / ".agents" / "skills").resolve()))
        self.assertIsNone(h.out["best"])

    def test_fingerprint_picks_desktop_target(self):
        """带上拖入目录子项指纹：命中最多的桌面目录被选为可信唯一命中。"""
        fake_home = self._fake_home()
        h = FakeHandler({"name": ["skills"], "session_id": ["s9"],
                          "children": ["geo-x,mai-y"]})
        h._handle_fs_resolve_folder()
        self.assertEqual(h.out["best"], str((fake_home / "Desktop" / "skills").resolve()))

    def test_fingerprint_no_match_is_not_best(self):
        """指纹在所有候选里都没命中 → 不直接附带，退回弹窗确认。"""
        self._fake_home()
        h = FakeHandler({"name": ["skills"], "session_id": ["s9"],
                         "children": ["zz-no-such-child"]})
        h._handle_fs_resolve_folder()
        self.assertIsNone(h.out["best"])

    def test_empty_dir_deprioritized_among_visible(self):
        """同属可见目录时，空目录排在有内容的目录后面。"""
        fake_home = self._fake_home()
        h = FakeHandler({"name": ["skills"], "session_id": ["s9"]})
        h._handle_fs_resolve_folder()
        cands = h.out["candidates"]
        desktop = str((fake_home / "Desktop" / "skills").resolve())
        empty = str((fake_home / "Doubao" / "skills").resolve())
        self.assertLess(cands.index(desktop), cands.index(empty))

    def test_many_other_matches_do_not_crowd_out_desktop(self):
        """主目录下有超过 20 个同名目录时，Desktop 目标不能被遍历上限提前截断。"""
        fake_home = self._fake_home()
        for i in range(25):
            d = fake_home / f"zzz_{i:02d}" / "skills"
            d.mkdir(parents=True)
        h = FakeHandler({"name": ["skills"], "session_id": ["s9"],
                          "children": ["geo-x,mai-y"]})
        h._handle_fs_resolve_folder()
        self.assertEqual(h.out["best"], str((fake_home / "Desktop" / "skills").resolve()))

    def test_find_dir_by_name_skips_symlinks(self):
        """符号链接目录不参与命中，避免循环或越界。"""
        target = Path(self.tmp) / "outside_skills"
        target.mkdir()
        link = self.ws / "linked"
        link.mkdir()
        (link / "skills").symlink_to(target)
        got = [str(p.resolve()) for p in _find_dir_by_name(self.ws, "skills", 4, 20)]
        self.assertNotIn(str(target.resolve()), got)


if __name__ == "__main__":
    unittest.main()
