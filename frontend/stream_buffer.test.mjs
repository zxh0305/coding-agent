/*
 * stream_buffer.js 的单测：合帧、分桶、丢弃、晚到帧。
 * 运行：node --test frontend/*.test.mjs
 *
 * 重点是"丢弃"：done 事件带着完整回答覆盖 DOM 之后，若之前排的合帧回调还在
 * 队列里，就会把旧增量追加到新内容后面（历史 bug："本轮回答与流式内容不一致"）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createStreamBuffer } = require("./stream_buffer.js");

/** 手动驱动的合帧调度器：记录排了几个回调，按需执行。 */
function manualScheduler() {
  const queue = [];
  const schedule = (fn) => { queue.push(fn); return queue.length; };
  const runAll = () => { const jobs = queue.splice(0); for (const fn of jobs) fn(); };
  return { schedule, runAll, get queued() { return queue.length; } };
}

test("push: 同一帧内多次增量合并，且只排一次帧", () => {
  const s = manualScheduler();
  const buf = createStreamBuffer({ schedule: s.schedule });
  buf.push("answer", "m1", "你");
  buf.push("answer", "m1", "好");
  buf.push("answer", "m1", "！");
  assert.equal(s.queued, 1, "多次 push 只排一帧");
  s.runAll();
  assert.deepEqual(buf.peek(), { answers: [], thinking: "" }, "帧回调已把缓冲取走");
});

test("flush: 按 mid 分桶，保持插入顺序", () => {
  const buf = createStreamBuffer({ schedule: () => 0 });
  buf.push("answer", "m1", "A");
  buf.push("thinking", null, "想");
  buf.push("answer", "m2", "B");
  buf.push("answer", "m1", "C");
  buf.push("thinking", null, "一下");
  const got = [];
  const snap = buf.flush((mid, text) => got.push([mid, text]), (t) => got.push(["think", t]));
  assert.deepEqual(snap.answers, [["m1", "AC"], ["m2", "B"]], "同 mid 合并、跨 mid 分开、顺序稳定");
  assert.equal(snap.thinking, "想一下");
  assert.deepEqual(got, [["m1", "AC"], ["m2", "B"], ["think", "想一下"]]);
});

test("flush: 空缓冲返回 null（调用方不必写 DOM）", () => {
  const buf = createStreamBuffer({ schedule: () => 0 });
  assert.equal(buf.flush(), null);
  buf.push("answer", "m1", "");
  assert.equal(buf.flush(), null, "空字符串不算内容");
});

test("onFlush: 排帧回调会调用宿主传入的刷 DOM 函数（防止空调 flush 吞掉所有流式文本）", () => {
  const s = manualScheduler();
  let calls = 0;
  const got = [];
  const buf = createStreamBuffer({
    schedule: s.schedule,
    onFlush: () => {
      calls++;
      buf.flush((mid, text) => got.push([mid, text]));
    },
  });
  buf.push("answer", "m1", "流式");
  buf.push("answer", "m1", "输出");
  s.runAll();
  assert.equal(calls, 1);
  assert.deepEqual(got, [["m1", "流式输出"]]);
});

test("discard: 丢弃后晚到的帧回调什么都不写（防旧增量追加到权威回答后面）", () => {
  const s = manualScheduler();
  const buf = createStreamBuffer({ schedule: s.schedule });
  buf.push("answer", "m1", "旧的半截");
  buf.discard();
  const got = [];
  s.runAll();                       // done 之后 rAF 才执行
  assert.equal(buf.flush((mid) => got.push(mid)), null);
  assert.deepEqual(got, [], "晚到的帧不能把旧文本写回去");
});

test("discard: 清干净后可以重新排帧", () => {
  const s = manualScheduler();
  const buf = createStreamBuffer({ schedule: s.schedule });
  buf.push("answer", "m1", "a");
  s.runAll();
  buf.push("answer", "m1", "b");
  assert.equal(s.queued, 1, "上一帧跑完后可以再次排帧");
  s.runAll();
  const snap = buf.flush();
  assert.equal(snap, null, "内容已在帧回调里取走");
});

test("pending: 反映是否有未刷内容", () => {
  const s = manualScheduler();
  const buf = createStreamBuffer({ schedule: s.schedule });
  assert.equal(buf.pending, false);
  buf.push("thinking", null, "x");
  assert.equal(buf.pending, true);
  s.runAll();
  assert.equal(buf.pending, false);
});

test("smooth: 开启 60fps 匀帧吐字后，大块突发会分多帧平滑释放且完整无损（含中文与 emoji）", () => {
  const s = manualScheduler();
  const frames = [];
  const buf = createStreamBuffer({
    smooth: true,
    schedule: s.schedule,
    onFlush: () => {
      buf.flush((_mid, chunk) => frames.push(chunk));
    },
  });
  const text = "这是一段上游突发返回的中文流式回复内容🚀，应当平滑分多帧吐出而绝不截断。";
  buf.push("answer", "m1", text);
  let guard = 0;
  while (s.queued > 0 && guard++ < 50) s.runAll();
  assert.ok(frames.length >= 4, `应分多帧平滑释放，实际仅 ${frames.length} 帧`);
  assert.equal(frames.join(""), text, "拼接结果必须与原文逐字一致（零截断）");
});
