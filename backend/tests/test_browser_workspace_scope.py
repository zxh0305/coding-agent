"""测试沙箱浏览器「同工作区共享登录态 + 跨工作区/跨用户严格隔离」。"""

from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import MagicMock

import browser_tools
import db


def _reset_managers():
    with browser_tools._MANAGERS_LOCK:
        browser_tools._MANAGERS.clear()


def test_same_user_same_workspace_shares_manager_and_profile(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    db.init_db()
    _reset_managers()

    u1 = db.create_user("alice", "pw-123456")["id"]
    ws_a = str(tmp_path / "proj-a")
    os.makedirs(ws_a, exist_ok=True)
    db.create_session("s-a1", u1, "A1", workspace=ws_a)
    db.create_session("s-a2", u1, "A2", workspace=ws_a)

    m1 = browser_tools.manager_for("s-a1")
    m2 = browser_tools.manager_for("s-a2")

    assert m1 is m2
    assert m1.scope == "workspace"
    assert m1.workspace_name == "proj-a"
    assert m1.sid.startswith("ws-")
    assert m1._profile_dir() == m2._profile_dir()
    assert {"s-a1", "s-a2"} <= m1._bound_sids


def test_different_workspaces_and_different_users_are_strictly_isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    db.init_db()
    _reset_managers()

    u1 = db.create_user("alice", "pw-123456")["id"]
    u2 = db.create_user("bob", "pw-123456")["id"]
    ws_a = str(tmp_path / "proj-a")
    ws_b = str(tmp_path / "proj-b")
    os.makedirs(ws_a, exist_ok=True)
    os.makedirs(ws_b, exist_ok=True)

    db.create_session("s-u1-a", u1, "U1-A", workspace=ws_a)
    db.create_session("s-u1-b", u1, "U1-B", workspace=ws_b)
    db.create_session("s-u2-a", u2, "U2-A", workspace=ws_a)
    db.create_session("s-u1-none1", u1, "U1-N1", workspace=None)
    db.create_session("s-u1-none2", u1, "U1-N2", workspace=None)

    m_u1_a = browser_tools.manager_for("s-u1-a")
    m_u1_b = browser_tools.manager_for("s-u1-b")
    m_u2_a = browser_tools.manager_for("s-u2-a")
    m_n1 = browser_tools.manager_for("s-u1-none1")
    m_n2 = browser_tools.manager_for("s-u1-none2")

    assert len({id(m_u1_a), id(m_u1_b), id(m_u2_a), id(m_n1), id(m_n2)}) == 5
    assert m_n1.scope == "session"
    assert m_n2.scope == "session"
    assert m_u1_a.sid != m_u2_a.sid


def test_close_session_keeps_workspace_shared_browser_alive(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    db.init_db()
    _reset_managers()

    u1 = db.create_user("alice", "pw-123456")["id"]
    ws_a = str(tmp_path / "proj-a")
    os.makedirs(ws_a, exist_ok=True)
    db.create_session("s-ws-1", u1, "WS1", workspace=ws_a)
    db.create_session("s-solo", u1, "SOLO", workspace=None)

    m_ws = browser_tools.manager_for("s-ws-1")
    m_solo = browser_tools.manager_for("s-solo")
    m_ws.close = MagicMock()
    m_solo.close = MagicMock()

    browser_tools.close_session("s-ws-1")
    m_ws.close.assert_not_called()
    assert "s-ws-1" not in m_ws._bound_sids

    browser_tools.close_session("s-solo")
    m_solo.close.assert_called_once()


def test_cleanup_orphan_attachments_preserves_active_workspace_profile(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    db.init_db()
    _reset_managers()

    u1 = db.create_user("alice", "pw-123456")["id"]
    ws_a = str(tmp_path / "proj-a")
    os.makedirs(ws_a, exist_ok=True)
    db.create_session("s-keep", u1, "Keep", workspace=ws_a)

    ws_key, _, _ = browser_tools.browser_scope_for("s-keep")
    profiles_root = tmp_path / "browser-profiles"
    active_ws_dir = profiles_root / ws_key
    orphan_dir = profiles_root / "ws-deadbeef00000000"
    active_ws_dir.mkdir(parents=True)
    orphan_dir.mkdir(parents=True)

    removed = db.cleanup_orphan_attachments()
    assert removed == 1
    assert active_ws_dir.is_dir()
    assert not orphan_dir.exists()
