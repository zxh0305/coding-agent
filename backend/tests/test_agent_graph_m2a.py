"""M2a 核心验收：SqliteSaver 游标持久化 + 三类中断点续跑 + 崩溃一致性。

覆盖场景（对应 docs/langgraph-m2-handoff-2026-12.md §4 M2a）：
  1. thread_id 按回合隔离（f"{sid}:{user_mid}"）：同会话两回合互不串读；
  2. 中断点 ① 模型流中崩溃：第 1 轮工具完成后，第 2 轮 request 抛 KeyboardInterrupt
     模拟进程死亡 → 换新 Agent + 新 SqliteSaver 连接续跑 → round_no 接续（2→3）、
     无重复 user_message、无重复 tool_call、模型收到"第 2 轮中断"提醒、正常 done；
  3. 中断点 ② 工具执行中崩溃：第 1 轮 tools 段内抛 KeyboardInterrupt → 重启续跑
     （含 crash_tail 配平）→ round_no 接续（1→2）、不因 _pending_msg=None 崩、正常 done；
  4. 中断点 ③ 权限等待中崩溃：restricted 闸门命中 ask → 先收到 permission_request
     （验证 FIFO 实时转发）→ wait_all 抛 KeyboardInterrupt → 重启续跑 → 正常 done；
  5. 崩溃一致性：checkpoint 丢失 / 损坏 / 已完成 / legacy 模式均安全退化为现状
     interrupted，绝不抛异常也不误续跑。
"""

import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from langgraph.checkpoint.sqlite import SqliteSaver

import crash_tail
from agent import Agent
from agent_graph.checkpointer import (
    close_checkpointers,
    get_checkpointer,
    load_resumable_cursor,
    make_thread_id,
)
from permissions import PermissionGate


class ScriptLLM:
    """按序吐剧本的 LLM；支持条目带 `_crash: True` 模拟流中进程死亡。"""

    def __init__(self, turns):
        self.turns = list(turns)
        self.requests = []

    def chat_stream(self, messages, tools=None, cancel=None):
        self.requests.append({"messages": messages, "tools": tools})
        if not self.turns:
            raise AssertionError("剧本耗尽后仍在调用 LLM")
        turn = self.turns.pop(0)
        if turn.get("_crash"):
            raise KeyboardInterrupt("模拟模型流中进程被杀")
        message = {"role": "assistant", "content": turn.get("content")}
        calls = [
            {
                "id": c.get("id") or f"call_{i + 1}",
                "type": "function",
                "function": {
                    "name": c["name"],
                    "arguments": (
                        c["arguments"]
                        if isinstance(c["arguments"], str)
                        else json.dumps(c.get("arguments") or {}, ensure_ascii=False)
                    ),
                },
            }
            for i, c in enumerate(turn.get("tool_calls") or [])
        ]
        if calls:
            message["tool_calls"] = calls
        return iter([("message", message)])


class _M2aBaseTest(unittest.TestCase):
    def setUp(self):
        self._old_mode = os.environ.get("AGENT_ORCHESTRATION")
        self._old_ckpt = os.environ.get("AGENT_CHECKPOINT_DB")
        self._tmp = tempfile.TemporaryDirectory(prefix="lg_m2a_")
        self.tmp_dir = Path(self._tmp.name)
        self.ws = self.tmp_dir / "ws"
        self.ws.mkdir()
        self.ckpt_db = self.tmp_dir / "checkpoints" / "ckpt.sqlite"
        os.environ["AGENT_ORCHESTRATION"] = "langgraph"
        os.environ["AGENT_CHECKPOINT_DB"] = str(self.ckpt_db)
        close_checkpointers()

    def tearDown(self):
        close_checkpointers()
        self._tmp.cleanup()
        if self._old_mode is None:
            os.environ.pop("AGENT_ORCHESTRATION", None)
        else:
            os.environ["AGENT_ORCHESTRATION"] = self._old_mode
        if self._old_ckpt is None:
            os.environ.pop("AGENT_CHECKPOINT_DB", None)
        else:
            os.environ["AGENT_CHECKPOINT_DB"] = self._old_ckpt


