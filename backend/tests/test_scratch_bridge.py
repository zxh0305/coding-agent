"""测试会话级临时暂存区 .scratch/ 桥接与 $AGENT_SCRATCH 注入（绝不污染用户工作区）。"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import code_tools
import db
from permissions import ALLOW, DENY, PermissionGate
from system_prompt import build_system_prompt
from tools import ToolContext


def _ctx_with_scratch(ws: Path, sid: str) -> ToolContext:
    ctx = ToolContext(workspace=ws, session_id=sid)
    ctx.bridge_roots = lambda: {
        code_tools.BRIDGE_SCRATCH: db.session_scratch_dir(sid).resolve(),
    }
    return ctx


def test_scratch_write_read_patch_and_run_bash_without_polluting_workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "data" / "test.db")
    db.init_db()
    ws = tmp_path / "user-repo"
    ws.mkdir()

    ctx = _ctx_with_scratch(ws, "sid-smoke-1")
    res_w = json.loads(code_tools.write_file(".scratch/smoke.py", "print('HELLO_SCRATCH_1')\n", ctx=ctx))
    assert res_w["ok"] is True

    # 用户源码目录必须一尘不染
    assert list(ws.iterdir()) == []
    physical = db.session_scratch_dir("sid-smoke-1") / "smoke.py"
    assert physical.is_file()

    # read_file / list_dir / grep / apply_patch 均可达
    res_r = json.loads(code_tools.read_file(".scratch/smoke.py", ctx=ctx))
    assert res_r["ok"] is True and "HELLO_SCRATCH_1" in res_r["result"]

    res_ls = json.loads(code_tools.list_dir(".scratch", ctx=ctx))
    assert res_ls["ok"] is True and any(e["name"] == "smoke.py" for e in res_ls["result"])

    res_p = json.loads(code_tools.apply_patch(
        ".scratch/smoke.py", search="HELLO_SCRATCH_1", replace="HELLO_SCRATCH_2", ctx=ctx
    ))
    assert res_p["ok"] is True

    # run_bash 自动注入 $AGENT_SCRATCH，从工作区 cwd 直接运行暂存脚本
    py = sys.executable
    res_b = json.loads(code_tools.run_bash(f'"{py}" "$AGENT_SCRATCH/smoke.py"', ctx=ctx))
    assert res_b["ok"] is True
    assert "HELLO_SCRATCH_2" in res_b["result"]
    assert list(ws.iterdir()) == []


def test_scratch_permission_gate_allows_inside_and_blocks_traversal(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "data" / "test.db")
    db.init_db()
    ws = tmp_path / "user-repo"
    ws.mkdir()

    gate = PermissionGate(
        workspace=ws,
        bridge_roots_loader=lambda: {
            code_tools.BRIDGE_SCRATCH: db.session_scratch_dir("sid-perm").resolve(),
        },
    )
    ok_v = gate.check("write_file", {"path": ".scratch/probe.py", "content": "x=1"})
    assert ok_v.verb == ALLOW

    bad_v = gate.check("write_file", {"path": ".scratch/../../escape.py", "content": "x=1"})
    assert bad_v.verb == DENY


def test_scratch_cleaned_on_delete_session_and_orphan_cleanup(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "data" / "test.db")
    db.init_db()
    uid = db.create_user("alice", "pw-123456")["id"]
    db.create_session("sid-del", uid, "Del")
    db.create_session("sid-keep", uid, "Keep")

    d_del = db.session_scratch_dir("sid-del")
    d_keep = db.session_scratch_dir("sid-keep")
    d_orphan = db.session_scratch_dir("sid-orphan")
    for d in (d_del, d_keep, d_orphan):
        d.mkdir(parents=True, exist_ok=True)
        (d / "x.py").write_text("1", encoding="utf-8")

    db.delete_session("sid-del")
    assert not d_del.exists()
    assert d_keep.exists()

    removed = db.cleanup_orphan_attachments()
    assert removed >= 1
    assert not d_orphan.exists()
    assert d_keep.exists()


def test_system_prompt_documents_scratch_routing():
    prompt = build_system_prompt()
    assert ".scratch/" in prompt
    assert "$AGENT_SCRATCH" in prompt
