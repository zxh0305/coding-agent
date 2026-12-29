"""进行中回合快照：纯函数规则 + 总线现场 + GET /api/sessions/<sid>/turn 接口

为什么这块要单独测
------------------
"切回一个还在跑的会话"是前端故障最密集的路径（停止按钮停在发送态、过程卡
不展开、计时从 0 重数、卡在权限确认却显示运行中）。以前这些判断散在前端旗标
和几个接口的局部字段里，没有一处能单独验证。现在收敛成：

    TurnLive（总线现场）→ derive_state → build_snapshot → HTTP 接口

三段都是可独立喂数据的，所以这里按"规则 → 现场 → 接口"分层测：
  · 规则：任意组合直接喂，断言状态优先级与字段；
  · 现场：总线发布事件序列后，看 live 是否按预期推进并能被清掉；
  · 接口：起一个带临时库的 handler，验证归属校验、在跑/不在跑两种形态。
"""

import json
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import app  # noqa: E402,F401  导入即 install_service_hooks()，注入总线/快照依赖
import db  # noqa: E402
import turn_live  # noqa: E402
from events import SessionEvents  # noqa: E402
from turn_live import TurnLive, advance, build_snapshot, derive_state  # noqa: E402


class DeriveStateTest(unittest.TestCase):
    """状态优先级：在跑时 stopping > waiting > running；不在跑时看库里的账。"""

    def state(self, **kw):
        base = dict(bus_running=False, cancel_requested=False, pending_permissions=0,
                    bus_started_at=None, db_turn=None)
        base.update(kw)
        return derive_state(**base)

    def test_in_flight_priority(self):
        self.assertEqual(self.state(bus_running=True, cancel_requested=True,
                                    pending_permissions=3), turn_live.STOPPING,
                         "已请求停止时，'还在等权限'已经没有意义")
        self.assertEqual(self.state(bus_running=True, pending_permissions=1), turn_live.WAITING)
        self.assertEqual(self.state(bus_running=True), turn_live.RUNNING)

    def test_not_running_uses_db_turn(self):
        self.assertEqual(self.state(), turn_live.IDLE)
        self.assertEqual(self.state(db_turn={"state": "done", "seen": 0}), turn_live.DONE)
        self.assertEqual(self.state(db_turn={"state": "done", "seen": 1}), turn_live.IDLE)
        self.assertEqual(self.state(db_turn={"state": "error", "seen": 0}), turn_live.ERROR)
        self.assertEqual(self.state(db_turn={"state": "interrupted", "seen": 0}),
                         turn_live.INTERRUPTED)

    def test_db_still_running_but_bus_idle_is_interrupted(self):
        """进程刚重启的边缘窗口：库里写着 running、总线却没在跑 → 报中断，绝不谎报运行中。"""
        self.assertEqual(self.state(db_turn={"state": "running", "seen": 0}),
                         turn_live.INTERRUPTED)


class AdvanceTest(unittest.TestCase):
    def test_round_and_progress_tracking(self):
        live = TurnLive(user_mid="m", started_at=100.0)
        live = advance(live, {"type": "round", "round": 1}, 101.0)
        self.assertEqual(live.round_no, 1)
        self.assertEqual(live.progress_at, 101.0, "轮开始也算进展")
        live = advance(live, {"type": "reasoning_delta"}, 105.0)
        self.assertEqual(live.first_model_event_at, 105.0)
        # 同一轮后续增量不刷新"首个事件"（它是"本轮是否已经开始出东西"的标志）
        live = advance(live, {"type": "answer_delta"}, 120.0)
        self.assertEqual(live.first_model_event_at, 105.0)
        live = advance(live, {"type": "tool_call", "name": "run_bash"}, 130.0)
        self.assertEqual(live.last_tool, {"name": "run_bash", "at": 130.0})
        self.assertEqual(live.progress_at, 130.0, "最近一次工具也是进展")

    def test_new_round_resets_first_event(self):
        live = advance(TurnLive(user_mid="m", started_at=100.0),
                       {"type": "reasoning_delta"}, 101.0)
        live = advance(live, {"type": "round", "round": 2}, 110.0)
        self.assertIsNone(live.first_model_event_at, "新一轮的首个模型事件要重新等")
        self.assertEqual(live.round_no, 2)

    def test_unrelated_event_is_noop(self):
        live = TurnLive(user_mid="m", started_at=100.0)
        self.assertIs(advance(live, {"type": "usage"}, 200.0), live)


