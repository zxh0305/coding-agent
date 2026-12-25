"""Step 4 热路径原生化测试：每条原生路由与 legacy 链路逐字节 diff。

方法
----
LegacyShim 继承完整 legacy 分发链——它就是 legacy 行为本身。所以"原生 vs
legacy"的对拍不需要起两个服务：同一个请求分别

  1. 过 LegacyShim（legacy 语义基准）；
  2. 过 FastAPI TestClient（命中 server/native.py 的原生路由），

比较 status、body 字节与关键响应头。任何一条原生路由与 legacy 漂移，这里先红。

覆盖：
  * /api/sessions（列表，含 archived 参数与 state/preview 组装）；
  * /api/config（带/不带 session_id、他人 sid 窄化）；
  * /api/sessions/<sid>/turn、/messages（分页 + before_ord/around_ord 错误）；
  * /api/sessions/<sid>/artifact、/docs、/attachments（成功 + 400/404 信封）；
  * /api/sessions/<sid>/browser/shot（?n= 序号、缺图 404、大文件字节一致、?token=）；
  * /api/experiments/<rid>/download（未知 rid 的 WebError 信封）；
  * 鉴权面：无 token 401、错 token 401、他人会话 404。
"""

import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient
from starlette.datastructures import Headers

import config
import db
from server.app import create_app
from server.legacy_shim import LegacyShim

# 1×1 透明 PNG 的最小字节集（真实 PNG 头，供 shot 测试用）
PNG_1PX = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082")

TOKEN = "diff-test-token"
UID = 7
SID = "diffsess123"


class NativeDiffBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="native_diff_")
        self.addCleanup(self._tmp.cleanup)
        self._orig_db = db.DB_PATH
        self._orig_data = config.DATA_DIR
        db.DB_PATH = Path(self._tmp.name) / "test.db"
        config.DATA_DIR = Path(self._tmp.name) / "data"
        self.addCleanup(self._reset)
        db.init_db()  # 建表 + 播种（已初始化则跳过）
        with db._conn() as conn:
            conn.execute("INSERT INTO users(id, username, password_hash, created) VALUES(?,?,?,1)",
                         (UID, "diffuser", "x"))
            conn.execute("INSERT INTO auth_tokens(token, user_id, created) VALUES(?,?,1)",
                         (TOKEN, UID))
        db.create_session(SID, UID, title="diff")
        # 种子：一份文档
        docs = db.DB_PATH.parent / "docs" / SID
        docs.mkdir(parents=True, exist_ok=True)
        (docs / "note.md").write_text("# diff 文档\n正文", encoding="utf-8")
        # 种子：外置归档（read_artifact 的 realpath 白名单要求路径首段=会话 id）
        art = db.DB_PATH.parent / "artifacts" / SID
        art.mkdir(parents=True, exist_ok=True)
        (art / "m1.json").write_text('{"role": "assistant", "content": "归档全文"}', encoding="utf-8")
        # 种子：两张截图（一张大文件验证字节一致性）
        shots = config.DATA_DIR / "browser-shots" / SID
        shots.mkdir(parents=True, exist_ok=True)
        (shots / "shot-0001.png").write_bytes(PNG_1PX)
        (shots / "shot-0002.png").write_bytes(PNG_1PX + b"\x00" * (3 * 1024 * 1024))
        self.app = create_app(db_path=Path(self._tmp.name) / "v2.db")
        self.client = TestClient(self.app)

    def _reset(self):
        db.DB_PATH = self._orig_db
        config.DATA_DIR = self._orig_data

    # ---------- 对拍辅助 ----------

    def _legacy(self, method: str, path: str, token: str | None = TOKEN):
        """同一请求过 legacy 分发链（LegacyShim 即 legacy 行为基准）。"""
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        shim = LegacyShim(method, path, Headers(headers), b"")
        shim.run()
        return shim.result()

    def assert_same(self, method: str, path: str, *, token: str | None = TOKEN,
                    check_headers=("content-type",)):
        """原生路由与 legacy 的 status + body + 关键头逐项一致。"""
        l_status, l_headers, l_body = self._legacy(method, path, token)
        r = self.client.get(path, headers={"Authorization": f"Bearer {token}"} if token else {})
        self.assertEqual(r.status_code, l_status, f"status 漂移: {path}")
        self.assertEqual(r.content, l_body, f"body 字节漂移: {path}")
        lh = {k.lower(): v for k, v in l_headers}
        for h in check_headers:
            if h in lh:
                self.assertEqual(r.headers.get(h, ""), lh[h], f"{h} 漂移: {path}")
        return r


