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
    assert len(published) >= 2
    assert published[-1]["type"] == "intent_status"
    assert published[-1]["status"] == "drift"
    assert published[-1]["suggested_steer"] == "请直接列出品牌清单，不要改脚本"
