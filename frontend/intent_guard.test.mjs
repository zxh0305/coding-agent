import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createIntentGuardStore } = require("./intent_guard.js");

test("intent_guard: 每个会话严格隔离，A 会话偏航绝不污染 B 会话", () => {
  const store = createIntentGuardStore();
  store.setSession("sess-a", null);
  store.onEvent({
    session_id: "sess-a",
    goal: "列出所有品牌",
    status: "drift",
    drift_reason: "只读任务调用了 write_file",
    suggested_steer: "不要改文件",
  });
  assert.equal(store.getActiveState().effectiveStatus, "drift");

  // 切到会话 B：B 是正常态，绝不能看到 A 的偏航
  store.setSession("sess-b", { goal: "重构终端", status: "aligned" });
  assert.equal(store.getActiveState().goal, "重构终端");
  assert.equal(store.getActiveState().effectiveStatus, "aligned");

  // A 后台继续推送事件，不会影响当前正在看的 B
  const ret = store.onEvent({ session_id: "sess-a", current_action: "仍在写文件", status: "drift", drift_reason: "只读任务调用了 write_file" });
  assert.equal(ret, null);
  assert.equal(store.getActiveState().goal, "重构终端");

  // 切回 A，状态完整保留
  store.setSession("sess-a");
  assert.equal(store.getActiveState().effectiveStatus, "drift");
  assert.equal(store.getActiveState().current_action, "仍在写文件");
});

test("intent_guard: 忽略偏航仅作用于当前会话，且切到新任务时隐藏浮窗", () => {
  const store = createIntentGuardStore();
  store.setSession("sess-a", { goal: "查库", status: "drift", drift_reason: "循环 3 次" });
  store.dismissActive();
  assert.equal(store.getActiveState().effectiveStatus, "aligned");

  store.setSession(null, null);
  assert.equal(store.getActiveState(), null);
});

test("intent_guard: 回合结束后不再持续偏航提醒，且按会话记住展开/收起与忽略状态", () => {
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  const s1 = createIntentGuardStore(fakeStorage);
  s1.setSession("sess-1", { goal: "分析提交", status: "drift", drift_reason: "调研过宽", running: false });
  // 回合已结束（running: false）→ 不再持续偏航提醒
  assert.equal(s1.getActiveState().effectiveStatus, "aligned");
  assert.equal(s1.getActiveState().userCollapsed, null);

  // 用户手动关闭（收起）并忽略
  s1.setCollapsed(true);
  s1.dismissActive();
  assert.equal(s1.getActiveState().userCollapsed, true);

  // 模拟页面刷新/重新打开该会话：从 storage 恢复上次的关闭与忽略状态
  const s2 = createIntentGuardStore(fakeStorage);
  s2.setSession("sess-1", { goal: "分析提交", status: "drift", drift_reason: "调研过宽", running: true });
  assert.equal(s2.getActiveState().userCollapsed, true);
  assert.equal(s2.getActiveState().effectiveStatus, "aligned");

  // 别的会话不受影响
  s2.setSession("sess-2", { goal: "另一任务", status: "drift", drift_reason: "其他原因", running: true });
  assert.equal(s2.getActiveState().userCollapsed, null);
  assert.equal(s2.getActiveState().effectiveStatus, "drift");
});