class TestM2aCheckpointerAndRecovery(_M2aBaseTest):
    def test_thread_id_isolated_per_turn(self):
        """同一会话两回合各自独立 thread_id，第二回合不会读到第一回合的 checkpoint。"""
        (self.ws / "a.txt").write_text("hello", encoding="utf-8")
        llm = ScriptLLM([{"content": "第一回合答复"}, {"content": "第二回合答复"}])
        agent = Agent(llm=llm, verbose=False, workspace=str(self.ws), session_id="s_iso")

        ev1 = list(agent.run("问题 1", {"role": "user", "content": "问题 1", "_mid": "m1"}, user_mid="m1"))
        ev2 = list(agent.run("问题 2", {"role": "user", "content": "问题 2", "_mid": "m2"}, user_mid="m2"))

        self.assertEqual([p for k, p in ev1 if k == "done"][-1]["answer"], "第一回合答复")
        self.assertEqual([p for k, p in ev2 if k == "done"][-1]["answer"], "第二回合答复")
        self.assertEqual([p["round"] for k, p in ev1 if k == "round"], [1])
        self.assertEqual([p["round"] for k, p in ev2 if k == "round"], [1])
        # 两回合均已到 END，不可再续跑
        self.assertIsNone(load_resumable_cursor("s_iso", "m1"))
        self.assertIsNone(load_resumable_cursor("s_iso", "m2"))
        self.assertNotEqual(make_thread_id("s_iso", "m1"), make_thread_id("s_iso", "m2"))

    def test_recover_mid_model_stream(self):
        """中断点 ①：第 1 轮工具完成后，第 2 轮模型流中进程死亡 → 重启后从第 2 轮接续。"""
        (self.ws / "a.txt").write_text("alpha-content", encoding="utf-8")
        sid, mid = "s_stream", "mid_stream_1"
        user_msg = {"role": "user", "content": "读 a.txt 后总结", "_mid": mid}

        # 进程 1：第 1 轮读文件成功，第 2 轮流中崩
        llm1 = ScriptLLM([
            {"tool_calls": [{"id": "c1", "name": "read_file", "arguments": {"path": "a.txt"}}]},
            {"_crash": True},
        ])
        agent1 = Agent(llm=llm1, verbose=False, workspace=str(self.ws), session_id=sid)
        ev1 = []
        with self.assertRaises(KeyboardInterrupt):
            for ev in agent1.run("读 a.txt 后总结", dict(user_msg), user_mid=mid):
                ev1.append(ev)

        self.assertEqual([p["round"] for k, p in ev1 if k == "round"], [1, 2])
        self.assertEqual([p["name"] for k, p in ev1 if k == "tool_call"], ["read_file"])
        # 模拟崩溃瞬间已增量落盘的历史快照
        persisted_history = [dict(m) for m in agent1.history if not m.get("_synthetic")]

        # 模拟进程重启：关闭旧连接，打开新 SqliteSaver + 新 Agent
        close_checkpointers()
        info = load_resumable_cursor(sid, mid)
        self.assertIsNotNone(info)
        self.assertEqual(info["cursor"]["round_no"], 2)
        self.assertEqual(info["next"], ("request",))

        llm2 = ScriptLLM([{"content": "续跑完成：a.txt 内容是 alpha-content"}])
        agent2 = Agent(llm=llm2, verbose=False, workspace=str(self.ws), session_id=sid)
        agent2.history = persisted_history
        crash_tail.balance_tail(agent2.history)

        ev2 = list(agent2.run("读 a.txt 后总结", dict(user_msg), user_mid=mid, resume=True))

        # round_no 从 2 接续到 3；无重复 tool_call；无重复 user_message
        self.assertEqual([p["round"] for k, p in ev2 if k == "round"], [3])
        self.assertEqual([p for k, p in ev2 if k == "tool_call"], [])
        done = [p for k, p in ev2 if k == "done"][-1]
        self.assertEqual(done["answer"], "续跑完成：a.txt 内容是 alpha-content")
        # 历史里只有 1 条真实用户消息（resume=True 跳过了 _seg_turn_setup 的 append）
        real_users = [m for m in agent2.history if m.get("role") == "user" and not m.get("_synthetic")]
        self.assertEqual(len(real_users), 1)
        # 发给 LLM 的消息里包含"第 2 轮中断"合成提醒
        sent_contents = [str(m.get("content") or "") for m in llm2.requests[0]["messages"]]
        self.assertTrue(any("第 2 轮中断" in c for c in sent_contents))
        # 跑完后 checkpoint 已终结
        self.assertIsNone(load_resumable_cursor(sid, mid))

    def test_recover_mid_tool_execution(self):
        """中断点 ②：工具执行中进程死亡 → 重启配平历史 + 游标续跑，无 _pending_msg 崩溃。"""
        (self.ws / "a.txt").write_text("tool-crash", encoding="utf-8")
        sid, mid = "s_tool", "mid_tool_1"
        user_msg = {"role": "user", "content": "读取文件", "_mid": mid}

        llm1 = ScriptLLM([
            {"tool_calls": [{"id": "c_tool_1", "name": "read_file", "arguments": {"path": "a.txt"}}]},
        ])
        agent1 = Agent(llm=llm1, verbose=False, workspace=str(self.ws), session_id=sid)
        orig_exec = agent1._execute_tool_calls

        def _crash_in_tools(tool_calls):
            raise KeyboardInterrupt("模拟工具执行中进程被杀")
            yield  # pragma: no cover

        agent1._execute_tool_calls = _crash_in_tools

        ev1 = []
        with self.assertRaises(KeyboardInterrupt):
            for ev in agent1.run("读取文件", dict(user_msg), user_mid=mid):
                ev1.append(ev)

        self.assertEqual([p["round"] for k, p in ev1 if k == "round"], [1])
        # 此时 assistant(tool_calls) 已进 history 但尚无 tool 结果，模拟落库后重启配平
        persisted_history = [dict(m) for m in agent1.history if not m.get("_synthetic")]

        close_checkpointers()
        info = load_resumable_cursor(sid, mid)
        self.assertIsNotNone(info)
        self.assertEqual(info["cursor"]["round_no"], 1)
        self.assertEqual(info["next"], ("tools",))

        llm2 = ScriptLLM([{"content": "工具中断后已检查现场并收尾"}])
        agent2 = Agent(llm=llm2, verbose=False, workspace=str(self.ws), session_id=sid)
        agent2.history = persisted_history
        balanced = crash_tail.balance_tail(agent2.history)
        self.assertEqual(balanced, 1)

        ev2 = list(agent2.run("读取文件", dict(user_msg), user_mid=mid, resume=True))
        self.assertEqual([p["round"] for k, p in ev2 if k == "round"], [2])
        self.assertEqual([p for k, p in ev2 if k == "tool_call"], [])
        done = [p for k, p in ev2 if k == "done"][-1]
        self.assertEqual(done["answer"], "工具中断后已检查现场并收尾")
        sent_contents = [str(m.get("content") or "") for m in llm2.requests[0]["messages"]]
        self.assertTrue(any("第 1 轮中断" in c for c in sent_contents))
        self.assertIsNone(load_resumable_cursor(sid, mid))
        _ = orig_exec

    def test_recover_mid_permission_wait(self):
        """中断点 ③：权限等待中进程死亡 → 崩溃前前端已收到 permission_request，重启后正常续跑。"""
        sid, mid = "s_perm", "mid_perm_1"
        user_msg = {"role": "user", "content": "写个文件", "_mid": mid}

        llm1 = ScriptLLM([
            {"tool_calls": [{
                "id": "c_bash_1",
                "name": "run_bash",
                "arguments": {"command": "touch out.txt"},
            }]},
        ])
        gate = PermissionGate(str(self.ws), mode="restricted")

        def _crash_wait(cancel=None):
            raise KeyboardInterrupt("模拟权限等待中进程被杀")

        gate.wait_all = _crash_wait
        agent1 = Agent(llm=llm1, verbose=False, workspace=str(self.ws),
                       session_id=sid, permission_gate=gate)

        ev1 = []
        with self.assertRaises(KeyboardInterrupt):
            for ev in agent1.run("写个文件", dict(user_msg), user_mid=mid):
                ev1.append(ev)

        # 关键约束验证：FIFO 队列实时转发——崩溃前 permission_request 已经产出
        kinds1 = [k for k, _ in ev1]
        self.assertIn("permission_request", kinds1)
        self.assertFalse((self.ws / "out.txt").exists())

        # 模拟重启：库里只有 user_message（权限等待未产出 tool_result，未写 dangling assistant）
        close_checkpointers()
        info = load_resumable_cursor(sid, mid)
        self.assertIsNotNone(info)
        self.assertEqual(info["cursor"]["round_no"], 1)
        self.assertEqual(info["next"], ("tools",))

        llm2 = ScriptLLM([{"content": "已恢复，等待你确认后再写入"}])
        agent2 = Agent(llm=llm2, verbose=False, workspace=str(self.ws), session_id=sid)
        agent2.history = [dict(user_msg)]

        ev2 = list(agent2.run("写个文件", dict(user_msg), user_mid=mid, resume=True))
        self.assertEqual([p["round"] for k, p in ev2 if k == "round"], [2])
        done = [p for k, p in ev2 if k == "done"][-1]
        self.assertEqual(done["answer"], "已恢复，等待你确认后再写入")
        sent_contents = [str(m.get("content") or "") for m in llm2.requests[0]["messages"]]
        self.assertTrue(any("第 1 轮中断" in c for c in sent_contents))
        self.assertIsNone(load_resumable_cursor(sid, mid))

    def test_crash_consistency_missing_or_corrupt_checkpoint(self):
        """崩溃一致性：游标行丢失 / checkpoint 库损坏 / legacy 模式均退化为现状，绝不报错。"""
        # 1. 不存在的 thread_id
        self.assertIsNone(load_resumable_cursor("no_such_sid", "no_such_mid"))

        # 2. 损坏的 sqlite 文件
        close_checkpointers()
        self.ckpt_db.parent.mkdir(parents=True, exist_ok=True)
        self.ckpt_db.write_bytes(b"not a valid sqlite database!!!")
        self.assertIsNone(load_resumable_cursor("s_bad", "m_bad"))

        # 3. legacy 模式下 resume_interrupted_turns 静默跳过
        from routes.sessions import resume_interrupted_turns
        os.environ["AGENT_ORCHESTRATION"] = "legacy"
        res = resume_interrupted_turns([
            {"session_id": "s1", "user_mid": "m1", "user_id": 1, "rounds": 2}
        ])
        self.assertEqual(res, [])

    def test_startup_resume_interrupted_turns_end_to_end(self):
        """端到端验证启动装配链：running_turns → mark_running_turns_interrupted →
        resume_interrupted_turns 只续跑命中 checkpoint 的回合，无 checkpoint 回合保持 interrupted。"""
        import threading
        import time
        from unittest import mock

        import db
        import routes.sessions as rs
        import services.turn as turn_svc

        old_db = db.DB_PATH
        db.DB_PATH = self.tmp_dir / "test_m2a.db"
        db.init_db()
        try:
            uid = db.create_user("m2a_user", "pw")["id"]
            sid_ok, mid_ok = "sid_ckpt_ok", "mid_ckpt_ok"
            sid_no, mid_no = "sid_no_ckpt", "mid_no_ckpt"
            db.create_session(sid_ok, uid, workspace=str(self.ws))
            db.create_session(sid_no, uid, workspace=str(self.ws))

            user_msg = {"role": "user", "content": "继续完成任务", "_mid": mid_ok}
            db.save_messages(sid_ok, [dict(user_msg)], {})
            db.turn_started(sid_ok, mid_ok)
            db.turn_started(sid_no, mid_no)
            # 模拟首次执行已建好 turn_input_gates 行（验证重启续跑时 TurnInputs 幂等）
            from services.conversation_inputs import TurnInputs
            TurnInputs(sid_ok, mid_ok, self.ws)

            # 先让 sid_ok 在第 1 轮流中崩一次，落下一份真实 checkpoint
            llm_crash = ScriptLLM([{"_crash": True}])
            a1 = Agent(llm=llm_crash, verbose=False, workspace=str(self.ws), session_id=sid_ok)
            with self.assertRaises(KeyboardInterrupt):
                list(a1.run("继续完成任务", dict(user_msg), user_mid=mid_ok))
            close_checkpointers()

            # 模拟进程重启启动链
            pending = db.running_turns()
            self.assertEqual({r["session_id"] for r in pending}, {sid_ok, sid_no})
            self.assertEqual(db.mark_running_turns_interrupted(), 2)
            self.assertEqual(db.get_turn(sid_ok, mid_ok)["state"], "interrupted")
            self.assertEqual(db.get_turn(sid_no, mid_no)["state"], "interrupted")

            # 为续跑准备一个隔离的 Agent 和 mock 装配钩子
            llm_resume = ScriptLLM([{"content": "重启续跑已圆满收尾"}])
            a2 = Agent(llm=llm_resume, verbose=False, workspace=str(self.ws), session_id=sid_ok)
            a2.history = db.restore_window(sid_ok)
            a2.saved = db.fingerprints(a2.history)

            done_evt = threading.Event()
            published = []

            class _FakeBus:
                def publish(self, ev):
                    published.append(ev)
                    if ev.get("type") == "turn_end":
                        done_evt.set()

            fake_bus = _FakeBus()
            sess_locks = {}
            sl_lock = threading.Lock()

            def _get_lock(s):
                with sl_lock:
                    return sess_locks.setdefault(s, threading.Lock())

            import logging
            with mock.patch.object(rs, "get_session", return_value=(sid_ok, a2)), \
                 mock.patch.object(rs.busref, "_run_round", turn_svc._run_round), \
                 mock.patch.object(rs.busref, "_event_bus", return_value=fake_bus), \
                 mock.patch.object(rs.busref, "log", logging.getLogger("test_m2a")), \
                 mock.patch.object(turn_svc, "log", logging.getLogger("test_m2a")), \
                 mock.patch.object(turn_svc, "_session_lock", _get_lock), \
                 mock.patch.object(turn_svc, "_event_bus", return_value=fake_bus), \
                 mock.patch.object(turn_svc, "_lock", threading.Lock()), \
                 mock.patch.object(turn_svc, "_running_agents", {}), \
                 mock.patch.object(turn_svc, "_turn_status", {}), \
                 mock.patch.object(turn_svc, "_ctx", {}), \
                 mock.patch.object(turn_svc, "_spawn_memory_extraction", lambda *a, **k: None), \
                 mock.patch.object(turn_svc, "_spawn_title_generation", lambda *a, **k: None):
                scheduled = rs.resume_interrupted_turns(pending)
                self.assertEqual(scheduled, [(sid_ok, mid_ok)])
                self.assertTrue(done_evt.wait(timeout=10.0), "续跑线程未在 10s 内完成")
                # 稍微等 turn_finished 落盘
                deadline = time.time() + 2.0
                while time.time() < deadline and db.get_turn(sid_ok, mid_ok)["state"] != "done":
                    time.sleep(0.02)

            self.assertEqual(db.get_turn(sid_ok, mid_ok)["state"], "done")
            # 没有 checkpoint 的回合保持 interrupted，绝不误续跑
            self.assertEqual(db.get_turn(sid_no, mid_no)["state"], "interrupted")
            self.assertTrue(any(e.get("type") == "done" and "重启续跑已圆满收尾" in str(e.get("answer"))
                                for e in published))
        finally:
            db.DB_PATH = old_db


if __name__ == "__main__":
    unittest.main()
