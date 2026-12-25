"""第一层改造（传输与运行时）测试：FastAPI 适配层 + 原生 async SSE + 异步订阅者。

覆盖：
  1. AsyncSubscriber：线程发布 → 事件循环消费、满队列丢最旧、close 哨兵；
  2. 原生 SSE 生成器：补发段 → 合并 delta（seq 取末条）→ caught_up（无 id）→
     实时段 30ms 合批 → 取消时 release（退订 + 还槽）；
  3. LegacyShim：405 走 JSON 契约（不是 HTML）、自动补 Cache-Control；
  4. FastAPI 应用：/api/health 200、405/401 均为 {error, code} JSON、
     非 /api 路径保持框架默认 404。
"""

import asyncio
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient
from starlette.datastructures import Headers

import events
from events import AsyncSubscriber, SessionEvents
from server.app import create_app
from server.legacy_shim import LegacyShim
from server.sse import _merge_run, _stream


class TestAsyncSubscriber(unittest.IsolatedAsyncioTestCase):
    async def test_deliver_from_thread_then_close_sentinel(self):
        loop = asyncio.get_running_loop()
        bus = SessionEvents()
        sub = bus.subscribe_async(loop)

        def publisher():
            bus.publish({"type": "answer_delta", "mid": "m1", "delta": "A"})
            bus.publish({"type": "answer_delta", "mid": "m1", "delta": "B"})

        threading.Thread(target=publisher).start()
        first = await sub.get(2.0)
        second = await sub.get(2.0)
        self.assertEqual([first[1]["delta"], second[1]["delta"]], ["A", "B"])
        self.assertLess(first[0], second[0])

        bus.close()
        self.assertIsNone(await sub.get(2.0))
        bus.unsubscribe(sub)
        self.assertEqual(bus._subs, [])

    async def test_queue_full_drops_oldest(self):
        loop = asyncio.get_running_loop()
        sub = AsyncSubscriber(loop, maxsize=2)
        for i in range(3):
            sub.deliver((i + 1, {"type": "answer_delta", "delta": str(i)}))
        await asyncio.sleep(0.01)   # call_soon_threadsafe 回调落地
        self.assertEqual((await sub.get(1.0))[0], 2)
        self.assertEqual((await sub.get(1.0))[0], 3)


class TestSSEStream(unittest.IsolatedAsyncioTestCase):
    async def test_replay_coalesce_caught_up_and_live_batch(self):
        bus = SessionEvents()
        loop = asyncio.get_running_loop()
        bus.publish({"type": "turn_start", "user_mid": "u1"})
        bus.publish({"type": "answer_delta", "mid": "m1", "delta": "A"})
        bus.publish({"type": "answer_delta", "mid": "m1", "delta": "B"})
        sub = bus.subscribe_async(loop)          # 先订阅、后快照
        mode, items = bus.replay_plan(None)
        self.assertEqual(mode, "replay")

        released = []
        gen = _stream("s1", bus, sub, None, mode, items, 30,
                      lambda: (released.append(True), bus.unsubscribe(sub)))

        f1 = (await gen.__anext__()).decode()
        self.assertIn("id: 1", f1)
        self.assertIn("turn_start", f1)
        f2 = (await gen.__anext__()).decode()
        self.assertIn("id: 3", f2)               # 合并后 seq 取末条
        self.assertIn('"AB"', f2)
        f3 = (await gen.__anext__()).decode()
        self.assertIn("caught_up", f3)
        self.assertFalse(f3.startswith("id:"))   # 连接态事件不污染 Last-Event-ID

        # 实时段：30ms 窗口内相邻同 mid delta 合并成一条
        bus.publish({"type": "answer_delta", "mid": "m1", "delta": "C"})
        bus.publish({"type": "answer_delta", "mid": "m1", "delta": "D"})
        f4 = (await gen.__anext__()).decode()
        self.assertIn("id: 5", f4)
        self.assertIn('"CD"', f4)

        await gen.aclose()
        self.assertEqual(released, [True])       # 取消即退订 + 还槽
        self.assertEqual(bus._subs, [])

    def test_merge_run_keeps_non_delta_boundaries(self):
        merged = _merge_run([
            (1, {"type": "reasoning_delta", "mid": None, "delta": "想"}),
            (2, {"type": "reasoning_delta", "mid": None, "delta": "一想"}),
            (3, {"type": "tool_call", "name": "read_file"}),
            (4, {"type": "answer_delta", "mid": "m1", "delta": "A"}),
            (5, {"type": "answer_delta", "mid": "m1", "delta": "B"}),
            (6, {"type": "answer_delta", "mid": "m2", "delta": "C"}),
        ])
        self.assertEqual([seq for seq, _ in merged], [2, 3, 5, 6])
        self.assertEqual(merged[0][1]["delta"], "想一想")
        self.assertEqual(merged[2][1]["delta"], "AB")


class TestShimAndApp(unittest.TestCase):
    def test_shim_method_not_allowed_is_json_with_no_cache(self):
        shim = LegacyShim("PUT", "/api/whatever", Headers({}), b"")
        shim.run()
        status, headers, body = shim.result()
        self.assertEqual(status, 405)
        payload = json.loads(body.decode())
        self.assertEqual(payload["code"], "method_not_allowed")
        self.assertIn("PUT", payload["error"])
        self.assertTrue(any(k.lower() == "cache-control" for k, _ in headers))

    def test_app_json_errors_and_static_fallback(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        app = create_app(db_path=Path(tmp.name) / "v2.db")
        with TestClient(app) as client:
            r = client.get("/api/health")
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json()["engine"], "fastapi")
            self.assertIn("no-cache", r.headers.get("cache-control", ""))

            r = client.put("/api/health")         # 方法不允许 → JSON 405（非 HTML/detail）
            self.assertEqual(r.status_code, 405)
            self.assertEqual(r.json()["code"], "method_not_allowed")

            r = client.get("/api/sessions/abc/events")   # 未带 token → 401 JSON
            self.assertEqual(r.status_code, 401)
            self.assertEqual(r.json()["code"], "unauthorized")

            self.assertEqual(client.get("/nope-not-here.txt").status_code, 404)


if __name__ == "__main__":
    unittest.main()
