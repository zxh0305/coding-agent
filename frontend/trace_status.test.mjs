/*
 * trace_status.js 的单测：过程条摘要行的计时/步数/防闪。
 * 运行：node --test frontend/*.test.mjs
 *
 * 这些规则原先长在 app.js 的 traceTick 里、与 DOM 写在一起，只能手点验证。
 * 其中"防闪"曾是真 bug：git 之类秒回的命令让"深度思考→命令→深度思考"每秒
 * 切好几次，摘要行肉眼可见地闪。现在按时间戳断言，边界可钉死。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { TraceStatus: T } = require("./trace_status.js");

// ---------------- 时长 ----------------
test("fmtElapsed: 一律取整到秒（无小数），满 60 换分", () => {
  assert.equal(T.fmtElapsed(0), "0 秒");
  assert.equal(T.fmtElapsed(3.14), "3 秒");
  assert.equal(T.fmtElapsed(9.99), "10 秒");
  assert.equal(T.fmtElapsed(42.6), "43 秒");
  assert.equal(T.fmtElapsed(59.6), "1 分 0 秒", "59.6 秒四舍五入进位到 1 分 0 秒，不出现 60 秒");
  assert.equal(T.fmtElapsed(60), "1 分 0 秒");
  assert.equal(T.fmtElapsed(125.4), "2 分 5 秒");
  assert.equal(T.fmtElapsed(undefined), "0 秒", "缺值当 0，不能显示 NaN 秒");
});

// ---------------- 状态选择 / 防闪 ----------------
test("pickDoing: 正在执行的工具直接切换，不受防闪限制", () => {
  const r = T.pickDoing({ current: "run_bash", phase: "深度思考中…", last: "深度思考中…", lastAt: 1000, now: 1100 });
  assert.equal(r.doing, "run_bash");
  assert.equal(r.last, "run_bash");
  assert.equal(r.lastAt, 1100);
});

test("pickDoing: 阶段文案在防闪窗口内不被取代（上一状态延续）", () => {
  const r = T.pickDoing({ current: "", phase: "深度思考中…", last: "✓ 命令完成", lastAt: 1000, now: 1500 });
  assert.equal(r.doing, "✓ 命令完成", "停留不满 2 秒：延续，不闪");
  assert.equal(r.lastAt, 1000, "延续时不刷新起始时刻，窗口照旧计");
});

test("pickDoing: 恰好到达窗口边界后允许切换", () => {
  const r = T.pickDoing({ current: "", phase: "深度思考中…", last: "✓ 命令完成", lastAt: 1000, now: 3000 });
  assert.equal(r.doing, "深度思考中…");
  assert.equal(r.lastAt, 3000);
});

test("pickDoing: 同一文案重复出现不刷新起始时刻", () => {
  const r = T.pickDoing({ current: "", phase: "深度思考中…", last: "深度思考中…", lastAt: 1000, now: 5000 });
  assert.equal(r.doing, "深度思考中…");
  assert.equal(r.lastAt, 1000);
});

test("pickDoing: 没有任何状态时为 undefined（摘要行不带前缀）", () => {
  const r = T.pickDoing({ current: "", phase: "", last: null, lastAt: 0, now: 10 });
  assert.equal(r.doing, "");
});

// ---------------- 摘要整句 ----------------
test("summaryLine: 有工具步显示'已工作'，纯思考显示'已思考'", () => {
  assert.equal(T.summaryLine({ doing: "run_bash", elapsedSec: 12.3, steps: 3 }), "run_bash · 已工作 12 秒 · 3 步");
  assert.equal(T.summaryLine({ doing: "深度思考中…", elapsedSec: 4.21, steps: 0 }), "深度思考中… · 已思考 4 秒 · 0 步");
  assert.equal(T.summaryLine({ doing: "", elapsedSec: 0, steps: 0 }), "已思考 0 秒 · 0 步");
});

// ---------------- 计时起点 ----------------
test("startOf: 本地起点优先，其次服务端起点，都没有时 0", () => {
  assert.equal(T.startOf({ qStart: 500, trackerStartedAt: 100 }), 500);
  assert.equal(T.startOf({ qStart: 0, trackerStartedAt: 100 }), 100);
  assert.equal(T.startOf({}), 0);
});