class TestJsonHotPaths(NativeDiffBase):
    def test_sessions_list(self):
        self.assert_same("GET", "/api/sessions")
        self.assert_same("GET", "/api/sessions?archived=1")

    def test_config_with_and_without_session(self):
        self.assert_same("GET", "/api/config")
        self.assert_same("GET", f"/api/config?session_id={SID}")
        self.assert_same("GET", "/api/config?session_id=othersid")

    def test_turn_snapshot(self):
        self.assert_same("GET", f"/api/sessions/{SID}/turn")

    def test_messages_pagination_and_errors(self):
        self.assert_same("GET", f"/api/sessions/{SID}/messages")
        self.assert_same("GET", f"/api/sessions/{SID}/messages?limit=5")
        self.assert_same("GET", f"/api/sessions/{SID}/messages?limit=abc")     # ValueError → 100
        self.assert_same("GET", f"/api/sessions/{SID}/messages?before_ord=x")  # 400
        self.assert_same("GET", f"/api/sessions/{SID}/messages?around_ord=x")  # 400
        self.assert_same("GET", f"/api/sessions/{SID}/messages?around_ord=3")
        self.assert_same("GET", f"/api/sessions/{SID}/messages?mid=nope")

    def test_artifact_read_and_guards(self):
        self.assert_same("GET", f"/api/sessions/{SID}/artifact?path={SID}/m1.json")
        self.assert_same("GET", f"/api/sessions/{SID}/artifact?path=../etc")   # 400 前缀校验
        self.assert_same("GET", f"/api/sessions/{SID}/artifact?path={SID}/missing.json")  # 404

    def test_docs_list_and_read(self):
        self.assert_same("GET", f"/api/sessions/{SID}/docs")
        self.assert_same("GET", f"/api/sessions/{SID}/docs?name=note.md")
        self.assert_same("GET", f"/api/sessions/{SID}/docs?name=../escape.md")  # 400/404 同款

    def test_attachments_list_and_text_read(self):
        self.assert_same("GET", f"/api/sessions/{SID}/attachments")
        self.assert_same("GET", f"/api/sessions/{SID}/attachments?name=nope.txt")  # 404
        self.assert_same("GET", f"/api/sessions/{SID}/attachments?name=a.txt&offset=x")  # 400


class TestByteDownloads(NativeDiffBase):
    def test_shot_latest_and_by_index(self):
        # 缺省取最新（shot-0002，3MB 大文件）——字节必须逐位一致
        r = self.assert_same("GET", f"/api/sessions/{SID}/browser/shot",
                             check_headers=("content-type", "cache-control"))
        self.assertEqual(len(r.content), len(PNG_1PX) + 3 * 1024 * 1024)
        self.assertEqual(r.headers["content-type"], "image/png")
        self.assert_same("GET", f"/api/sessions/{SID}/browser/shot?n=1")
        self.assert_same("GET", f"/api/sessions/{SID}/browser/shot?n=99")   # 404 截图不存在

    def test_shot_query_token_auth(self):
        # <img> 场景：无 Authorization 头，?token= 放行（legacy 同款窄口子）
        self.assert_same("GET", f"/api/sessions/{SID}/browser/shot?token={TOKEN}", token=None)
        # 错 token：两侧都 401
        self.assert_same("GET", f"/api/sessions/{SID}/browser/shot?token=wrong", token=None)

    def test_experiments_download_error_envelope(self):
        # 未知 rid：native 与 legacy 走同一 manager，WebError 信封一致
        self.assert_same("GET", "/api/experiments/norun/download?id=x")


class TestAuthAndOwnership(NativeDiffBase):
    def test_unauthorized_401_envelope(self):
        for path in ("/api/sessions", "/api/config",
                     f"/api/sessions/{SID}/messages", f"/api/sessions/{SID}/turn",
                     f"/api/sessions/{SID}/attachments"):
            self.assert_same("GET", path, token=None)

    def test_wrong_token_401(self):
        self.assert_same("GET", "/api/sessions", token="bad-token")

    def test_foreign_session_404(self):
        # 另一个用户的会话：归属 404 信封逐字节一致
        with db._conn() as conn:
            conn.execute("INSERT INTO users(id, username, password_hash, created) VALUES(?,?,?,1)",
                         (UID + 1, "other", "x"))
        db.create_session("otherseat99", UID + 1, title="other")
        self.assert_same("GET", "/api/sessions/otherseat99/messages")
        self.assert_same("GET", "/api/sessions/otherseat99/turn")
        self.assert_same("GET", "/api/sessions/otherseat99/docs")
        self.assert_same("GET", "/api/sessions/otherseat99/browser/shot")


if __name__ == "__main__":
    unittest.main()
