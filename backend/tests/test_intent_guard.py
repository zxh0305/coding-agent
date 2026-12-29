"""Intent & Drift Guard 单元测试：规则快检、JSON 解析兜底与异步旁路广播。"""

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services.intent_guard import (
    IntentGuardTracker,
    check_drift_rules,
    has_readonly_intent,
    parse_intent_json,
)


def test_readonly_violation_triggers_drift_immediately():
    prompts = ["将每个用户下的品牌和问题都给我列出来，不要修改文件"]
    assert has_readonly_intent(prompts) is True
    hit = check_drift_rules(prompts, [{"name": "write_file", "arguments": '{"path": "a.py"}'}])
    assert hit is not None
    assert "write_file" in hit["drift_reason"]
    assert hit["suggested_steer"]


def test_repeat_loop_triggers_drift():
    prompts = ["排查登录报错"]
    events = [
        {"name": "read_file", "arguments": '{"path": "backend/app.py"}'},
        {"name": "read_file", "arguments": '{"path": "backend/app.py"}'},
        {"name": "read_file", "arguments": '{"path": "backend/app.py"}'},
    ]
    hit = check_drift_rules(prompts, events)
    assert hit is not None
    assert "连续 3 次" in hit["drift_reason"]


def test_readonly_diverse_multi_step_does_not_false_positive():
    prompts = ["分析下这个项目的最新优化"]
    events = [{"name": "read_file", "arguments": f'{{"path": "f{i}.py"}}'} for i in range(16)]
    assert check_drift_rules(prompts, events) is None


def test_oscillating_loop_triggers_drift():
    prompts = ["排查日志原因"]
    events = [
        {"name": "read_file", "arguments": '{"path": "a.py"}'},
        {"name": "read_file", "arguments": '{"path": "b.py"}'},
    ] * 4
    hit = check_drift_rules(prompts, events)
    assert hit is not None
    assert "原地打转" in hit["drift_reason"]


def test_parse_intent_json_strips_fences():
    raw = '```json\n{"goal":"列出品牌","constraints":["只读"],"current_action":"查库","status":"drift","drift_reason":"改代码了","suggested_steer":"别改代码"}\n```'
    parsed = parse_intent_json(raw)
    assert parsed is not None
    assert parsed["status"] == "drift"
    assert parsed["goal"] == "列出品牌"
    assert parsed["suggested_steer"] == "别改代码"


def test_tracker_sidecar_publishes_llm_drift_without_blocking():
    published = []

    def fake_chat(msgs, temperature=0):
        return {
            "content": '{"goal":"汇总所有用户品牌","constraints":["只读查询"],"current_action":"正在修改无关脚本","status":"drift","drift_reason":"偏离了只读汇总目标","suggested_steer":"请直接列出品牌清单，不要改脚本"}'
        }

    tracker = IntentGuardTracker(
        sid="sid-test-1",
        prompts=["将每个用户下的品牌和问题都给我列出来"],
        chat_fn=fake_chat,
        publish_fn=lambda ev: published.append(ev),
    )
    tracker.on_turn_start()
    time.sleep(0.15)
    tracker.on_turn_end("done")
    assert len(published) >= 2
    assert any(ev.get("type") == "intent_status" and ev.get("status") == "drift" for ev in published)
    assert any(ev.get("suggested_steer") == "请直接列出品牌清单，不要改脚本" for ev in published)


def test_tracker_logs_timer_and_final_review():
    published = []
    prompts_seen = []

    def fake_chat(msgs, temperature=0):
        content = msgs[0]["content"]
        prompts_seen.append(content)
        if "开局意图识别" in content:
            return {
                "content": '{"goal":"对比测试与生产生文差异","task_type":"排查分析","phase":"任务定调","planned_phases":["查源码","查生产库","汇总差异"],"constraints":["只读分析","查生产库"],"current_action":"准备定位生文源码","key_focus":"确认是否透传参考文章","status":"aligned"}'
            }
        if "一针见血结论提炼" in content:
            return {
                "content": '{"verdict":"achieved","headline":"数据库连接已变更，sit 环境已迁移至新 RDS。","key_facts":[{"label":"最新地址","value":"rm-bp18x.rds.aliyuncs.com:3306/geo_sit"},{"label":"变更来源","value":"Nacos maiya-geo-sit.yaml"}],"summary":"已完成源码与生产库对比，定位到网关未透传参考正文。","constraint_states":{"只读 分析":"done"},"highlights":["生产库抽样50条确认38%缺失正文"],"pending_items":["确认是否发起修复回合"]}'
            }
        return {
            "content": '{"goal":"对比测试与生产生文差异","task_type":"排查分析","phase":"核对生产库日志","constraints":["只读分析","查生产库"],"constraint_states":{"只读分析":"done","查生产库":"doing"},"current_action":"正在查生产库 ai_gen_log","key_focus":"生产库出现超时报错，需重点核对连接","progress_summary":"已完成源码定位，正在查生产库","status":"aligned"}'
        }

    tracker = IntentGuardTracker(
        sid="sid-test-v3",
        prompts=["对比测试与生产生文差异，只读分析"],
        chat_fn=fake_chat,
        publish_fn=lambda ev: published.append(ev),
        poll_interval_s=15,
    )
    tracker.on_turn_start()
    time.sleep(0.12)
    assert tracker.state["task_type"] == "排查分析"
    assert len(tracker.state["planned_phases"]) == 3

    tracker.on_tool_step("database_query", '{"query":"SELECT * FROM ai_gen_log"}', call_id="c1")
    tracker.on_tool_result("database_query", "OperationalError: connection timeout", error=True, call_id="c1")
    assert tracker.trigger_manual() is True
    time.sleep(0.12)
    assert any("OperationalError: connection timeout" in p for p in prompts_seen)
    assert tracker.state["constraint_states"].get("只读分析") == "done"
    assert tracker.state["key_focus"]

    tracker.on_turn_end("done", final_answer="已定位到生产网关未透传 ref_content。")
    time.sleep(0.15)
    rs = tracker.state.get("result_summary")
    assert rs is not None
    assert rs["verdict"] == "achieved"
    assert "迁移至新 RDS" in rs["headline"]
    assert len(rs["key_facts"]) == 2
    assert rs["key_facts"][0]["label"] == "最新地址"
    assert "网关未透传" in rs["summary"]
    assert tracker.state["constraint_states"].get("只读分析") == "done"
    assert tracker.state["constraint_states"].get("查生产库") == "done"
    assert tracker.state["analysis_count"] >= 3