class BuildSnapshotTest(unittest.TestCase):
    def test_running_snapshot(self):
        live = advance(TurnLive(user_mid="u1", started_at=100.0), {"type": "tool_call", "name": "grep"}, 110.0)
        snap = build_snapshot(state=turn_live.WAITING, live=live, bus_started_at=100.0,
                              trace=[{"type": "round"}], checks=[{"id": "c"}],
                              pending_permission={"id": "p1", "tool": "run_bash"}, now=125.0)
        self.assertTrue(snap["running"])
        self.assertEqual(snap["user_mid"], "u1")
        self.assertEqual(snap["elapsed_s"], 25.0)
        self.assertEqual(snap["idle_s"], 15.0, "静默以最近进展为准，不用回合起点")
        self.assertEqual(snap["pending_permission"]["id"], "p1")
        self.assertEqual(snap["running_trace"], [{"type": "round"}])

    def test_idle_snapshot_omits_snapshot_fields(self):
        snap = build_snapshot(state=turn_live.IDLE, live=None, bus_started_at=None,
                              trace=None, checks=None, pending_permission=None, now=1.0)
        self.assertFalse(snap["running"])
        self.assertIsNone(snap["elapsed_s"])
        self.assertNotIn("running_trace", snap, "不在跑时前端应以历史为准，别给过期轨迹")

    def test_finished_but_unread(self):
        snap = build_snapshot(state=turn_live.DONE, live=None, bus_started_at=None,
                              trace=None, checks=None, pending_permission=None, now=1.0)
        self.assertEqual(snap["state"], "done")
        self.assertIsNone(snap["idle_s"])


class BusLiveTest(unittest.TestCase):
    """总线发布事件时顺带维护现场；turn_end 后必须清掉（否则前端会画出幽灵卡）。"""

    def test_live_follows_turn(self):
        bus = SessionEvents()
        self.assertIsNone(bus.live)
        bus.publish({"type": "turn_start", "user_mid": "u1", "started_at": 1000.0, "nonce": "n"})
        self.assertEqual(bus.live.user_mid, "u1")
        bus.publish({"type": "round", "round": 1})
        bus.publish({"type": "answer_delta", "text": "x"})
        self.assertEqual(bus.live.round_no, 1)
        self.assertIsNotNone(bus.live.first_model_event_at)
        bus.publish({"type": "turn_end", "user_mid": "u1"})
        self.assertIsNone(bus.live)
        self.assertFalse(bus.running)


class TurnEndpointTest(unittest.TestCase):
    """走真实入口：GET /api/sessions/<sid>/turn 的归属校验与两种形态。

    每个用例独占临时库（重定向 db.DB_PATH 后再 init_db，与 test_session_model
    同一套路）。⚠ 顺序很重要：必须【先换路径再 init_db】——反过来的话建表
    建到的是默认库（项目 data/ 下的真库）。
    """

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="turn_snap_test_")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self._orig_db = db.DB_PATH
        db.DB_PATH = Path(self.tmp) / "t.db"
        self.addCleanup(self._restore_db)
        db.init_db()
        db.create_user("snapuser", "snappass")
        self.user = db.get_user_by_name("snapuser")["id"]
        self.sid = "snapsess"
        db.create_session(self.sid, self.user)
        with app._lock:
            app._buses.pop(self.sid, None)

    def _restore_db(self):
        with app._lock:
            app._buses.pop(self.sid, None)
        db.DB_PATH = self._orig_db

    def subscribe_bus(self):
        bus = app._event_bus(self.sid)
        self.addCleanup(lambda: bus.publish({"type": "turn_end", "user_mid": "um1"}))
        return bus

    def test_idle_when_nothing_running(self):
        snap = app._turn_snapshot(self.sid)
        self.assertEqual(snap["state"], "idle")
        self.assertFalse(snap["running"])
        self.assertNotIn("running_trace", snap)

    def test_running_snapshot_from_bus(self):
        bus = self.subscribe_bus()
        bus.publish({"type": "turn_start", "user_mid": "um1", "started_at": time.time(), "nonce": "n"})
        bus.publish({"type": "round", "round": 2})
        bus.publish({"type": "tool_call", "name": "read_file"})
        db.set_trace(self.sid, "um1", json.dumps([{"type": "round", "round": 2}], ensure_ascii=False))
        snap = app._turn_snapshot(self.sid)
        self.assertEqual(snap["state"], "running")
        self.assertEqual(snap["user_mid"], "um1")
        self.assertEqual(snap["round_no"], 2)
        self.assertEqual(snap["last_tool"]["name"], "read_file")
        self.assertEqual(snap["running_trace"], [{"type": "round", "round": 2}])
        self.assertIsNotNone(snap["elapsed_s"])

    def test_turn_end_drops_to_idle(self):
        bus = app._event_bus(self.sid)
        bus.publish({"type": "turn_start", "user_mid": "um1", "started_at": time.time(), "nonce": "n"})
        bus.publish({"type": "turn_end", "user_mid": "um1"})
        self.assertEqual(app._turn_snapshot(self.sid)["state"], "idle",
                         "turn_end 之后不能再报运行中")

    def test_route_checks_ownership(self):
        """路由层：别人的任务 404，本用户的 200；两个分支都要真的走 do_GET。"""
        import io

        def get(path, user_id):
            h = app.Handler.__new__(app.Handler)
            h.user = {"id": user_id}
            h.path = path
            h.command = "GET"
            h.rfile = io.BytesIO(b"")
            h.wfile = io.BytesIO()
            h.headers = {"Authorization": f"Bearer {db.create_token(user_id)}"}
            h.send_response = lambda code, *a: setattr(h, "code", code)
            h.send_header = lambda *a, **k: None
            h.end_headers = lambda: None
            h.do_GET()
            raw = h.wfile.getvalue()
            payload = raw.split(b"\r\n\r\n", 1)[-1] if b"\r\n\r\n" in raw else raw
            return h.code, json.loads(payload or b"{}")

        # 用真实存在的另一个用户，而不是编造的 id：do_GET 的入口鉴权会查 token，
        # 编造的 id 会被挡在 401，测不到我们关心的归属校验（404）。
        db.create_user("other", "otherpw")
        other = db.get_user_by_name("other")["id"]
        code, _ = get(f"/api/sessions/{self.sid}/turn", other)
        self.assertEqual(code, 404)
        code, body = get(f"/api/sessions/{self.sid}/turn", self.user)
        self.assertEqual(code, 200)
        self.assertIn("state", body)


