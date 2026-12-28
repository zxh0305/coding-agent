"""回答里 markdown 图片（![](shots/xxx.png)）的工作区图片接口测试。

覆盖：
  1. 相对路径命中会话工作区内的图片 → 200 + 正确 content-type + 字节一致；
  2. ./ 前缀与绝对路径（工作区内）同样可用；
  3. 越界（../、工作区外的绝对路径）→ 400，绝不泄露工作区外文件；
  4. 非图片扩展名（如 .env/.txt）→ 400；
  5. 图片不存在 → 404；
  6. 鉴权：无 token 401、?token= 可用（<img> 带不了请求头）、他人会话 404。
"""

import sys
import tempfile
import unittest
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient

import config
import db
from server.app import create_app

PNG_1PX = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082")

TOKEN = "ws-image-token"
UID = 9
SID = "wsimgsess01"
OTHER_SID = "wsimgsess02"


class TestWorkspaceImage(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="ws_image_")
        self.addCleanup(self._tmp.cleanup)
        self._orig_db = db.DB_PATH
        self._orig_data = config.DATA_DIR
        db.DB_PATH = Path(self._tmp.name) / "test.db"
        config.DATA_DIR = Path(self._tmp.name) / "data"
        self.addCleanup(self._reset)
        db.init_db()
        with db._conn() as conn:
            conn.execute("INSERT INTO users(id, username, password_hash, created) VALUES(?,?,?,1)",
                         (UID, "wsimguser", "x"))
            conn.execute("INSERT INTO auth_tokens(token, user_id, created) VALUES(?,?,1)",
                         (TOKEN, UID))
        # 工作区（含 shots/ 子目录）+ 工作区外的「机密」文件
        self.ws = Path(self._tmp.name) / "ws"
        (self.ws / "shots").mkdir(parents=True, exist_ok=True)
        (self.ws / "shots" / "图.png").write_bytes(PNG_1PX)
        (self.ws / "secret.txt").write_text("TOPSECRET", encoding="utf-8")
        self.outside = Path(self._tmp.name) / "outside.png"
        self.outside.write_bytes(PNG_1PX)
        db.create_session(SID, UID, title="ws", workspace=str(self.ws))
        db.create_session(OTHER_SID, UID, title="ws2", workspace=str(self.ws))
        self.app = create_app(db_path=Path(self._tmp.name) / "v2.db")
        self.client = TestClient(self.app)

    def _reset(self):
        db.DB_PATH = self._orig_db
        config.DATA_DIR = self._orig_data

    def _get(self, sid, path, *, token=TOKEN, header_auth=True):
        url = f"/api/sessions/{sid}/workspace/image?path={quote(path)}"
        headers = {}
        if token and header_auth:
            headers["Authorization"] = f"Bearer {token}"
        elif token:
            url += f"&token={quote(token)}"
        return self.client.get(url, headers=headers)

    def test_relative_image_ok(self):
        r = self._get(SID, "shots/图.png")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers.get("content-type", "").split(";")[0], "image/png")
        self.assertEqual(r.content, PNG_1PX)

    def test_dot_slash_and_absolute_in_workspace(self):
        self.assertEqual(self._get(SID, "./shots/图.png").status_code, 200)
        self.assertEqual(self._get(SID, str(self.ws / "shots" / "图.png")).status_code, 200)

    def test_traversal_blocked(self):
        r = self._get(SID, "../outside.png")
        self.assertEqual(r.status_code, 400)
        self.assertNotIn(PNG_1PX, r.content)
        self.assertEqual(self._get(SID, str(self.outside)).status_code, 400)

    def test_non_image_rejected(self):
        r = self._get(SID, "secret.txt")
        self.assertEqual(r.status_code, 400)
        self.assertNotIn(b"TOPSECRET", r.content)

    def test_missing_image_404(self):
        self.assertEqual(self._get(SID, "shots/nope.png").status_code, 404)
        self.assertEqual(self._get(SID, "").status_code, 400)

    def test_auth(self):
        self.assertEqual(self._get(SID, "shots/图.png", token=None).status_code, 401)
        self.assertEqual(self._get(SID, "shots/图.png", token="wrong").status_code, 401)
        # <img> 带不了请求头：?token= 查询参数口子必须可用
        self.assertEqual(self._get(SID, "shots/图.png", header_auth=False).status_code, 200)
        # 他人会话 404（未知 sid 同款信封）
        self.assertEqual(self._get("nosuchsess", "shots/图.png").status_code, 404)


if __name__ == "__main__":
    unittest.main()
