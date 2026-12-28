"""自进化系统与意图守卫 2.0 单元测试。"""

from __future__ import annotations

import base64
import sys
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import db
from services import evolution_planner, evolution_probe, evolution_release, evolution_worker, intent_guard


@pytest.fixture()
def isolated_db(tmp_path, monkeypatch):
    db_file = tmp_path / "evo_test.db"
    monkeypatch.setattr(db, "DB_PATH", db_file)
    monkeypatch.setattr(evolution_probe, "SCREENSHOT_DIR", tmp_path / "screenshots")
    monkeypatch.setattr(evolution_probe, "BACKEND_LOG_PATH", tmp_path / "agent_web.log")
    db.init_db()
    return db_file


def test_fingerprint_dedup_and_session_isolation(isolated_db):
    it1 = db.upsert_evolution_item(
        fingerprint="fp_iter_crash",
        category="bug",
        level="L3",
        title="并发迭代崩溃",
        session_id="sess-a",
    )
    it2 = db.upsert_evolution_item(
        fingerprint="fp_iter_crash",
        category="bug",
        level="L3",
        title="并发迭代崩溃",
        session_id="sess-b",
    )
    assert it1["id"] == it2["id"]
    assert it2["hit_count"] == 2
    assert set(it2["sessions"]) == {"sess-a", "sess-b"}

    # 另建一条只属于 sess-b 的项
    db.upsert_evolution_item(
        fingerprint="fp_only_b",
        category="latency",
        level="L3",
        title="仅 B 慢查询",
        session_id="sess-b",
    )

    a_items = db.list_evolution_items(session_id="sess-a")
    b_items = db.list_evolution_items(session_id="sess-b")
    assert [x["fingerprint"] for x in a_items] == ["fp_iter_crash"]
    assert {x["fingerprint"] for x in b_items} == {"fp_iter_crash", "fp_only_b"}


def test_probe_turn_end_and_l2_hot_apply(isolated_db):
    big_history = [{"role": "tool", "name": "run_bash", "content": "x" * 20000}]
    created = evolution_probe.probe_turn_end(
        sid="sess-probe",
        outcome="error",
        error="RuntimeError: boom",
        duration_s=135.0,
        history=big_history,
    )
    cats = {x["category"] for x in created}
    assert {"bug", "latency", "token"}.issubset(cats)

    token_item = next(x for x in created if x["category"] == "token")
    assert token_item["level"] == "L2"
    assert token_item["status"] == "hot_ready"

    res = evolution_probe.apply_hot_rule(token_item["id"])
    assert res["item"]["status"] == "applied"
    assert res["rule"]["level"] == "L2"


def test_manual_report_saves_screenshots_and_element_capture(isolated_db):
    # 1x1 transparent PNG
    png_b64 = base64.b64encode(
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
        b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
        b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
    ).decode("ascii")
    item = evolution_probe.create_manual_report(
        session_id="sess-ui",
        title="弹窗返回后展开态丢失",
        category="friction",
        screenshots=[{"label": "现场图", "data_url": f"data:image/png;base64,{png_b64}"}],
        element_capture={"selector": "#attach-pop .back-btn", "rect": "80x28", "styles": "display:flex", "html": "<button>返回</button>"},
        frontend_logs=["23:20:01 [console.error] test"],
        breadcrumbs=["23:20:00 click #btn-attach"],
        env={"theme": "light", "viewport": "1440x900"},
    )
    assert len(item["shots"]) == 1
    fname = item["shots"][0]["filename"]
    resolved = evolution_probe.resolve_screenshot_file(fname)
    assert resolved is not None and resolved.is_file()
    assert evolution_probe.resolve_screenshot_file("../etc/passwd") is None
    assert item["element_capture"]["selector"] == "#attach-pop .back-btn"
    assert "click #btn-attach" in item["evidence"]


def test_intent_guard_v2_pin_constraints_and_promote_l1(isolated_db):
    st = intent_guard.update_intent_state(
        "sess-ig",
        goal="只读分析后端代码",
        constraints=["只读不改源码"],
    )
    assert st["goal"] == "只读分析后端代码"
    assert st["constraints"] == ["只读不改源码"]

    # Pin 约束下调用 write_file 立即触发偏航
    hit = intent_guard.check_drift_rules(
        ["帮我看看代码"],
        [{"name": "write_file", "arguments": '{"path":"a.py"}'}],
        pinned_constraints=st["constraints"],
    )
    assert hit is not None and "write_file" in hit["drift_reason"]

    # 沉淀为 L1 规则并热生效
    l1_item = evolution_probe.promote_intent_to_l1("sess-ig", "分析任务默认只读，不修改源码", steer_count=2)
    assert l1_item["level"] == "L1" and l1_item["status"] == "hot_ready"
    evolution_probe.apply_hot_rule(l1_item["id"])
    prompt_addon = evolution_probe.get_active_l1_rules_prompt()
    assert "分析任务默认只读" in prompt_addon


