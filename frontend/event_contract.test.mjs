/*
 * 后端事件契约测试
 * =====================================================================
 * 运行：node --test frontend/event_contract.test.mjs
 *
 * 为什么需要它：二期重构时我曾按「常见命名」猜权限事件的字段（写成
 * request_id/name/arguments），而后端实际是 id/tool/input/reason——三个字段
 * 全错，权限卡拿不到任何信息。这类 bug 不会让页面崩，只是悄悄显示不全，
 * 极难发现。
 *
 * 本文件把后端事件协议【按源码里的真实字段】固化成用例：后端改了事件字段
 * 而前端没跟，这里立刻红。协议出处见：
 *   backend/agent.py  run() 的 docstring（事件序列表）
 *   backend/app.py    _run_round() 的 docstring（回合边界事件 + mid 规则）
 *
 * 事件协议（实证）：
 *   turn_start  {nonce, input, atts, user_mid, started_at}  带 user_mid（落库早于发布，
 *                                                           mid 此时已定），前端据此
 *                                                           去重补画用户气泡
 *   round       {round, mid, wrap_up?}                  mid 由 app.py 现生成
 *   reasoning_delta {delta}                             【不带 mid】
 *   answer_delta    {delta, mid}
 *   tool_call   {name, arguments}                       arguments 是 JSON 字符串
 *   tool_result {name, result}
 *   permission_request {id, tool, input, reason, why?}   input 可能是对象；why = 为什么要确认的人话理由
 *   usage       {...prompt_tokens, prompt_tokens_total?, completion_tokens, round?, round_cache_hit_rate?, context_tokens?}
 *   done        {answer, mid, elapsed_s, usage, timing?, stopped?, stopped_reason?}
 *                                                        timing = {llm_total_s, tool_total_s, ttft_avg_s, tps, cache_hit_rate, rounds}
 *   compacted   {summary, prompt_tokens, context}
 *   turn_end    {user_mid}                              mid 在此再次带上
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { blocksFromEvents, createLiveTracker } = require("./blocks.js");

// 一条完整回合的事件流，字段严格照后端协议书写
function fullTurn() {
  return [
    { type: "turn_start", nonce: "abc", input: "改一下 a.py", atts: [] },
    { type: "round", round: 1, mid: "seg1" },
    { type: "reasoning_delta", delta: "先读文件" },
    { type: "answer_delta", mid: "seg1", delta: "我先看一下。" },
    { type: "tool_call", name: "read_file", arguments: '{"path":"a.py"}' },
    { type: "tool_result", name: "read_file", result: '{"ok":true,"result":"..."}' },
    { type: "round", round: 2, mid: "seg2" },
    { type: "answer_delta", mid: "seg2", delta: "改好了。" },
    {
      type: "done", mid: "seg2", answer: "改好了。", elapsed_s: 2.3,
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    },
    { type: "turn_end", user_mid: "useruuid" },
  ];
}

test("契约：完整回合的事件流不产生未知/异常块", () => {
  const blocks = blocksFromEvents(fullTurn());
  const kinds = blocks.map((b) => b.kind);
  assert.deepEqual(kinds, ["user", "process", "answer", "meta"]);
  // process 内的子块类型只应是 note/reasoning/tool
  const proc = blocks.find((b) => b.kind === "process");
  for (const it of proc.items) {
    assert.ok(["note", "reasoning", "tool"].includes(it.kind), "意外的子块类型: " + it.kind);
  }
});

test("契约：turn_start 带 user_mid（前端据此去重补画用户气泡）", () => {
  // 【本用例曾断言反了】原文写着"turn_start 不带 user_mid / 后端此时确实没有
  // mid"——但 backend/services/turn.py 在发 turn_start 时就带上了 user_mid
  // （用户消息落库早于发布，mid 已定），且 app.js 的 alreadyShown 与 blocks.js
  // 的 mid 读取都依赖它。旧断言只是因为 fixture 漏写该字段才"通过"，等于把错误
  // 契约固化进测试：谁照注释去改、删掉 user_mid，多标签页/刷新路径就会重复渲染
  // 用户气泡或漏画输入。
  const blocks = blocksFromEvents([
    { type: "turn_start", nonce: "x", input: "你好", atts: [], user_mid: "useruuid1" },
  ]);
  assert.equal(blocks[0].kind, "user");
  assert.equal(blocks[0].mid, "useruuid1");   // 带上，且被采纳
  assert.equal(blocks[0].text, "你好");
});

test("契约：turn_start 缺 user_mid 时不崩（老数据/降级路径）", () => {
  // 字段缺失要能容错（历史补发的老事件可能没有），只是去重退化为"不去重"
  const blocks = blocksFromEvents([{ type: "turn_start", nonce: "x", input: "你好", atts: [] }]);
  assert.equal(blocks[0].kind, "user");
  assert.equal(blocks[0].mid, null);
  assert.equal(blocks[0].text, "你好");
});

test("契约：reasoning_delta 不带 mid，且不混入 answer", () => {
  const blocks = blocksFromEvents([
    { type: "turn_start", input: "x", atts: [] },
    { type: "round", round: 1, mid: "seg1" },
    { type: "reasoning_delta", delta: "推理内容" }, // 后端刻意不带 mid
    { type: "answer_delta", mid: "seg1", delta: "回答内容" },
    { type: "done", mid: "seg1", answer: "回答内容", elapsed_s: 1 },
  ]);
  const proc = blocks.find((b) => b.kind === "process");
  const reasoning = proc.items.find((i) => i.kind === "reasoning");
  assert.equal(reasoning.text, "推理内容");
  const answer = blocks.find((b) => b.kind === "answer");
  assert.equal(answer.text, "回答内容");
  assert.ok(!answer.text.includes("推理内容"));
});

test("契约：tool_call 的 arguments 是 JSON 字符串，原样传给渲染层", () => {
  const blocks = blocksFromEvents([
    { type: "turn_start", input: "x", atts: [] },
    { type: "tool_call", name: "apply_patch", arguments: '{"path":"a.py","search":"x","replace":"y"}' },
    { type: "tool_result", name: "apply_patch", result: '{"ok":true,"added":1,"removed":1}' },
  ]);
  const tool = blocks.find((b) => b.kind === "process").items.find((i) => i.kind === "tool");
  // 必须是字符串（渲染层 makeToolCallLine 自己 JSON.parse），不是对象
  assert.equal(typeof tool.arguments, "string");
  assert.equal(tool.status, "ok");
});

test("契约：permission_request 用 id/tool/input/reason（input 是对象）", () => {
  // 这是曾被我猜错的字段——本用例专门锁死
  const blocks = blocksFromEvents([
    { type: "turn_start", input: "x", atts: [] },
    { type: "permission_request", id: "req-1", tool: "run_bash", input: { command: "rm -rf x" },
      reason: "高危", why: "会递归删除文件或目录，删除后通常无法恢复" },
  ]);
  const tool = blocks.find((b) => b.kind === "process").items.find((i) => i.kind === "tool");
  assert.equal(tool.name, "run_bash");          // 来自 tool，不是 name
  assert.equal(tool.permission.request_id, "req-1"); // 来自 id，不是 request_id
  assert.equal(tool.permission.reason, "高危");
  assert.equal(tool.permission.why, "会递归删除文件或目录，删除后通常无法恢复");
  // input 是对象 → 序列化成字符串供渲染层用
  assert.equal(typeof tool.arguments, "string");
  assert.deepEqual(JSON.parse(tool.arguments), { command: "rm -rf x" });
});

test("契约：permission_request 的 input 也可能是字符串（不重复序列化）", () => {
  const blocks = blocksFromEvents([
    { type: "turn_start", input: "x", atts: [] },
    { type: "permission_request", id: "r", tool: "run_bash", input: '{"command":"ls"}', reason: "x" },
  ]);
  const tool = blocks.find((b) => b.kind === "process").items.find((i) => i.kind === "tool");
  assert.equal(tool.arguments, '{"command":"ls"}');
});

test("契约：done 带 elapsed_s/usage，转成 meta 块", () => {
  const blocks = blocksFromEvents([
    { type: "turn_start", input: "x", atts: [] },
    { type: "round", round: 1, mid: "s" },
    { type: "answer_delta", mid: "s", delta: "答" },
    { type: "done", mid: "s", answer: "答", elapsed_s: 3.7, usage: { total_tokens: 50 } },
  ]);
  const meta = blocks.find((b) => b.kind === "meta");
  assert.ok(meta);
  assert.equal(meta.elapsed, 3.7);
  assert.equal(meta.usage.total_tokens, 50);
});

test("契约：compacted 带 summary，转成 compact 块", () => {
  const blocks = blocksFromEvents([
    { type: "compacted", summary: "早期摘要", prompt_tokens: 500, context: {} },
  ]);
  assert.equal(blocks[0].kind, "compact");
  assert.equal(blocks[0].summary, "早期摘要");
});

test("契约：turn_end 不产块（只驱动落盘/队列）", () => {
  const before = blocksFromEvents([
    { type: "turn_start", input: "x", atts: [] },
    { type: "round", round: 1, mid: "s" },
    { type: "done", mid: "s", answer: "答", elapsed_s: 1 },
  ]);
  const after = blocksFromEvents([
    { type: "turn_start", input: "x", atts: [] },
    { type: "round", round: 1, mid: "s" },
    { type: "done", mid: "s", answer: "答", elapsed_s: 1 },
    { type: "turn_end", user_mid: "u" },
  ]);
  assert.deepEqual(after.map((b) => b.kind), before.map((b) => b.kind));
});

test("契约：usage 事件不产块（用量已随 done 归入 meta）", () => {
  const blocks = blocksFromEvents([
    { type: "turn_start", input: "x", atts: [] },
    { type: "usage", prompt_tokens: 10, elapsed_s: 0.5 },
  ]);
  assert.ok(!blocks.some((b) => b.kind === "meta"), "usage 不该单独产 meta 块");
});

test("契约：权限流程的真实事件序（无 tool_call，只有 permission_request → tool_result）", () => {
  // 实证自 backend/agent.py 的 _run_round：命中 ask 时不发 tool_call，
  // 直接发 permission_request，用户决定后才发 tool_result。
  // 因此 permission_request 必须【自己建块】，tool_result 再把它回填成终态。
  const events = [
    { type: "turn_start", input: "x", atts: [] },
    { type: "permission_request", id: "req-1", tool: "run_bash", input: { command: "rm x" }, reason: "高危" },
    { type: "tool_result", name: "run_bash", result: '{"ok":false,"error":"权限拒绝：用户拒绝"}' },
  ];
  const tr = createLiveTracker();
  events.forEach((e) => tr.feed(e));
  const st = tr.state();

  // 只有一个工具块（不是 permission_request 一个 + tool_result 又一个）
  const tTools = st.items.filter((i) => i.kind === "tool");
  assert.equal(tTools.length, 1, "权限流程只应产出一个工具块");
  assert.equal(tTools[0].status, "denied");        // 已被结果回填成终态
  assert.equal(tTools[0].permission.request_id, "req-1"); // 权限信息仍在
  assert.equal(tTools[0].name, "run_bash");
  assert.equal(st.steps, 1);                        // 只算一步

  // 纯函数视角必须一致
  const pure = blocksFromEvents(events).find((b) => b.kind === "process");
  const pTools = pure.items.filter((i) => i.kind === "tool");
  assert.equal(pTools.length, 1);
  assert.equal(pTools[0].status, "denied");
  assert.equal(pTools[0].permission.request_id, "req-1");
  assert.deepEqual(
    tTools.map((t) => `${t.name}:${t.status}`),
    pTools.map((t) => `${t.name}:${t.status}`),
  );
});

test("契约：usage 带轮级计时字段（round / round_cache_hit_rate），前端状态条据此显示", () => {
  // 后端 _consume_stream 的 usage 事件新增（2026-10）：round 为当前轮号，
  // round_cache_hit_rate 为本轮缓存命中率（缺省 null，表示该轮无缓存字段）。
  const events = [
    { type: "turn_start", input: "x", atts: [] },
    { type: "usage", prompt_tokens: 1000, completion_tokens: 50, round: 3,
      round_cache_hit_rate: 91.2, cache_hit_rate: 88, context_tokens: 1000 },
  ];
  const blocks = blocksFromEvents(events);
  // usage 仍不单独产块（协议不变），字段由事件流旁路给状态条使用
  assert.ok(!blocks.some((b) => b.kind === "meta"));
});

test("契约：done 带 timing 汇总（模型用时/工具用时/TTFT/TPS），前端浮卡据此显示", () => {
  const events = [
    { type: "turn_start", input: "x", atts: [] },
    { type: "done", mid: "seg1", answer: "好了", elapsed_s: 12.5,
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      timing: { llm_total_s: 9.8, tool_total_s: 0.6, ttft_avg_s: 1.7,
                tps: 206.1, cache_hit_rate: 91, rounds: 3 } },
  ];
  const meta = blocksFromEvents(events).find((b) => b.kind === "meta");
  assert.ok(meta, "done 应产 meta 块");
  // timing 是给状态条/浮卡的旁路字段，不改 meta 块的既有结构
  assert.equal(meta.elapsed, 12.5);
});

test("契约：turn_changes 产出 changes 块（本回合文件改动，位于 done 与 turn_end 之间）", () => {
  // 后端 services/turn.py 在 turn_end 前发布 {type:"turn_changes",
  // user_mid, base, stat, diff, truncated}（snapshot.diff 的输出）。
  const events = [
    { type: "turn_start", input: "改 a.py", atts: [] },
    { type: "round", round: 1, mid: "seg1" },
    { type: "done", mid: "seg1", answer: "改好了", elapsed_s: 1,
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
    { type: "turn_changes", user_mid: "useruuid", base: "abc",
      stat: " a.py | 2 +-", diff: "--- a/a.py\n+++ b/a.py\n-old\n+new\n",
      truncated: false },
    { type: "turn_end", user_mid: "useruuid" },
  ];
  const blocks = blocksFromEvents(events);
  const ch = blocks.find((b) => b.kind === "changes");
  assert.ok(ch, "turn_changes 应产 changes 块");
  assert.equal(ch.truncated, false);
  assert.match(ch.diff, /\+new/);
  assert.match(ch.stat, /a\.py/);
  // 不打扰 answer 游标：回答块仍只有一个且在 changes 之前
  const idxAnswer = blocks.findIndex((b) => b.kind === "answer");
  assert.ok(idxAnswer >= 0 && idxAnswer < blocks.indexOf(ch));
});
