"""供应商业务码重试表与 SSE error frame 分类测试。"""
import json
import unittest
from unittest import mock

import agent
import llm_client as lc


class BusinessCodeTests(unittest.TestCase):
    def test_extract_and_classify(self):
        self.assertEqual(lc.extract_business_code({"code": 1302, "message": "限流"}), 1302)
        self.assertEqual(lc.extract_business_code({"error": {"code": "1305"}}), 1305)
        self.assertEqual(lc.extract_business_code({"type": "error", "error": {"type": "insufficient_quota"}}),
                         "insufficient_quota")
        for code in (1120, 1230, 1234, 1302, 1303, 1305, 1312, 2007):
            self.assertEqual(lc.classify_business_code(code), "retry", code)
        for code in (1113, 1261, 1304, 1308, 1311, 1313):
            self.assertEqual(lc.classify_business_code(code), "terminal", code)
        self.assertEqual(lc.classify_business_code("insufficient_quota"), "quota")
        self.assertIsNone(lc.classify_business_code(9999))

    def test_business_error_payload(self):
        e = lc.business_error_from_payload({"code": 1302, "message": "请求过于频繁"})
        self.assertIsInstance(e, lc.ApiBusinessError)
        self.assertTrue(e.retryable)
        self.assertEqual(e.code, 1302)
        terminal = lc.business_error_from_payload({"error": {"code": 1304, "message": "额度用尽"}})
        self.assertFalse(terminal.retryable)
        self.assertFalse(agent._is_transient_stream_error(terminal))
        agent._is_context_overflow_error(terminal)  # 1304 不是超窗
        self.assertFalse(agent._is_context_overflow_error(terminal))
        self.assertTrue(agent._is_context_overflow_error(lc.ApiBusinessError("超窗", 1261, retryable=False)))
        self.assertTrue(agent._is_transient_stream_error(e))

    def test_http_retry_uses_business_code_over_status(self):
        calls = []
        biz_400 = lc.ApiHTTPError(400, json.dumps({"code": 1302, "message": "限流"}))
        def fake(*_a, **_kw):
            calls.append(1)
            if len(calls) == 1:
                raise biz_400
            return "resp"
        with mock.patch.object(lc, "_http_post_json", side_effect=fake), \
             mock.patch.object(lc, "_sleep", lambda s: None):
            got = lc.post_json_with_retry("http://x", {}, {}, 10)
        self.assertEqual(got, "resp")
        self.assertEqual(len(calls), 2)

        terminal_500 = lc.ApiHTTPError(500, json.dumps({"code": 1304, "message": "额度用尽"}))
        with mock.patch.object(lc, "_http_post_json", side_effect=terminal_500) as f, \
             mock.patch.object(lc, "_sleep", lambda s: None):
            with self.assertRaises(lc.ApiHTTPError):
                lc.post_json_with_retry("http://x", {}, {}, 10)
            self.assertEqual(f.call_count, 1)

        quota_429 = lc.ApiHTTPError(429, json.dumps({"error": {"type": "insufficient_quota"}}))
        with mock.patch.object(lc, "_http_post_json", side_effect=quota_429) as f, \
             mock.patch.object(lc, "_sleep", lambda s: None):
            with self.assertRaises(lc.ApiHTTPError):
                lc.post_json_with_retry("http://x", {}, {}, 10)
            self.assertEqual(f.call_count, 1)

    def test_sse_error_frame_raises_business_error(self):
        class FakeResp:
            def __init__(self, lines):
                self.lines = lines
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False
            def __iter__(self):
                return iter(self.lines)
            def close(self):
                pass

        body = [b'data: {"code":1302,"message":"rate limited"}\n']
        client = lc.OpenAIChatClient(api_key="k", base_url="http://x", model="m")
        with mock.patch.object(client, "_post", return_value=FakeResp(body)), \
             mock.patch.object(lc, "_arm_cancel_watchdog", return_value=lambda: None):
            with self.assertRaises(lc.ApiBusinessError) as cm:
                list(client.chat_stream([{"role": "user", "content": "hi"}]))
        self.assertTrue(cm.exception.retryable)
        self.assertEqual(cm.exception.code, 1302)
        self.assertTrue(agent._is_transient_stream_error(cm.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)