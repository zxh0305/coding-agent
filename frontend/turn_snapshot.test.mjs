/*
 * turn_snapshot.js 的单测：快照归一、接管判定、轨迹挂载、接入顺序。
 * 运行：node --test frontend/*.test.mjs
 *
 * 这几条规则对应"切回进行中回合"那一类历史 bug：停止按钮停在发送态、过程卡
 * 不展开、双过程卡、计时从 0 重数。现在它们不依赖真实 DOM 与网络即可验证。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { TurnSnapshot: T } = require("./turn_snapshot.js");

const runningSnap = (over = {}) => ({
  state: "running", running: true, user_mid: "u1", started_at: 1000, elapsed_s: 12.5,
  round_no: 3, progress_at: 1010, idle_s: 2.5,
  last_tool: { name: "run_bash", at: 1010 }, pending_permission: null,
  running_trace: [{ type: "round", round: 1 }, { type: "tool_call", name: "run_bash" }],
  checks: [], ...over,
});

// ---------------- 归一 ----------------
test("normalize: 坏数据一律退回 idle，不画错的'运行中'", () => {
  for (const bad of [null, undefined, 42, "x", {}, { state: "weird", running: true }]) {
    const s = T.normalize(bad);
    assert.equal(s.state, "idle", JSON.stringify(bad));
    assert.equal(s.running, false);
  }
});

test("normalize: running 只认 running/waiting/stopping 三种在跑态", () => {
  assert.equal(T.normalize(runningSnap()).running, true);
  assert.equal(T.normalize(runningSnap({ state: "waiting" })).running, true);
  assert.equal(T.normalize(runningSnap({ state: "stopping" })).running, true);
  assert.equal(T.normalize(runningSnap({ state: "done" })).running, false, "终态哪怕带 running:true 也不算在跑");
  assert.equal(T.normalize(runningSnap({ running: false })).running, false);
});

test("normalize: 数字字段类型不对时为 null（不用 0 冒充）", () => {
  const s = T.normalize(runningSnap({ elapsed_s: "12", idle_s: NaN, round_no: undefined }));
  assert.equal(s.elapsedS, null);
  assert.equal(s.idleS, null);
  assert.equal(s.roundNo, null);
});

// ---------------- 接管判定 ----------------
test("planApply: 不在跑时一律不接管（终态交给时间线）", () => {
  assert.equal(T.planApply({ state: "done" }, {}).action, "ignore");
  assert.equal(T.planApply(null, {}).action, "ignore");
});

test("planApply: 有在跑回合而本地无视图 → 接管", () => {
  assert.equal(T.planApply(runningSnap(), { turnMid: null }).action, "adopt");
});

test("planApply: 本地正在实时渲染同一回合 → 跳过（重画会闪）", () => {
  assert.equal(T.planApply(runningSnap(), { turnMid: "u1" }).action, "skip");
});

test("planApply: 服务端轮次与本地不同 → 以服务端为准", () => {
  assert.equal(T.planApply(runningSnap(), { turnMid: "u0" }).action, "supersede");
});

// ---------------- 轨迹挂载 ----------------
test("withRunningTrace: 把快照轨迹挂到本轮用户消息上，且不改入参", () => {
  const msgs = [{ role: "user", mid: "u0" }, { role: "assistant", mid: "a0" }, { role: "user", mid: "u1" }];
  const out = T.withRunningTrace(msgs, runningSnap());
  assert.equal(out[2]._runningTrace.length, 2);
  assert.equal(out[2]._runningStartedAt, 1000);
  assert.equal(msgs[2]._runningTrace, undefined, "入参不能被就地改（历史缓存要复用）");
});

test("withRunningTrace: 不在跑 / 无轨迹 / 找不到本轮消息时不挂", () => {
  const msgs = [{ role: "user", mid: "u1" }];
  assert.equal(T.withRunningTrace(msgs, runningSnap({ state: "done", running: false }))[0]._runningTrace, undefined);
  assert.equal(T.withRunningTrace(msgs, runningSnap({ running_trace: [] }))[0]._runningTrace, undefined);
  assert.equal(T.withRunningTrace(msgs, runningSnap({ user_mid: "nope" }))[0]._runningTrace, undefined);
});

// ---------------- 状态文案 ----------------
test("statusLabel: 等待确认/停止中/运行中各有明确文案", () => {
  assert.equal(T.statusLabel(runningSnap({ state: "waiting" })).label, "等待你确认权限");
  assert.equal(T.statusLabel(runningSnap({ state: "stopping" })).label, "正在停止…");
  const run = T.statusLabel(runningSnap());
  assert.match(run.label, /第 3 轮/);
  assert.match(run.label, /run_bash/);
  assert.equal(T.statusLabel({ state: "idle" }), null);
});

// ---------------- 接入顺序 ----------------
test("attach: 先 apply 快照再开流（顺序即正确性）", async () => {
  const calls = [];
  const r = await T.attach({
    sid: "s1",
    fetchSnapshot: async (sid) => { calls.push("fetch:" + sid); return runningSnap(); },
    apply: (raw) => calls.push("apply:" + raw.state),
    openStream: (sid) => calls.push("stream:" + sid),
    isCurrent: () => true,
  });
  assert.deepEqual(calls, ["fetch:s1", "apply:running", "stream:s1"]);
  assert.equal(r.snap.state, "running");
});

test("attach: apply 收到的是原始响应（不是归一化对象）——防双重归一化", async () => {
  // 回归：曾经 attach 先 normalize 再 apply，而 apply 按契约字段 user_mid 读，
  // 拿到的是已改名的 userMid → 快照被当成 idle 丢弃，切回进行中回合永远画不出来。
  let seen = null;
  await T.attach({
    sid: "s1", fetchSnapshot: async () => runningSnap(),
    apply: (raw) => { seen = raw; }, openStream() {},
  });
  assert.ok(seen, "apply 必须被调用");
  assert.equal(seen.user_mid, "u1", "原始字段名（snake_case）必须保留");
  assert.equal(seen.userMid, undefined, "不能把归一化后的键名交给调用方");
});

test("attach: 快照请求失败也要开流（断网恢复后靠补发）", async () => {
  const calls = [];
  await T.attach({
    sid: "s1",
    fetchSnapshot: async () => { throw new Error("net"); },
    apply: () => calls.push("apply"),
    openStream: () => calls.push("stream"),
  });
  assert.deepEqual(calls, ["stream"]);
});

test("attach: 等待快照期间用户已切走 → 不画、不开流", async () => {
  const calls = [];
  const r = await T.attach({
    sid: "s1",
    fetchSnapshot: async () => runningSnap(),
    apply: () => calls.push("apply"),
    openStream: () => calls.push("stream"),
    isCurrent: () => false,
  });
  assert.deepEqual(calls, []);
  assert.equal(r.skipped, true);
});

// ---------------- 补发定性（bootVerdict）----------------
// 这几条对应真实踩过的两个反向 bug：
//   A) 快照接管画出的回合被误判成"过期" → 反复切会话闪一下、按钮回发送；
//   B) 反过来：从回合中段断线、补发只有尾巴时，一个已结束的回合被当成仍在跑。

const V = (over) => T.bootVerdict({
  caughtUp: { running: false },
  localStreaming: true,
  activeTurnMid: "um-r3",
  completedMids: new Set(),
  sawTurnStart: true,
  ...over,
});

test("bootVerdict: 本页刚提交、服务端还没开始这一回合 → 不判中断（等 turn_start）", () => {
  // 新任务首条消息的实测 bug：POST 立即返回、回合在后台线程起步，caught_up 先到且
  // running=false。此时判中断会清掉回令，随后到达的 turn_start 把气泡和过程卡重画一份。
  assert.equal(V({ activeTurnMid: null, sawTurnStart: false, ownPending: true }).action, "none");
  // 没有待起步的提交时维持原判定
  assert.equal(V({ activeTurnMid: null, sawTurnStart: false }).action, "interrupt");
});

test("bootVerdict: 服务端仍在跑且有回合身份 → 保持生成中", () => {
  const v = V({ caughtUp: { running: true, user_mid: "um-r3" } });
  assert.equal(v.action, "running");
});

test("bootVerdict: 服务端在跑但本地挂着别的回合 identity 也不清掉本地（以服务端为准）", () => {
  const v = V({ caughtUp: { running: true, user_mid: "um-other" } });
  assert.equal(v.action, "running");
});

test("bootVerdict: 服务端在跑而本地没挂 → 也要接上（刷新/换标签页）", () => {
  const v = V({ caughtUp: { running: true, user_mid: "x" }, localStreaming: false });
  assert.equal(v.action, "running");
});

test("bootVerdict: 服务端已无回合、补发完整覆盖本回合 → 正常收尾（不是中断）", () => {
  const v = V({ caughtUp: { running: false, user_mid: "um-r3" } });
  assert.equal(v.action, "settle");
});

test("bootVerdict: 服务端已无回合、时间线证实本回合结束 → 正常收尾", () => {
  const v = V({ caughtUp: { running: false, user_mid: null }, completedMids: new Set(["um-r3"]) });
  assert.equal(v.action, "settle");
});

test("bootVerdict: 服务端已无回合、补发为中段且没看到 turn_start → 不擅断（等后续事件）", () => {
  const v = V({ caughtUp: { running: false, user_mid: null, mid_turn_start: true }, sawTurnStart: false });
  assert.equal(v.action, "none");
});

test("bootVerdict: 服务端已无回合、本回合从没在补发里出现结局 → 判断线中断", () => {
  const v = V({ caughtUp: { running: false, user_mid: null, mid_turn_start: false } });
  assert.equal(v.action, "interrupt");
});

test("bootVerdict: 本地没有进行中回合 → 什么都不做", () => {
  const v = V({ localStreaming: false, activeTurnMid: null, caughtUp: { running: false } });
  assert.equal(v.action, "none");
});

test("bootVerdict: 坏 caught_up 不抛，按'无进行中回合'处理", () => {
  const v = V({ caughtUp: null });
  assert.equal(v.action, "interrupt");
  assert.equal(V({ caughtUp: undefined, localStreaming: false }).action, "none");
});
