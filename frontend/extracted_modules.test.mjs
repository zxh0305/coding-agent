/*
 * R2 拆文件（第 1 步）搬出去的四个模块的测试。
 * 运行：node --test frontend/*.test.mjs
 *
 * 这些模块原先埋在 app.js 里、没法单测；搬出来之后至少要把"装配契约"钉住：
 *   * 每个模块都必须是可注入的工厂（不给 deps 不崩、给了 deps 才对 deps 动手）；
 *   * 定义期副作用只碰注入进来的依赖，不去摸别的全局；
 *   * 抽出去之后，app.js 里不许再出现同名实现（否则就是两份代码漂移）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const { createDeviceMode, isMobileMode, INPUT_PLACEHOLDER } = require("./device_mode.js");
const StallRuntime = require("./stall_runtime.js");
const { createDrafts } = require("./drafts.js");
const { createBubbleActions } = require("./bubble_actions.js");

// ---------- 最小 DOM 造件 ----------
function fakeEl(id, props = {}) {
  const el = {
    id, value: "", placeholder: "", textContent: "", className: "",
    // 真实的 DOMTokenList 会同时反映到元素的 className 上；这里的造件也保持一致，
    // 否则断言 className 时永远拿不到 add 过的类（曾被自己的假 DOM 骗过一轮）。
    classList: {
      contains: (c) => String(props.classes || "").split(" ").includes(c),
      add: (c) => { props.classes = `${props.classes || ""} ${c}`.trim(); },
    },
    dataset: props.dataset || {},
    children: [],
    appendChild(c) { this.children.push(c); },
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    dispatch(type) { for (const fn of this.listeners[type] || []) fn({ stopPropagation() {} }); },
  };
  el.classList.ownerRef = el;
  el.className = props.classes || "";
  // 读 className 时以 classList 的当前内容为准（真实 DOM 里两者是同一份数据）
  Object.defineProperty(el, "className", {
    get: () => props.classes || "",
    set: (v) => { props.classes = v; },
    enumerable: true,
  });
  return el;
}

function fakeEnv({ composer = null } = {}) {
  const els = new Map();
  const get = (id) => { if (!els.has(id)) els.set(id, fakeEl(id)); return els.get(id); };
  const listeners = {};
  const g = {
    els, get, listeners,
    win: {
      innerWidth: 1440,
      addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
    },
    doc: {
      readyState: "complete",
      documentElement: { dataset: {} },
      querySelector: (sel) => (sel === ".composer" ? composer : null),
      createElement: (tag) => fakeEl(tag),
      addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
    },
  };
  return g;
}

// 给被测模块一个干净的全局作业区：createDeviceMode 直接读 document/window，
// 这里临时替换、结束后还原，避免测试之间互相污染。
function withGlobals(fn) {
  const saved = { document: globalThis.document, window: globalThis.window };
  return (g) => {
    // 注意：模块是严格模式的 CJS，`window` 是裸标识符 → 解析到 globalThis.window。
    // 所以必须把 window 挂到 globalThis 上，模块里的 $ / document 才能看到。
    globalThis.document = g.doc;
    globalThis.window = g.win;
    g.win.document = g.doc;
    try { return fn(g); } finally {
      globalThis.document = saved.document;
      globalThis.window = saved.window;
    }
  };
}

// ---------- device_mode ----------
test("device_mode: 按 html[data-mode] 判定，缺省回落到 mode.js", () => {
  withGlobals((g) => {
    g.doc.documentElement.dataset.mode = "mobile";
    assert.equal(isMobileMode(), true);
    g.doc.documentElement.dataset.mode = "desktop";
    assert.equal(isMobileMode(), false);
    delete g.doc.documentElement.dataset.mode;
    g.win.CodingAgentMode = { isMobile: () => true };
    assert.equal(isMobileMode(), true);
    delete g.win.CodingAgentMode;
    assert.equal(isMobileMode(), false);       // innerWidth 1440 > 720
  })(fakeEnv());
});

test("device_mode: 提示语随 composer 状态切换，并监听 modechange", () => {
  const composer = fakeEl("composer", { classes: "" });
  const g = fakeEnv({ composer });
  withGlobals((env) => {
    createDeviceMode({ $: env.get });
    const input = env.get("input");
    assert.equal(input.placeholder, INPUT_PLACEHOLDER.desktop);
    composer.dataset.streaming = "true";
    for (const fn of g.listeners.modechange) fn();
    assert.equal(input.placeholder, "继续输入以排队后续修改");
    composer.dataset.streaming = "false";
    composer.dataset.loading = "true";
    for (const fn of g.listeners.modechange) fn();
    assert.equal(input.placeholder, "正在加载对话，可以先输入，加载完成后发送");
    composer.classList.contains = (c) => c === "archived-locked";
    for (const fn of g.listeners.modechange) fn();
    assert.equal(input.placeholder, "该任务已归档（只读），恢复后可继续对话");
  })(g);
});

// ---------- stall_runtime ----------
test("stall_runtime: 静默秒数从事件时刻起算，noteEventActivity 复位", () => {
  const t0 = Date.now();
  StallRuntime.noteEventActivity();
  assert.ok(StallRuntime.idleSeconds(t0 + 3_400) >= 3, "3.4s 静默应至少算出 3 秒");
  StallRuntime.noteEventActivity();
  assert.equal(StallRuntime.idleSeconds(Date.now()), 0, "刚收到事件时静默 0 秒");
});

test("stall_runtime: 计时器随 streaming 起停，且同一时刻只有一个", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let ticks = 0;
  StallRuntime.syncStallTimer(true, () => ticks++);
  StallRuntime.syncStallTimer(true, () => ticks++);   // 重复调用不应叠第二个定时器
  t.mock.timers.tick(3000);
  assert.equal(ticks, 3);
  StallRuntime.syncStallTimer(false, () => ticks++);
  t.mock.timers.tick(3000);
  assert.equal(ticks, 3, "停止后不再空转");
});

// ---------- drafts ----------
test("drafts: 按会话隔离存取，空草稿不留残留", () => {
  withGlobals((g) => {
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    const d = createDrafts({ inputEl: g.get("input"), currentSession: () => null,
      saveAttachDraft() {}, restoreAttachDraft() {} });
    const input = g.get("input");
    input.value = "A 会话的字";
    d.saveDraft("A");
    input.value = "B 会话的字";
    d.saveDraft("B");
    d.restoreDraft("A");
    assert.equal(input.value, "A 会话的字");
    input.value = "";
    d.saveDraft("A");
    assert.equal(store.has("draft_A"), false, "空草稿应删键而不是存空串");
  })(fakeEnv());
});

test("drafts: 输入时防抖 300ms 存到当前会话", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const g = fakeEnv();
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  withGlobals((env) => {
    let sid = "S1";
    createDrafts({ inputEl: env.get("input"), currentSession: () => sid,
      saveAttachDraft() {}, restoreAttachDraft() {} });
    const input = env.get("input");
    input.value = "改";
    input.dispatch("input");
    input.value = "改好了";
    input.dispatch("input");
    t.mock.timers.tick(299);
    assert.equal(store.size, 0, "防抖期内不落盘");
    sid = "S2";                       // 防抖窗口里切了会话
    t.mock.timers.tick(1);
    // 现有语义：防抖回调在【落盘那一刻】读 currentSession，所以切走以后写入落到
    // 新会话——原样保留，不借这次拆分悄悄改行为（要改另行设计并单独立测）。
    assert.equal(store.get("draft_S2"), "改好了");
    delete globalThis.localStorage;
  })(g);
});

// ---------- bubble_actions ----------
test("bubble_actions: 所有外部能力都走注入，不读全局的 $ / toast", async () => {
  const toasts = [];
  const copied = [];
  let button = null;
  // 全局 $ 故意做成会爆炸：模块若绕过 deps 用了它，这里立刻红。
  // （模块是严格模式 CJS，裸标识符 `$` 解析到 globalThis，而不是测试脚本作用域。）
  globalThis.$ = () => { throw new Error("bubble_actions 直接用了全局 $"); };
  let api;
  try {
    api = createBubbleActions({
      $: ($id) => (button = { id: $id, listeners: {}, addEventListener(t, f) { (this.listeners[t] ||= []).push(f); } }),
      toast: (...a) => toasts.push(a),
      currentSession: () => "sid-123",
      copyText: async (text) => { copied.push(text); return true; },
    });
  } finally {
    delete globalThis.$;
  }
  assert.deepEqual(Object.keys(api).sort(), ["copyIdentifier", "copyText", "makeCopyBtn", "wrapWithActions"]);
  assert.equal(button.id, "copy-session-id", "会话 ID 按钮必须通过注入的 $ 取到");
  for (const fn of button.listeners.click) fn({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 0));     // 点击处理器是 async：等微任务走完再断言
  assert.deepEqual(copied, ["sid-123"]);
  assert.deepEqual(toasts.at(-1), ["已复制会话 ID", "success"]);
});

test("bubble_actions: wrapWithActions 记下对齐方向（用户靠右 / 助手靠左）", () => {
  const g = fakeEnv();
  globalThis.document = g.doc;                     // wrapWithActions 用 document.createElement
  try {
    const api = createBubbleActions({ $: g.get, toast() {}, currentSession: () => null, document: g.doc });
    const user = fakeEl("b", { classes: "bubble user" });
    const wrap = api.wrapWithActions(user, fakeEl("a"));
    assert.equal(wrap.className, "msg-group is-user");
  } finally {
    delete globalThis.document;
  }
});

// ---------- 拆出去之后：app.js 里不许再有同名实现 ----------
test("app.js 不再定义已抽出的实现（防止两份代码漂移）", () => {
  const src = fs.readFileSync(path.join(here, "app.js"), "utf8");
  const moved = [
    "function wrapWithActions", "async function copyText", "async function copyIdentifier",
    "function makeCopyBtn", "function saveDraft", "function restoreDraft",
    "function applyPlaceholder", "function isMobileMode", "function idleSeconds",
  ];
  for (const sig of moved) {
    assert.equal(src.includes(sig), false, `app.js 里仍有 ${sig}，应只保留委托`);
  }
  // 已抽出的模块必须在 index.html 里排在 app.js 之前
  // src 允许带 ?v= 缓存戳（style.css 一直用这个惯例，脚本也开始用了）
  const html = fs.readFileSync(path.join(here, "index.html"), "utf8");
  const at = (f) => html.search(new RegExp(`<script src="${f}(\\?[^"]*)?"></script>`));
  for (const f of ["stall_runtime.js", "device_mode.js", "drafts.js", "bubble_actions.js"]) {
    assert.ok(at(f) > 0, `${f} 未在 index.html 引入`);
    assert.ok(at(f) < at("app.js"), `${f} 必须排在 app.js 之前`);
  }
});
