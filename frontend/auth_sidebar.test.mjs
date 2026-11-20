/*
 * R2 拆文件：auth.js 与 sidebar_prefs.js 的单测。
 * 运行：node --test frontend/*.test.mjs
 *
 * 这两块此前埋在 app.js 里，只能靠"登录一次、拖一次文件夹"手测。搬出来之后
 * 至少要把它们**真实踩过的坑**钉成用例：
 *   * 登出后 token 必须真的没了（否则 401 之后还在带旧 token 重试）；
 *   * 登出不影响别的 key（多标签页共用一个 localStorage）；
 *   * 损坏的侧栏偏好不能让渲染崩（读到坏 JSON 就当没有）；
 *   * 只剩一个文件夹时不能把顺序表清空（项目换回来时顺序还要在）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** 每个用例一份干净的 localStorage（模块在 require 时就会读它，所以先装再 require）。 */
function freshModules(initial = {}) {
  const store = new Map(Object.entries(initial));
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  for (const p of ["./auth.js", "./sidebar_prefs.js"]) delete require.cache[require.resolve(p)];
  return { store, ...require("./auth.js"), ...require("./sidebar_prefs.js") };
}

// ---------------- auth ----------------
test("auth: 初始化从 localStorage 读回 token 与用户名", () => {
  const { Auth, store } = freshModules({ auth_token: "t1", auth_username: "bob" });
  assert.equal(Auth.getToken(), "t1");
  assert.equal(Auth.getOwner(), "bob");
  assert.deepEqual(Auth.headers(), { Authorization: "Bearer t1" });
  assert.equal(store.get("auth_token"), "t1");
});

test("auth: 登录成功后 token/用户名同时落盘，headers 立即生效", () => {
  const { Auth, store } = freshModules();
  assert.deepEqual(Auth.headers(), {}, "未登录时不带 Authorization 头");
  Auth.adopt("tok-2", "alice");
  assert.equal(store.get("auth_token"), "tok-2");
  assert.equal(store.get("auth_username"), "alice");
  assert.deepEqual(Auth.headers(), { Authorization: "Bearer tok-2" });
});

test("auth: 登出清掉 token 与用户名，但不碰其它 key", () => {
  const { Auth, store } = freshModules({
    auth_token: "t1", auth_username: "bob", sessionSidebarPrefs: "{}", draft___new__: "草稿",
  });
  Auth.clear();
  assert.equal(Auth.getToken(), "");
  assert.equal(Auth.getOwner(), "");
  assert.deepEqual(Auth.headers(), {});
  assert.equal(store.has("auth_token"), false);
  assert.equal(store.has("auth_username"), false);
  assert.equal(store.get("sessionSidebarPrefs"), "{}", "别的键不能被登出误删");
  assert.equal(store.get("draft___new__"), "草稿");
});

test("auth: 登录页模式切换只认 register，文案两两对应", () => {
  const { Auth } = freshModules();
  assert.deepEqual(Auth.setMode("login"), {
    mode: "login", modeLabel: "没有账号？点此注册", submitLabel: "登录",
  });
  assert.deepEqual(Auth.setMode("register"), {
    mode: "register", modeLabel: "已有账号？点此登录", submitLabel: "注册并进入",
  });
  assert.deepEqual(Auth.setMode("垃圾值"), {
    mode: "login", modeLabel: "没有账号？点此注册", submitLabel: "登录",
  });
});

// ---------------- sidebar_prefs ----------------
test("sidebar_prefs: 坏 JSON / 错类型都当没有，不影响默认顺序", () => {
  for (const raw of ["{坏的", "null", '{"order":"不是数组","collapsed":[1,2]}', "[]"]) {
    const { SidebarPrefs } = freshModules({ sessionSidebarPrefs: raw });
    assert.deepEqual(SidebarPrefs.read(), { order: [], collapsed: [] }, `raw=${raw}`);
  }
});

test("sidebar_prefs: 读到超长顺序表时截断到上限", () => {
  const long = Array.from({ length: 600 }, (_, i) => `g${i}`);
  const { SidebarPrefs } = freshModules({ sessionSidebarPrefs: JSON.stringify({ order: long, collapsed: [] }) });
  assert.equal(SidebarPrefs.read().order.length, SidebarPrefs.GROUP_ORDER_MAX);
});

test("sidebar_prefs: 已保存的组按保存次序，新组按名排在后面", () => {
  const { SidebarPrefs } = freshModules();
  // 新组的先后由 labels 的值（显示名所在语言）决定；这里用 ASCII 名让次序与
  // 运行环境的 ICU 排序无关
  const labels = new Map([["b", "Beta"], ["a", "Alpha"], ["old", "Zeta"], ["c", "Gamma"]]);
  const keys = SidebarPrefs.orderGroups(labels, ["old", "ghost", "a"]);
  assert.deepEqual(keys, ["old", "a", "b", "c"],
    "已保存的按保存次序在前；ghost 不在 labels 里应被过滤；没保存过的按名排在其后");
});

test("sidebar_prefs: 只剩一个文件夹时不清空顺序表（项目换回来顺序还在）", () => {
  const prefs = { order: ["p1", "p2", "p3"], collapsed: [] };
  const { SidebarPrefs, store } = freshModules();
  assert.equal(SidebarPrefs.saveOrder(prefs, ["p2"]), null, "单组不落盘");
  assert.equal(store.has(SidebarPrefs.KEY), false);
  // 从没保存过时，哪怕只有一个组也要落盘（否则永远没有起点）
  const saved = SidebarPrefs.saveOrder({ order: [], collapsed: [] }, ["p2"]);
  assert.deepEqual(saved.order, ["p2"]);
});

test("sidebar_prefs: 拖动保存时去掉『其他』并截断到上限", () => {
  const { SidebarPrefs } = freshModules();
  const keys = [...Array.from({ length: 520 }, (_, i) => `g${i}`), SidebarPrefs.UNGROUPED_KEY];
  const saved = SidebarPrefs.saveOrder({ order: ["g0", "g1"], collapsed: [] }, keys);
  assert.equal(saved.order.length, SidebarPrefs.GROUP_ORDER_MAX);
  assert.equal(saved.order.includes(SidebarPrefs.UNGROUPED_KEY), false, "『其他』不参与排序");
});

test("sidebar_prefs: 折叠集合落盘保留最近 N 个，且写盘失败不抛", () => {
  const { SidebarPrefs, store } = freshModules();
  const many = new Set(Array.from({ length: 510 }, (_, i) => `k${i}`));
  const saved = SidebarPrefs.saveCollapsed({ order: [], collapsed: [] }, many);
  assert.equal(saved.collapsed.length, SidebarPrefs.GROUP_ORDER_MAX);
  assert.deepEqual(JSON.parse(store.get(SidebarPrefs.KEY)).collapsed, saved.collapsed);

  globalThis.localStorage.setItem = () => { throw new Error("QuotaExceeded"); };
  assert.doesNotThrow(() => SidebarPrefs.saveCollapsed(saved, many), "配额满只影响持久化，不能炸 UI");
});