def test_merge_active_run_guard(isolated_db, monkeypatch):
    monkeypatch.setattr(evolution_release, "count_active_runs", lambda: 1)
    res = evolution_release.merge_ready_items(force=False, restart=False)
    assert res["ok"] is False
    assert res["needs_confirm"] is True
    assert res["active_runs"] == 1


def test_session_evolution_metrics_uses_real_schema_columns(isolated_db):
    with db._conn() as conn:
        conn.execute(
            "INSERT INTO session_turns(session_id,user_mid,state,started,ended,rounds) "
            "VALUES('s1','m1','done',100.0,104.5,2)"
        )
        conn.execute(
            "INSERT INTO message_usage(session_id,mid,prompt_tokens,completion_tokens) "
            "VALUES('s1','m1',1200,300)"
        )
    m = db.get_session_evolution_metrics("s1")
    assert m["avg_latency_s"] == 4.5
    assert m["total_tokens"] == 1500
    assert m["friction_count"] == 0


def test_ai_deep_diagnosis_parse_and_persist(isolated_db, monkeypatch):
    uid = db.create_user("u1", "pass1234")["id"]
    db.create_session("s_diag", uid, "测试诊断会话")
    db.save_messages("s_diag", [
        {"role": "user", "content": "不要改代码，帮我查一下目录"},
        {"role": "assistant", "content": "好的"},
    ], {})

    class _FakeLLM:
        def chat(self, messages, temperature=0.2):
            return {
                "content": '```json\n[{"session_id":"s_diag","category":"latency","level":"L1",'
                '"title":"只读调研时避免重复读同一文件","metric":"预计少 3 步调用",'
                '"summary":"轨迹显示重复读取相同文件","suggested_diff":"+ [L1 规则] 同一回合已读文件不重复读取"}]\n```'
            }

    monkeypatch.setattr(evolution_planner.evolution_worker, "_list_candidate_llms", lambda: [(_FakeLLM(), "fake/model", False)])
    res = evolution_planner.run_ai_deep_diagnosis(session_id="s_diag")
    assert res["ok"] is True
    assert res["found"] == 1
    assert res["items"][0]["level"] == "L1"
    assert res["items"][0]["status"] == "hot_ready"


def test_multimodal_image_blocks_and_rules_lifecycle(isolated_db, monkeypatch):
    # 1. 多模态截图加载成 image_url 块
    png_b64 = base64.b64encode(
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
        b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
        b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
    ).decode("ascii")
    item = evolution_probe.create_manual_report(
        session_id="s_mm",
        title="按钮重叠",
        screenshots=[{"label": "现场", "data_url": f"data:image/png;base64,{png_b64}"}],
    )
    blocks = evolution_worker._load_item_image_blocks(item)
    assert len(blocks) == 1
    assert blocks[0]["type"] == "image_url"
    assert blocks[0]["image_url"]["url"].startswith("data:image/png;base64,")

    # 2. L1 规则 CRUD 与 AI 精简合并
    r1 = db.upsert_evolution_rule(item_id=None, level="L1", rule_key="l1:a", rule_value="分析任务不要改代码")
    r2 = db.upsert_evolution_rule(item_id=None, level="L1", rule_key="l1:b", rule_value="只读分析时禁止修改源码")
    upd = db.update_evolution_rule(r1["id"], rule_value="分析类任务默认只读", enabled=False)
    assert upd["enabled"] == 0 and upd["rule_value"] == "分析类任务默认只读"
    db.update_evolution_rule(r1["id"], enabled=True)

    class _CompactLLM:
        def chat(self, messages, temperature=0.1):
            return {"content": '["分析与只读调研任务禁止修改项目源码"]'}

    monkeypatch.setattr(evolution_planner.evolution_worker, "_list_candidate_llms", lambda: [(_CompactLLM(), "fake/m", False)])
    comp = evolution_planner.compact_l1_rules()
    assert comp["ok"] is True
    assert comp["before_count"] == 2 and comp["after_count"] == 1
    assert db.delete_evolution_rule(comp["rules"][0]["id"]) is True


def test_tail_backend_log_strips_nul_bytes_and_preserves_breadcrumbs(isolated_db, tmp_path):
    log_file = tmp_path / "agent_web.log"
    log_file.write_bytes(b"\x00" * 30000 + b"INFO: server ok\n")
    tail = evolution_probe.tail_backend_log(20)
    assert "\x00" not in tail
    assert "INFO: server ok" in tail
    item = evolution_probe.create_manual_report(
        session_id="s_nul",
        title="验证日志含 NUL 不冲掉面包屑",
        breadcrumbs=["10:00:00 click #btn-attach"],
    )
    assert "click #btn-attach" in item["evidence"]