class ReplayMidTurnTest(unittest.TestCase):
    """replay_starts_mid_turn：补发起点是否落在回合中段。

    这是"客户端能不能据此断言本回合已结束"的唯一依据：
      · 补发从 turn_start 或更早开始 → 客户端看得见开头，自己就能定性；
      · 只给了一段没有开头的尾巴 → 不能断言（否则会把还在跑的回合掐掉）。
    """

    def bus_in_turn(self, before=3):
        bus = SessionEvents(buffer_size=6)
        for i in range(before):
            bus.publish({"type": "tool_result", "name": f"old{i}"})   # 回合之前的旧事件
        bus.publish({"type": "turn_start", "user_mid": "um", "started_at": time.time()})
        bus.publish({"type": "round", "round": 1})
        return bus

    def test_new_viewer_with_turn_start_in_buffer_is_not_mid(self):
        bus = self.bus_in_turn()
        self.assertFalse(bus.replay_starts_mid_turn(None))

    def test_reconnect_from_mid_turn_is_not_mid(self):
        bus = self.bus_in_turn()
        # 客户端在回合进行中见过 round 之后断线：从回合内续补，能看到后续事件
        self.assertFalse(bus.replay_starts_mid_turn(bus.current_seq))

    def test_turn_start_pushed_out_of_buffer_is_mid(self):
        bus = self.bus_in_turn()
        for i in range(10):   # 环形缓冲只有 6 条：turn_start 会被挤掉
            bus.publish({"type": "answer_delta", "text": str(i)})
        self.assertTrue(bus.replay_starts_mid_turn(None), "新观看者从头补也补不到 turn_start")
        self.assertTrue(bus.replay_starts_mid_turn(0), "老锚点已被挤出：只能给尾巴")

    def test_no_turn_running_is_never_mid(self):
        bus = SessionEvents()
        bus.publish({"type": "answer_delta", "text": "x"})
        self.assertFalse(bus.replay_starts_mid_turn(None))
        bus.publish({"type": "turn_start", "user_mid": "um", "started_at": time.time()})
        bus.publish({"type": "turn_end", "user_mid": "um"})
        self.assertFalse(bus.replay_starts_mid_turn(None))


class PermissionPendingListTest(unittest.TestCase):
    def test_pending_list_is_read_only_snapshot(self):
        from permissions import PermissionGate
        gate = PermissionGate(workspace=Path(tempfile.mkdtemp(prefix="perm_snap_")))
        self.assertEqual(gate.pending_list(), [])
        self.assertEqual(gate.pending_count, 0)


class SnapshotEphemeralFilterTest(unittest.TestCase):
    def test_diff_excludes_scratch_and_temp_files(self):
        import subprocess
        import snapshot

        with tempfile.TemporaryDirectory(prefix="snap_filter_") as tmp:
            ws = Path(tmp)
            subprocess.run(["git", "init"], cwd=str(ws), check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=str(ws), check=True)
            subprocess.run(["git", "config", "user.name", "t"], cwd=str(ws), check=True)
            (ws / "src").mkdir()
            (ws / "src" / "app.py").write_text("x = 1\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=str(ws), check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=str(ws), check=True, capture_output=True)

            base = snapshot.create(ws)
            self.assertTrue(base)
            # 写入有效代码改动 + 临时草稿/截图/缓存文件
            (ws / "src" / "app.py").write_text("x = 2\n", encoding="utf-8")
            (ws / ".scratch").mkdir()
            (ws / ".scratch" / "demo.py").write_text("print('tmp')\n", encoding="utf-8")
            (ws / ".tmp-star-qa").mkdir()
            (ws / ".tmp-star-qa" / "a.log").write_text("log\n", encoding="utf-8")
            (ws / "shots").mkdir()
            (ws / "shots" / "cap.png").write_bytes(b"png")

            d = snapshot.diff(ws, base)
            self.assertIn("src/app.py", d["diff"])
            self.assertNotIn(".scratch/demo.py", d["diff"])
            self.assertNotIn(".tmp-star-qa/a.log", d["diff"])
            self.assertNotIn("shots/cap.png", d["diff"])


if __name__ == "__main__":
    unittest.main()
