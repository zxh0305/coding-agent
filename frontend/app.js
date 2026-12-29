/* 前端逻辑：任务列表、常驻事件流对话、执行过程时间线、模型/工作区/上下文工具栏。
   原生 JS，无框架、无构建步骤。 */

const $ = (id) => document.getElementById(id);
const chatEl = $("chat");
const inputEl = $("input");

// 应用级共享状态。R2 拆文件前这些声明挂在「设备模式」节顶部，那段搬去
// device_mode.js 后它们留在这里继续当门面——currentSession 是全文件最热的读取点
// （100+ 处），下次拆分也只把"读它的叶子模块"改成注入 getter，变量本身留在这。
// 注意：删本节里任何一行之前先 grep，单测和静态检查都发现不了缺声明（只用真机会炸）。
let messageSkillRequest = 0, messageSkillTrigger = null, messageSkillBody = "";
let messageSkillRetry = null;
let executionPhase = "";
let workspacePending = false, workspaceGeneration = 0;
let chatLoading = false, connectionState = "idle";
let sessionViewVersion = 0; // Invalidates asynchronous work when the chat view changes.
let currentSession = null;   // 当前任务（会话）id；null = 将开新任务
// 上次打开的会话 id 持久化：刷新页面后回到原来的任务，而不是落回"新任务"。
// 用户显式点新建任务、或把当前任务删掉时清空（见 rememberSession 调用点）。
const LAST_SESSION_KEY = "lastSessionId";
function rememberSession(id) {
  if (id) localStorage.setItem(LAST_SESSION_KEY, String(id));
  else localStorage.removeItem(LAST_SESSION_KEY);
}
let streaming = false;       // 正在生成回答：此时发送按钮变身停止按钮（由 turn_start/turn_end 事件驱动）
let pendingProjectPath = null;  // 项目组头「＋」/chip 预选的项目：首条消息建会话时绑定
                                // （必须在顶层求值前就位：newTask 在初始化阶段调用就会读它）

let contextWindow = 262144;  // 上下文容量显示上限（/api/config 提供）
let usageNow = null;         // 最近一次 usage 事件（含上下文构成）

// ---------- 登录状态（状态部分见 auth.js） ----------
// token / 用户名 / 登录页模式归 auth.js 所有（单一来源）；本文件只保留同步出来的
// 旧全局名，供几十处 `authToken === sendToken` 这样的快照比较继续使用。
// 这样写而不是把它们全改成函数调用：那些比较点只关心"值有没有变"，改成函数反而
// 每一处都要重新审一遍语义。等渲染层拆分时再统一收口。
let authToken = Auth.getToken();
let who = Auth.getOwner();
let loginMode = Auth.getMode();     // "login" | "register"（由 setLoginMode 透传）

function authHeaders() {
  return Auth.headers();
}

function setWho(name) {
  // 左下角头像取用户名首字符；设置面板同步
  who = Auth.setOwner(name);
  if (window.SkillUI && who) SkillUI.refresh();
  const initial = (who || "牛").slice(0, 1);
  $("user-avatar").textContent = initial;
  $("user-name").textContent = who || "—";
  $("pop-avatar").textContent = initial;
  $("pop-name").textContent = who || "—";
}

function showLogin() {
  window.ProjectContextUI?.close();
  sessionViewVersion++;
  if (window.ExperimentsUI) window.ExperimentsUI.close();
  if (window.SkillUI) SkillUI.reset();
  if (window.CliEngines) CliEngines.setSession(null);
  Auth.clear();
  authToken = "";
  who = "";
  currentSession = null;      // 下一个登录者不能沿用上一个用户的任务 id
  rememberSession(null);       // 持久化的最近会话一并作废，跨用户不串任务
  chatEl.innerHTML = "";
  pendingQueue = [];          // 排队消息也作废（它们属于上一个用户的任务）
  renderQueueBar();
  closeEvents();              // 事件流属于上一个登录者，立即断开
  resetStreamState();         // 流式状态同样属于上一个用户/任务
  $("login-error").textContent = "";
  $("layout").classList.add("hidden");     // 隐藏对话页
  $("login-page").classList.remove("hidden");  // 显示独立登录页
  $("login-user").focus();
}

function setLoginMode(mode) {
  const r = Auth.setMode(mode);
  loginMode = r.mode;
  $("login-mode").textContent = r.modeLabel;
  $("login-submit").textContent = r.submitLabel;
  $("login-error").textContent = "";
}

async function submitLogin() {
  const username = $("login-user").value.trim();
  const password = $("login-pass").value;
  const errEl = $("login-error");
  errEl.textContent = "";
  $("login-submit").disabled = true;
  try {
    const data = await api(`/api/auth/${loginMode}`, {
      method: "POST",
      body: JSON.stringify({ username, password }),
    });
    Auth.adopt(data.token, data.username);
    authToken = data.token;     // 同步本文件的旧全局名（见本节说明）
    who = data.username;
    $("login-page").classList.add("hidden");
    $("login-pass").value = "";
    boot();
  } catch (e) {
    errEl.textContent = e.message;
  } finally {
    $("login-submit").disabled = false;
  }
}

// ---------- 后端 API 封装 ----------
async function api(path, options = {}) {
  let resp;
  try {
    resp = await fetch(path, {
      // headers 必须合并而不是被 ...options 整体覆盖：批量删除/恢复等调用
      // 会传自己的 headers（Content-Type），若覆盖则丢掉 Authorization，
      // 请求 401 → 前端误判"登录失效"直接弹登录层（表现为批量操作就掉线）。
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(),
        ...options.headers,
      },
    });
  } catch (e) {
    // fetch 抛错基本只有一种情况：后端没启动或地址不通
    throw new Error("无法连接后端服务，请先运行 python3 backend/app.py 再刷新页面");
  }
  // 401 = 未登录/掉线：弹登录层（auth 接口自身除外，那里 401 是密码错误）
  if (resp.status === 401 && !path.startsWith("/api/auth/")) {
    showLogin();
    throw new Error("未登录或登录已失效");
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw Object.assign(new Error(data.error || `HTTP ${resp.status}`), {status: resp.status});
  return data;
}

// ---------- 小工具 ----------
// Markdown 渲染引擎在 md.js（marked+DOMPurify+hljs，加载顺序见 index.html）；
// 这里只保留调用方。小工具（格式化/JSON 美化等）继续在本文件。


// ---------- live_trace 的状态：模块顶层访问器 ----------
// live_trace.js 把 28 个可变状态与 35 个函数收进了 createLiveTrace 的闭包，本文件
// 仍有几百处直接读写它们。做法：在这里把每个名字挂成 globalThis 上的访问器，
// 指回控制器同一份值——**没有第二份副本**，不存在两边漂移。
//
// 三个必须知道的细节（都踩过）：
//   1. 必须写在模块顶层、且用 var 占位：经典脚本里 `let` 无法被 defineProperty 覆盖，
//      而 var 与全局属性是同一个绑定。放在函数里（哪怕在 DOMContentLoaded 前调用）
//      也不行——本文件顶层代码就会读这些状态。
//   2. **装配前返回中性空值而不是抛错**：本文件初始化阶段就会调 resetStreamState
//      （clearInterval(metaTimer) 等），抛错会直接白屏。
//   3. 对外赋值**尽力转给控制器**：装配前赋的值会丢（那时对象还不存在），所以凡是
//      初始化期就该有初值、且装配前后都会被写的状态（见 RETURN_BEFORE_WIRING），
//      直接留在本文件里当桥接变量——它是唯一副本，控制器只借不存。

// 装配前写入必须保留的状态：本文件顶层/初始化期写，控制器在装配时才创建。
// 这些放在这里作为唯一副本（控制器不持有），所以不存在"装配前赋值丢失"。
function liveTraceGet(name) {
  if (!liveTrace) return null;
  const api = liveTrace[name];
  // 访问器是 { get, set } 字面量：get/set 是**自有**属性。Map/Set 实例的方法挂在
  // 原型上——不能拿"有没有 get 方法"判定，否则 Map 状态（subagentCards）会被误当
  // 访问器、调 map.get() 返回 undefined（实测导致 turn_start 分支中断）。
  // 访问器是 { get[, set] } 字面量：get 是**自有**属性。判定不能看原型方法
  // （Map/Set 的 get/set 在原型上），也不能要求同时有 set（只读访问器如
  // subagentCards 没有 set——缺这一条会让 turn_start 分支在 subagentCards.clear()
  // 处中断，metaTimer/setStreaming/qStart 全部不执行，摘要永远停在"0 秒"）。
  // 还要看 get 的形参个数：访问器的 get() 无参；ProcGroups 这类带 get(box, kind)
  // 方法的对象会被误当访问器，reasoning_delta 时 ProcGroups.sync 直接炸在 get() 里。
  const isAccessor = api && typeof api === "object" &&
    Object.prototype.hasOwnProperty.call(api, "get") && api.get.length === 0;
  return isAccessor ? api.get() : api;
}
function liveTraceSet(name, v) {
  if (!liveTrace) return;
  const api = liveTrace[name];
  if (api && typeof api === "object" && typeof api.set === "function") api.set(v);
}

Object.defineProperty(globalThis, "ProcGroups", { configurable: true, enumerable: false,
  get: () => liveTraceGet("ProcGroups") });
Object.defineProperty(globalThis, "TOOL_ICONS", { configurable: true, enumerable: false,
  get: () => liveTraceGet("TOOL_ICONS") });
Object.defineProperty(globalThis, "TOOL_KIND", { configurable: true, enumerable: false,
  get: () => liveTraceGet("TOOL_KIND") });
Object.defineProperty(globalThis, "TRACE_MIN_STATE_MS", { configurable: true, enumerable: false,
  get: () => liveTraceGet("TRACE_MIN_STATE_MS") });
Object.defineProperty(globalThis, "appendTrace", { configurable: true, enumerable: false,
  get: () => liveTraceGet("appendTrace") });
Object.defineProperty(globalThis, "applySubagentEvent", { configurable: true, enumerable: false,
  get: () => liveTraceGet("applySubagentEvent") });
Object.defineProperty(globalThis, "autoThinkOpen", { configurable: true, enumerable: false,
  get: () => liveTraceGet("autoThinkOpen"), set: (v) => { liveTraceSet("autoThinkOpen", v); } });
Object.defineProperty(globalThis, "buildArgsBody", { configurable: true, enumerable: false,
  get: () => liveTraceGet("buildArgsBody") });
Object.defineProperty(globalThis, "buildDiffBody", { configurable: true, enumerable: false,
  get: () => liveTraceGet("buildDiffBody") });
Object.defineProperty(globalThis, "buildPermissionBody", { configurable: true, enumerable: false,
  get: () => liveTraceGet("buildPermissionBody") });
Object.defineProperty(globalThis, "curMid", { configurable: true, enumerable: false,
  get: () => liveTraceGet("curMid"), set: (v) => { liveTraceSet("curMid", v); } });
Object.defineProperty(globalThis, "curRoundNo", { configurable: true, enumerable: false,
  get: () => liveTraceGet("curRoundNo"), set: (v) => { liveTraceSet("curRoundNo", v); } });
Object.defineProperty(globalThis, "decorateWriteCard", { configurable: true, enumerable: false,
  get: () => liveTraceGet("decorateWriteCard") });
Object.defineProperty(globalThis, "editBox", { configurable: true, enumerable: false,
  get: () => liveTraceGet("editBox"), set: (v) => { liveTraceSet("editBox", v); } });
Object.defineProperty(globalThis, "editBoxEl", { configurable: true, enumerable: false,
  get: () => liveTraceGet("editBoxEl") });
Object.defineProperty(globalThis, "ensureTrace", { configurable: true, enumerable: false,
  get: () => liveTraceGet("ensureTrace") });
Object.defineProperty(globalThis, "historyCompletedMids", { configurable: true, enumerable: false,
  get: () => liveTraceGet("historyCompletedMids"), set: (v) => { liveTraceSet("historyCompletedMids", v); } });
Object.defineProperty(globalThis, "historyMids", { configurable: true, enumerable: false,
  get: () => liveTraceGet("historyMids"), set: (v) => { liveTraceSet("historyMids", v); } });
Object.defineProperty(globalThis, "isEditTool", { configurable: true, enumerable: false,
  get: () => liveTraceGet("isEditTool") });
Object.defineProperty(globalThis, "liveBubble", { configurable: true, enumerable: false,
  get: () => liveTraceGet("liveBubble"), set: (v) => { liveTraceSet("liveBubble", v); } });
Object.defineProperty(globalThis, "liveMsgs", { configurable: true, enumerable: false,
  get: () => liveTraceGet("liveMsgs"), set: (v) => { liveTraceSet("liveMsgs", v); } });
Object.defineProperty(globalThis, "liveTracker", { configurable: true, enumerable: false,
  get: () => liveTraceGet("liveTracker"), set: (v) => { liveTraceSet("liveTracker", v); } });
Object.defineProperty(globalThis, "makeToolCallLine", { configurable: true, enumerable: false,
  get: () => liveTraceGet("makeToolCallLine") });
Object.defineProperty(globalThis, "makeToolResultLine", { configurable: true, enumerable: false,
  get: () => liveTraceGet("makeToolResultLine") });
Object.defineProperty(globalThis, "markTraceTurn", { configurable: true, enumerable: false,
  get: () => liveTraceGet("markTraceTurn") });
Object.defineProperty(globalThis, "metaEl", { configurable: true, enumerable: false,
  get: () => liveTraceGet("metaEl"), set: (v) => { liveTraceSet("metaEl", v); } });
Object.defineProperty(globalThis, "metaTimer", { configurable: true, enumerable: false,
  get: () => liveTraceGet("metaTimer"), set: (v) => { liveTraceSet("metaTimer", v); } });
Object.defineProperty(globalThis, "noteBox", { configurable: true, enumerable: false,
  get: () => liveTraceGet("noteBox"), set: (v) => { liveTraceSet("noteBox", v); } });
Object.defineProperty(globalThis, "orderTraceSections", { configurable: true, enumerable: false,
  get: () => liveTraceGet("orderTraceSections") });
Object.defineProperty(globalThis, "pendingCalls", { configurable: true, enumerable: false,
  get: () => liveTraceGet("pendingCalls"), set: (v) => { liveTraceSet("pendingCalls", v); } });
Object.defineProperty(globalThis, "permissionCards", { configurable: true, enumerable: false,
  get: () => liveTraceGet("permissionCards"), set: (v) => { liveTraceSet("permissionCards", v); } });
Object.defineProperty(globalThis, "placeholderOpen", { configurable: true, enumerable: false,
  get: () => liveTraceGet("placeholderOpen"), set: (v) => { liveTraceSet("placeholderOpen", v); } });
Object.defineProperty(globalThis, "procBox", { configurable: true, enumerable: false,
  get: () => liveTraceGet("procBox"), set: (v) => { liveTraceSet("procBox", v); } });
Object.defineProperty(globalThis, "procBoxEl", { configurable: true, enumerable: false,
  get: () => liveTraceGet("procBoxEl") });
Object.defineProperty(globalThis, "recordCompletedHistory", { configurable: true, enumerable: false,
  get: () => liveTraceGet("recordCompletedHistory") });
Object.defineProperty(globalThis, "resetPinMeters", { configurable: true, enumerable: false,
  get: () => liveTraceGet("resetPinMeters") });
Object.defineProperty(globalThis, "roundNeedHead", { configurable: true, enumerable: false,
  get: () => liveTraceGet("roundNeedHead"), set: (v) => { liveTraceSet("roundNeedHead", v); } });
Object.defineProperty(globalThis, "showPermissionCard", { configurable: true, enumerable: false,
  get: () => liveTraceGet("showPermissionCard") });
Object.defineProperty(globalThis, "subagentBox", { configurable: true, enumerable: false,
  get: () => liveTraceGet("subagentBox"), set: (v) => { liveTraceSet("subagentBox", v); } });
Object.defineProperty(globalThis, "subagentCardFor", { configurable: true, enumerable: false,
  get: () => liveTraceGet("subagentCardFor") });
Object.defineProperty(globalThis, "subagentCards", { configurable: true, enumerable: false,
  get: () => liveTraceGet("subagentCards") });
Object.defineProperty(globalThis, "syncEditBox", { configurable: true, enumerable: false,
  get: () => liveTraceGet("syncEditBox") });
Object.defineProperty(globalThis, "thinkBox", { configurable: true, enumerable: false,
  get: () => liveTraceGet("thinkBox"), set: (v) => { liveTraceSet("thinkBox", v); } });
Object.defineProperty(globalThis, "thinkSeg", { configurable: true, enumerable: false,
  get: () => liveTraceGet("thinkSeg"), set: (v) => { liveTraceSet("thinkSeg", v); } });
Object.defineProperty(globalThis, "toolCallLine", { configurable: true, enumerable: false,
  get: () => liveTraceGet("toolCallLine") });
Object.defineProperty(globalThis, "toolDoingLabel", { configurable: true, enumerable: false,
  get: () => liveTraceGet("toolDoingLabel") });
Object.defineProperty(globalThis, "toolResultLine", { configurable: true, enumerable: false,
  get: () => liveTraceGet("toolResultLine") });
Object.defineProperty(globalThis, "traceCloseAtEnd", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceCloseAtEnd") });
Object.defineProperty(globalThis, "traceCurrent", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceCurrent"), set: (v) => { liveTraceSet("traceCurrent", v); } });
Object.defineProperty(globalThis, "traceCurrentFromTracker", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceCurrentFromTracker") });
Object.defineProperty(globalThis, "qStart", { configurable: true, enumerable: false,
  get: () => liveTraceGet("qStart"), set: (v) => { liveTraceSet("qStart", v); } });
Object.defineProperty(globalThis, "traceEl", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceEl"), set: (v) => { liveTraceSet("traceEl", v); } });
Object.defineProperty(globalThis, "traceLast", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceLast"), set: (v) => { liveTraceSet("traceLast", v); } });
Object.defineProperty(globalThis, "traceLastAt", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceLastAt"), set: (v) => { liveTraceSet("traceLastAt", v); } });
Object.defineProperty(globalThis, "traceLine", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceLine") });
Object.defineProperty(globalThis, "traceLineInto", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceLineInto") });
Object.defineProperty(globalThis, "traceOpenForThinking", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceOpenForThinking") });
Object.defineProperty(globalThis, "tracePhase", { configurable: true, enumerable: false,
  get: () => liveTraceGet("tracePhase"), set: (v) => { liveTraceSet("tracePhase", v); } });
Object.defineProperty(globalThis, "traceStart", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceStart") });
Object.defineProperty(globalThis, "traceTick", { configurable: true, enumerable: false,
  get: () => liveTraceGet("traceTick") });
Object.defineProperty(globalThis, "turnStartFromEvent", { configurable: true, enumerable: false,
  get: () => liveTraceGet("turnStartFromEvent") });
Object.defineProperty(globalThis, "userClosedGroups", { configurable: true, enumerable: false,
  get: () => liveTraceGet("userClosedGroups"), set: (v) => { liveTraceSet("userClosedGroups", v); } });
Object.defineProperty(globalThis, "userToggledTrace", { configurable: true, enumerable: false,
  get: () => liveTraceGet("userToggledTrace"), set: (v) => { liveTraceSet("userToggledTrace", v); } });
Object.defineProperty(globalThis, "watchUserToggle", { configurable: true, enumerable: false,
  get: () => liveTraceGet("watchUserToggle") });

let liveTrace = null;   // 装配后指向 createLiveTrace 的返回值；下面的访问器经它取状态。
// 控制器里少数几个调用点通过 `g(name)` 取本文件仍保留的函数/变量（贴底、通知、api…）。
// 用查表而不是 eval：名字集合固定，拼错会在装配期直接抛 ReferenceError。
// 时长格式化：底层在 trace_status.js。保留函数声明（可提升）：顶层对象字面量
// 与事件处理都会引用，const 会踩 TDZ（实测）。
function fmtElapsed(sec) { return TraceStatus.fmtElapsed(sec); }

const LIVE_TRACE_LOOKUP = {
  api: () => api,
  notifyDesktop: () => notifyDesktop,
  demoteLiveBubbleToTrace: () => demoteLiveBubbleToTrace,
  flushStreamBuffers: () => flushStreamBuffers,
  pinInside: () => pinInside,
  bindBoxScroll: () => bindBoxScroll,
  boxIsSticky: () => boxIsSticky,
  summarize: () => summarize,
  prettyJson: () => prettyJson,
  pinMeter: () => pinMeter,
  TraceStatus: () => TraceStatus,
  scrollBottom: () => scrollBottom,
  activeTurnMid: () => activeTurnMid,
};

// ---------- 拆出去的模块：委托与装配 ----------
// live_trace.js 持有的名字在下面统一用访问器挂回来（见 wireLiveTrace）。
// R2 拆文件第 1 步。以下四类东西搬到了独立模块，但在本文件里**保持同名**，
// 其余几百处调用点一行都不改；后续步骤再逐块改成显式依赖。
//
//   device_mode.js     isMobileMode / INPUT_PLACEHOLDER（模块级全局）；applyPlaceholder（委托）
//   stall_runtime.js   STALL_HINT_SECONDS / lastEventAt / idleSeconds（全局绑定，无需委托）
//   bubble_actions.js  wrapWithActions / copyText / copyIdentifier / makeCopyBtn
//   drafts.js          saveDraft / restoreDraft / DRAFT_NEW
//
// 为什么用委托而不是一次性改名：这些名字在本文件里出现 100+ 次，一次改完的
// diff 没法 review，回归也看不出哪一处是真错。分步走，每步只引入一类新依赖。
//
// 为什么放进 DOMContentLoaded：四个模块里有定义期副作用（copy-session-id 的点击
// 绑定、输入框的 input 监听）。脚本本来就在 </body> 前执行、元素已存在，但那样
// 只是"碰巧能跑"——包一层把"依赖 DOM 就绪"变成显式契约。此时 boot() 尚未调用，
// 因此这里也刻意不建模型、不发请求。

// 流式期间每秒刷新一次状态条，让「已 N 秒」会走；结束即停，不空转。
// 计时器句柄归 stall_runtime.js 所有（它同时持有 lastEventAt，两者生命周期绑定）。
function syncStallTimer() {
  if (window.StallRuntime) window.StallRuntime.syncStallTimer(streaming, refreshConversationHeader);
}

// 被抽出模块的导出：闭包里持有，再赋给同名绑定（全局函数声明可以整体重赋值）。
let wrapWithActions = null, copyText = null, copyIdentifier = null, makeCopyBtn = null;
let saveDraft = null, restoreDraft = null, drafts_api = null;
let applyPlaceholder = null;     // 由 device_mode.js 提供（见 wireExtractedModules）
let DRAFT_NEW = "__new__";       // 新任务占位 id，语义与 drafts.js 一致

let _modulesWired = false;
function wireExtractedModules() {
  if (_modulesWired) return;
  _modulesWired = true;
  // 顺序：设备模式（只读 DOM）→ 草稿（绑输入框）→ 气泡动作条（绑会话 ID 按钮）。
  // 三者互不依赖，顺序只决定谁先挂监听，不改行为。任何一步失败只影响自己的功能：
  // 装不上气泡动作条不该连带草稿失效（反过来也一样）。
  const tryWire = (name, fn) => {
    try { return fn(); } catch (e) {
      console.error(`[app] 模块装配失败：${name}`, e);
      return null;
    }
  };
  const device = tryWire("device_mode", () => window.createDeviceMode?.({ $ }));
  applyPlaceholder = device?.applyPlaceholder || null;
  drafts_api = tryWire("drafts", () => window.createDrafts({
    inputEl, currentSession: () => currentSession, saveAttachDraft, restoreAttachDraft,
  }));
  if (drafts_api) { ({ saveDraft, restoreDraft } = drafts_api); DRAFT_NEW = drafts_api.DRAFT_NEW; }
  tryWire("session_list", () => {
    sessionList = window.createSessionList({
      $, api, toast, fmtTime, cssEsc,
      currentSession: () => currentSession,
      SidebarPrefs, SessionListModel,
      onRowClick: (sid) => switchSession(sid),
      onNewTaskInGroup: (workspace) => newTask(workspace),
      onMoveSession: async (sid, workspacePath, label) => {
        const w = await api("/api/workspace", {
          method: "POST",
          body: JSON.stringify({ path: workspacePath, session_id: sid }),
        });
        if (sid === currentSession) {
          wsCustom = true;
          confirmedWorkspace = w.path;
          setWsLabel(w.path);
          renderWsChip();
          refreshGitChip();
          loadPermMode();
          window.DatabaseWorkbench?.projectChanged();
        }
        toast(`已移至项目 ${label}`);
        return w;
      },
      onDeleteSession: (sid) => doDeleteSession(sid),
      onArchiveSession: (sid) => doArchiveSession(sid),
      onLoadError: (message) => console.warn("[session-list] 拉取失败：" + message),
      onFlushSeq: () => flushSeq(),
    });
    return sessionList;
  });
  const bubbles = tryWire("bubble_actions", () => window.createBubbleActions({
    $, toast, currentSession: () => currentSession,
  }));
  if (bubbles) ({ wrapWithActions, copyText, copyIdentifier, makeCopyBtn } = bubbles);
  tryWire("live_trace", () => {
    liveTrace = window.createLiveTrace({
      chatEl, $, document, CSS, requestAnimationFrame,
      g: (name) => LIVE_TRACE_LOOKUP[name]?.(),
      ctx: {
        get stickBottom() { return stickBottom; }, set stickBottom(v) { stickBottom = v; },
        get currentSession() { return currentSession; }, set currentSession(v) { currentSession = v; },
      },
    });
    // 把这 62 个名字挂回本文件的全局：外部几百处读写照旧，但真身只在控制器里
    return liveTrace;
  });
  // applyPlaceholder 会被多个延迟回调调用，且可能早于本函数执行；调用点一律用
  // 可选调用（applyPlaceholder?.()），装配失败时只是不刷新提示语，不炸回调链。
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wireExtractedModules);
else wireExtractedModules();

// 复制按钮用的「消息原文」登记表：Markdown 定稿（renderIntoBubble）会把气泡
// 子节点整体重建，之后再想从 DOM 拼回带换行的原文已经不可能——所以在构造/
// 定稿的时刻把原文存进来，📋 点击时取。key 是气泡节点，节点移除后自动回收。
const msgRawText = new WeakMap();

// 回答气泡：assistant 走 Markdown 渲染，user/error/note 保持纯文本。
// 纯文本路径用 textContent —— 与旧行为逐字节一致，不引入任何回归。
function buildBubble(className, text) {
  if (text) hideWelcome();
  const div = document.createElement("div");
  div.className = `bubble ${className}`;
  if (className === "assistant") {
    div.classList.add("md");
    div.appendChild(renderMarkdown(text));
    msgRawText.set(div, text);  // 📋 复制的是 Markdown 源码，不是渲染后的文字
  } else {
    div.textContent = text;
  }
  return div;
}

// 就地重绘一个已存在的回答气泡（流式 textContent → 定稿 Markdown）。
// 加 .md 类是为了让 Markdown 相关的排版样式生效（气泡本身仍是 .bubble.assistant）。
function renderIntoBubble(el, text) {
  el.classList.add("md");
  el.replaceChildren(renderMarkdown(text));
  msgRawText.set(el, text);  // 定稿才登记：流式期间的半截话不值得复制
}

// ---------- 贴底滚动（stick-to-bottom，全局统一规则） ----------
// 页面与三个内滚框（过程窗/修改区/说明卡）同一套：默认自动贴底；上滑即取消
// 跟随（不打扰看历史）；滚回底部或自己发消息时恢复。不存在任何 force 旁路——
// 任何"无条件强拽"都会压过上滚让位（0ef26da 引入、496da9d 再修的教训）。
let stickBottom = true;
// 上滑瞬间立刻解除跟随：光靠 scroll 事件里的「距底<80px」判定，流式期间用户
// 往上滑的头几帧仍满足阈值，每帧 flush 都会把 scrollTop 拽回底部——拉扯感
// 就是上滑卡顿的主源。因此改判方向：任何向上滚动意图（wheel deltaY<0 或
// touchmove 上划）直接 stickBottom=false，scroll 只负责「滚回底才恢复跟随」。
let histLoading = false;
// 【防误杀】wheel/touch 上滚是否会被内层滚动框"吃掉"。两种情况页面分毫未动：
//  a) 目标框自己还能上滚（scrollTop>0）——滚动归框，事件虽冒泡但页面没滚；
//  b) 框已到顶但 overscroll-behavior:contain 把链式滚动挡在框内——页面也不滚。
// 此前只要在过程区上滚就 stickBottom=false，哪怕滚的只是思考窗内部、页面根本
// 没动：页面级跟随从此静默死亡，之后所有轮次的说明卡都在视口下方流式增长，
// 用户看到的就是"不贴底/贴顶"（2026-10-10 两次截图复盘的真正根因）。只有
// 上滚真的会带动页面（框到顶且允许链式滚动，或目标本来就不在滚动框里）才算
// "用户在看页面历史"，才解除页面跟随。
function wheelSwallowedByBox(e) {
  // 链式滚动语义：wheel 从最内层往外逐级消费。页面会动，当且仅当——
  //  ① 祖先链（chatEl 以内）没有任何滚动框带 contain/none（有的话链在那里断掉）；
  //  ② 且链上所有滚动框都已到顶（任何一个还有余量就先把这次滚动吃掉）。
  // 所以不能在第一个滚动框就下结论：工具结果小框到顶≠页面会动，滚动可能
  // 被外层思考窗接住。整链扫完再回答。
  let sawRoom = false;
  let el = e.target;
  while (el && el !== chatEl && el.nodeType === 1) {
    const cs = getComputedStyle(el);
    if (cs.overflowY === "auto" || cs.overflowY === "scroll") {
      if (cs.overscrollBehaviorY === "contain" || cs.overscrollBehaviorY === "none") return true;
      if (el.scrollTop > 0) sawRoom = true;   // 该框能消费上滚（链在这里就断了，到不了页面）
    }
    el = el.parentElement;
  }
  return sawRoom;
}
function onWheelUp(e) {
  if (e.deltaY < 0 && stickBottom && !wheelSwallowedByBox(e)) { stickBottom = false; updateBackBottom(); }
}
chatEl.addEventListener("wheel", onWheelUp, { passive: true });
let lastTouchY = null;
chatEl.addEventListener("touchstart", e => { lastTouchY = e.touches[0].clientY; }, { passive: true });
chatEl.addEventListener("touchmove", e => {
  if (lastTouchY != null && e.touches[0].clientY > lastTouchY && stickBottom && !wheelSwallowedByBox(e)) {
    stickBottom = false; updateBackBottom();  // 手指下移 = 内容上划看历史（仅当真的在滚页面）
  }
  lastTouchY = e.touches[0].clientY;
}, { passive: true });

// scroll 高频触发，且流式期间每帧都有 DOM 写入——回调里读 scrollHeight 会
// 强制同步布局。用 rAF 合并：一帧最多算一次「距底距离」，sticky 判定与
// back-bottom 按钮共用同一结果，不再各读各的。
let scrollRafQueued = false;
let snapping = false;  // 「↓ 最新」平滑回底途中不参与 sticky 判定，否则中途
                       // away>4 会把刚恢复的跟随又掐掉，永远滚不回跟随态
chatEl.addEventListener("scroll", () => {
  if (scrollRafQueued) return;
  scrollRafQueued = true;
  requestAnimationFrame(() => {
    scrollRafQueued = false;
    const away = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight;
    if (snapping) {
      if (away < 4) snapping = false;  // 平滑滚动到位，交还判定
    } else if (away < 4) {
      stickBottom = true;  // 真正回到底部才恢复跟随（唯一恢复入口，不抢位置）
    }
    updateBackBottom();
    if (!histLoading && histHasMore && chatEl.scrollTop < 120 && currentSession) {
      histLoading = true;
      loadHistoryPage().finally(() => { histLoading = false; });
    }
  });
}, { passive: true });

function scrollBottom(force = false) {
  if (!force && !stickBottom) return;  // 用户在看历史：不拽
  chatEl.scrollTop = chatEl.scrollHeight;
}

// 「↓ 最新」悬浮按钮：贴底时隐藏，上滚超过一屏的 1/4 才出现（阈值太低会
// 在正常流动中闪烁）。点击平滑回底并恢复跟随。新内容到达时 scrollBottom
// 依旧只服务贴底用户——召回靠这个按钮，不靠强拽。
function updateBackBottom() {
  const btn = $("back-bottom");
  if (!btn) return;
  const dist = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight;
  // 显示条件：不在跟随态且确实离底（1/4 屏阈值原本会吞掉"离底不远"的盲区——
  // 页面跟随被误杀后冻结在半空，连召回按钮都不出现，用户彻底没有回底入口）。
  btn.classList.toggle("hidden", stickBottom || dist < 4);
}

// 图标统一走 Lucide 雪碧图（icons.js 先加载）；拿不到时退化为空串，不露出字符图标
const ico = (name, size) => (typeof Icons !== "undefined" && Icons.svg && Icons.has(name) ? Icons.svg(name, size) : "");
const icoText = (name, text, size) => ico(name, size) + "<span>" + esc(text) + "</span>";

function bubble(className, text) {
  const div = buildBubble(className, text);
  chatEl.appendChild(div);
  scrollBottom();  // 全局统一：跟随态才贴底；用户在看历史时靠 ↓ 按钮召回
  return div;
}

function fmtBytes(n) {
  if (n == null) return "—";
  if (n >= 1048576) return (n / 1048576).toFixed(1) + "MB";
  if (n >= 1024) return (n / 1024).toFixed(1) + "KB";
  return n + "B";
}

function summarize(s, n) {
  s = (s || "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function prettyJson(s) {
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; }
}

function fmtWan(n) {
  if (n == null) return "—";
  if (n >= 10000) return (n / 10000).toFixed(n >= 100000 ? 0 : 1) + "万";
  return String(n);
}

function fmtTime(ts) {
  const d = new Date(ts * 1000), now = new Date();
  const pad = (x) => String(x).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  // 按自然日差算（去掉时分秒再相减）："1天前"其实可能是昨天 23:59 的任务
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((day(now) - day(d)) / 86400000);
  if (diffDays === 1) return `昨天 ${hm}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;  // 前天起就显示日期
}

// toast(text, type)：type="success" | "error" | "info"，默认 success。
// 顶部居中弹出，2.5s 自动收起；点击可提前关闭。
function toast(text, type = "success") {
  const t = $("toast");
  t.className = "toast " + type;
  const icon = type === "error" ? ico("circle-x") : (type === "info" ? ico("info") : ico("circle-check"));
  t.innerHTML = `<span class="toast-icon">${icon}</span>`;
  t.appendChild(document.createTextNode(text));  // 文本走 textNode，避免消息内容被当 HTML 解析
  t.onclick = () => t.classList.add("hidden");   // 点击可提前关闭
  t.classList.remove("hidden");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.add("hidden"), 2500);
}

// ---------- 任务列表（渲染/折叠/重命名/拖动都在 session_list.js） ----------
// 列表自己的状态（缓存、加载失败、重命名/确认态、拖动态、自动滚动）已收进
// createSessionList 的闭包；这里只保留装配与少量需要与其它模块共享的读写。
let sessionList = null;          // 由 wireExtractedModules 创建（见本节）

function loadSessions() { return sessionList ? sessionList.load() : Promise.resolve(); }
function renderSessions() { return sessionList ? sessionList.render() : undefined; }
function removeSessionLocal(id) { return sessionList ? sessionList.removeLocal(id) : undefined; }
function onSessionTitle(id, title) { return sessionList ? sessionList.onSessionTitle(id, title) : undefined; }

// 删除一个任务：先本地移除该行（即时反馈），成功后再对齐服务端；删的是当前任务
// 就清空对话区回到待新建状态。
async function doDeleteSession(id) {
  removeSessionLocal(id);  // 先让行消失（即时反馈），请求在后台进行
  try {
    await api(`/api/sessions?session_id=${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch (e) {
    toast("删除失败：" + e.message, "error");
    loadSessions();  // 回滚：以服务端列表为准
    return;
  }
  if (currentSession === id) {
    // 删的是当前打开的任务：清空对话区，回到待新建状态；事件流随任务一起
    // 消失（其他标签页的连接由 session_deleted 事件收摊）
    discardSessionQueue(id);
    renderQueueBar();
    currentSession = null;
    if (window.CliEngines) CliEngines.setSession(null);
    rememberSession(null);   // 当前任务被删：刷新后回到新任务，不再自动打开已删会话
    resetStreamState();
    chatEl.innerHTML = "";
    welcome();
    railItems = [];
    rebuildRail();  // 当前任务被删：导航条收起
    refreshCtx();
    closeEvents();
    historyCompletedMids = new Set();
    historyMids = new Set();
    loadConfig();  // 任务没了：标签回到全局默认（新任务的初始模型）
  }
  loadSessions();  // 与服务端对齐一次（时间戳/排序），不阻塞交互
}


async function newTask(presetProject = null) {
  window.ProjectContextUI?.close();
  sessionViewVersion++;
  historyCompletedMids = new Set();
  historyMids = new Set();
  // presetProject = 项目组头「＋」传入的绝对路径：新建即绑定该项目
  saveDraft?.(currentSession);   // 离开当前会话前存草稿
  closePicker();
  currentSession = null;
  if (window.CliEngines) CliEngines.setSession(null);
  rememberSession(null);   // 用户主动开新任务：刷新后也回到新任务，不自动跳回旧会话
  setComposerArchived(false);
  sessionList?.clearDeleteConfirm();   // 新任务视图：取消挂着的删除确认
  pendingProjectPath = presetProject;
  // 【权限模式必须复位】permMode 是全局变量，进会话时由 loadPermMode() 刷成
  // 该会话工作区的模式；而新任务分支里 loadPermMode 会早退（没有 session 可查），
  // 于是【上一个会话的值原样留着】。发送首条消息时又要"跟随工作区写入"它
  // （见 performSend），结果：先看过一个 yolo（完全访问）会话，再点新任务，
  // 首条消息就在【未经选择】的情况下以 yolo 建会话——安全相关状态的静默泄漏。
  //
  // 复位成默认值：新任务若真想要别的模式，用户会在下拉里显式选（那条路径会
  // 重新赋值 permMode），此时才写进新会话。默认值用工作区的记忆值更准——但
  // 新任务的工作区此刻还没落定（用户可能紧接着改），故先用 confirm，
  // 待首条消息建会话后由 loadPermMode() 从服务端读回该工作区的真实记忆。
  permMode = "confirm";
  renderPermChip();
  loadConfig();  // 回到新建态：标签显示全局默认（新任务将用的初始模型）
  resetStreamState();  // 旧任务的事件流已断，流式状态必须随之复位
  closeEvents();      // 旧任务的事件流断开：新任务未建，第一条消息发出后再连
  chatEl.innerHTML = "";
  welcome();
  railItems = [];
  rebuildRail();       // 新任务时间线为空：导航条收起
  renderQueueBar();    // 队列条属于上一个任务：这里隐藏（消息保持排队，切回时接着发）
  restoreQueue(null);
  restoreDraft?.(null);  // 新任务自己的草稿位（__new__）
  window.SkillUI?.startProject(presetProject);
  resetDocsPanel();    // 新任务态：收起文档栏并清空内容
  resetBrowserPanel(); // 新任务态：断开旧会话浏览器流并清空画布
  loadDocsList();      // 新任务态：文档计数清零
  resetAttachPop();    // 新任务态：附件浮窗收起、计数清零
  setSessionTodos([]); // 新任务态：还没有清单，入口隐藏
  usageNow = null;
  updateCtxChip();
  resetStatBar();      // 新任务态：上一会话的统计数字清零并隐藏状态条
  window.IntentGuardUI?.setSession(null, null);
  window.EvolutionUI?.setSession(null);
  window.ComposerDockUI?.setSession(null);
  setWorkspacePending(false);
  if (presetProject) {
    // 直接绑定项目的新任务：工具栏立刻显示项目名（绑定发生在首条消息建会话时）
    wsCustom = true;
    setWsLabel(presetProject);
    renderWsChip();
    inputEl.focus();
  } else {
    wsCustom = false;
    loadWorkspace();  // 回到"新任务"态：工具栏显示「选择项目」
  }
  renderWsChip();
  refreshGitChip();    // 分支徽章随项目预选立即更新（新任务态也能显示目标项目的分支）
  await loadSessions();  // 重新拉取列表：旧任务仍显示，只是没有选中项；首条消息后新任务才出现
}
// ---------- 会话缩略导航条（minimap rail） ----------
// 只画【用户提问】：条目来自服务端返回的全量 user_index（mid+ord），因此进入
// 会话即显示整个会话的提问分布，不受"时间线只加载最近 N 条"的窗口限制。
// 每条横线点击时：已在 DOM 里就直接滚动定位，否则先按 around_ord 把那一页
// 历史加载进来再定位（精确跳转）。横线外观统一，不区分已加载/未加载。
const railEl = $("msg-rail");
let railItems = [];      // 全量用户提问索引 [{mid, ord}]（服务端给，按 ord 升序）
let railTicks = [];      // [{el, item}]：与 railItems 一一对应的横线元素
let railScheduled = false;

// 给一个消息节点打锚（幂等）：mid 用于跳转查找，role 用于 rail 过滤与样式。
// 返回原节点，方便在 return 语句里链式包一层。
function railTag(node, mid, role) {
  // 动作条组：锚点仍打在里面的气泡上（导航条查找选择器只认气泡），
  // 但返回组本身——调用方插入的是组，气泡与下方的动作条不会分离。
  if (node && node.classList && node.classList.contains("msg-group")) {
    railTag(node.firstElementChild, mid, role);
    return node;
  }
  if (!node || !node.classList || !node.classList.contains("bubble") &&
      !node.classList.contains("artifact")) return node;
  if (mid) node.dataset.mid = mid;
  if (role) node.dataset.role = role;
  return node;
}

// 按 mid 在已加载的 DOM 里找用户气泡；没加载过则返回 null。
// 历史回放的用户消息可能包在 display:contents 的 holder 里，故用 querySelector 下钻。
function railFindNode(mid) {
  if (!mid) return null;
  const esc = (window.CSS && CSS.escape) ? CSS.escape(mid) : mid.replace(/"/g, '\\"');
  const inner = chatEl.querySelector(`[data-role="user"][data-mid="${esc}"]`);
  if (inner) return inner;
  // 兜底：mid 未回填时，按已加载用户气泡的顺序与索引位置近似对应
  return null;
}

// 导航锚点的滚动/高亮目标：display:contents 的 holder 自身没有盒子
// （offsetTop 恒为 0、类动画不可见），定位与高亮要落到里面真正的气泡上。
function railAnchorOf(node) {
  return (node && node.style && node.style.display === "contents" && node.firstElementChild)
    ? node.firstElementChild : node;
}

// 重建导航条：往日按天聚合成胶囊、今天按提示词逐条展开圆点；宽热区 + 丝滑跟手预览卡 + 即时直达。
let railPopEl = null;
let railHideTimer = null;
let railHoveredId = null;
let railScrubbing = false;

function ensureRailPop() {
  if (railPopEl) return railPopEl;
  railPopEl = document.createElement("div");
  railPopEl.id = "msg-rail-pop";
  railPopEl.className = "rail-pop";
  railPopEl.addEventListener("pointerenter", () => clearTimeout(railHideTimer));
  railPopEl.addEventListener("pointerleave", scheduleRailHide);
  document.body.appendChild(railPopEl);
  return railPopEl;
}

function scheduleRailHide() {
  clearTimeout(railHideTimer);
  railHideTimer = setTimeout(() => {
    if (railScrubbing) return;
    railHoveredId = null;
    railTicks.forEach(t => t.el.classList.remove("is-hover"));
    if (railPopEl) railPopEl.classList.remove("visible");
  }, 160);
}

function railDayKey(ts) {
  if (!ts) return null;
  const d = new Date(ts * 1000);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, "0"), day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function railDayLabel(dayKey, todayKey, yesterdayKey) {
  if (dayKey === todayKey) return "今天";
  if (dayKey === yesterdayKey) return `昨天 ${dayKey.slice(5)}`;
  return dayKey.slice(5);
}

function railTimeHM(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function railPromptTitle(item, fallbackIdx) {
  const node = railFindNode(item.mid);
  if (node) {
    const text = (node.textContent || "").replace(/\s+/g, " ").trim();
    if (text) return text.length > 90 ? text.slice(0, 90) + "…" : text;
  }
  if (item.preview) return item.preview;
  return `第 ${fallbackIdx} 条提问`;
}

function railReplySnippet(item) {
  const node = railFindNode(item.mid);
  if (!node) return "点击立即定位并加载该轮对话";
  // 从当前用户消息节点往后找最近的一条助手正文气泡
  let cur = node.closest(".msg-group") || node;
  while (cur && cur.parentElement && cur.parentElement !== chatEl) cur = cur.parentElement;
  for (let el = cur ? cur.nextElementSibling : null; el; el = el.nextElementSibling) {
    if (el.querySelector && el.querySelector('[data-role="user"]')) break;
    if (el.dataset && el.dataset.role === "user") break;
    const asst = el.classList && el.classList.contains("assistant")
      ? el
      : (el.querySelector ? el.querySelector(".bubble.assistant:not(.error)") : null);
    if (asst) {
      const txt = (asst.textContent || "").replace(/\s+/g, " ").trim();
      if (txt) return txt.length > 100 ? txt.slice(0, 100) + "…" : txt;
    }
  }
  return "点击定位到该轮对话";
}

function buildRailNodes(items) {
  const now = new Date();
  const todayKey = railDayKey(now.getTime() / 1000);
  const yesterdayKey = railDayKey((now.getTime() - 86400000) / 1000);
  const nodes = [];
  const dayMap = new Map();
  const todayItems = [];
  for (const item of items) {
    const dk = railDayKey(item.ts);
    if (dk && dk !== todayKey) {
      if (!dayMap.has(dk)) {
        const group = {
          kind: "day",
          id: `day:${dk}`,
          day: dk,
          label: railDayLabel(dk, todayKey, yesterdayKey),
          items: [],
          item: item,
        };
        dayMap.set(dk, group);
        nodes.push(group);
      }
      dayMap.get(dk).items.push(item);
    } else {
      todayItems.push(item);
    }
  }
  todayItems.forEach((item, idx) => {
    nodes.push({
      kind: "prompt",
      id: `p:${item.mid}`,
      item,
      items: [item],
      todayIndex: idx + 1,
      todayTotal: todayItems.length,
    });
  });
  return nodes;
}

function showRailPreview(node, hitEl) {
  clearTimeout(railHideTimer);
  const pop = ensureRailPop();
  railHoveredId = node.id;
  railTicks.forEach(t => t.el.classList.toggle("is-hover", t.node.id === railHoveredId));

  if (node.kind === "prompt") {
    const idx = railItems.indexOf(node.item) + 1;
    const title = railPromptTitle(node.item, idx);
    const reply = railReplySnippet(node.item);
    const hm = railTimeHM(node.item.ts);
    pop.classList.add("is-clickable");
    pop.onclick = () => {
      void jumpToItem(node.item);
    };
    pop.innerHTML =
      `<div class="rail-pop-title">${esc(title)}</div>` +
      `<div class="rail-pop-reply">${esc(reply)}</div>` +
      `<div class="rail-pop-foot"><span>${node.todayIndex}/${node.todayTotal}</span><span>${esc(hm)}</span></div>`;
  } else {
    pop.classList.remove("is-clickable");
    pop.onclick = null;
    const rows = node.items.map((it, i) => {
      const title = railPromptTitle(it, railItems.indexOf(it) + 1);
      const hm = railTimeHM(it.ts);
      return `<button type="button" class="rail-pop-day-btn" data-idx="${i}">` +
        `<span class="rp-txt">${i + 1}. ${esc(title)}</span>` +
        `<span class="rp-tm">${esc(hm)}</span></button>`;
    }).join("");
    pop.innerHTML =
      `<div class="rail-pop-day-head"><span>${esc(node.label)}</span><span>${node.items.length} 轮对话</span></div>` +
      `<div class="rail-pop-day-list">${rows}</div>`;
    pop.querySelectorAll(".rail-pop-day-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const it = node.items[Number(btn.dataset.idx)];
        if (it) void jumpToItem(it);
      });
    });
  }

  pop.classList.add("visible");
  const hitRect = hitEl.getBoundingClientRect();
  const popH = pop.offsetHeight || 108;
  const x = Math.min(window.innerWidth - (pop.offsetWidth || 296) - 12, hitRect.right + 12);
  let y = hitRect.top + hitRect.height / 2 - popH / 2;
  y = Math.max(56, Math.min(window.innerHeight - popH - 16, y));
  pop.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
}

function bindRailScrub() {
  if (!railEl || railEl.dataset.scrubBound) return;
  railEl.dataset.scrubBound = "1";
  railEl.addEventListener("pointerleave", scheduleRailHide);
  railEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !railTicks.length) return;
    railScrubbing = true;
    const pick = (cy) => {
      let best = railTicks[0], bestDist = Infinity;
      for (const t of railTicks) {
        const r = t.el.getBoundingClientRect();
        const d = Math.abs(cy - (r.top + r.height / 2));
        if (d < bestDist) { bestDist = d; best = t; }
      }
      if (best) {
        showRailPreview(best.node, best.el);
        void jumpToItem(best.node.item);
      }
    };
    const onMove = (ev) => { if (railScrubbing) pick(ev.clientY); };
    const onUp = () => {
      railScrubbing = false;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      scheduleRailHide();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
}

function rebuildRail() {
  if (!railEl) return;
  bindRailScrub();
  railEl.innerHTML = "";
  railTicks = [];
  if (railPopEl) railPopEl.classList.remove("visible");
  if (!railItems.length) { railEl.classList.add("hidden"); return; }
  railEl.classList.remove("hidden");
  const nodes = buildRailNodes(railItems);
  const hasDays = nodes.some(n => n.kind === "day");
  let sepAdded = false;
  const frag = document.createDocumentFragment();
  for (const node of nodes) {
    if (node.kind === "prompt" && hasDays && !sepAdded) {
      sepAdded = true;
      const sep = document.createElement("div");
      sep.className = "rail-sep";
      frag.appendChild(sep);
    }
    const hit = document.createElement("div");
    hit.className = "rail-node";
    hit.innerHTML = node.kind === "day"
      ? '<span class="rail-day-pill"></span>'
      : '<span class="rail-dot"></span>';
    hit.addEventListener("pointerenter", () => showRailPreview(node, hit));
    hit.addEventListener("click", (e) => {
      e.stopPropagation();
      void jumpToItem(node.item);
    });
    frag.appendChild(hit);
    railTicks.push({ el: hit, item: node.item, node });
  }
  railEl.appendChild(frag);
  syncRailActive();
}

// 滚动高亮：取视口纵向中线所在的那条已加载提问，对应圆点/天胶囊点亮。
function syncRailActive() {
  if (!railTicks.length) return;
  const mid = chatEl.scrollTop + chatEl.clientHeight / 2;
  let active = 0;
  let best = -Infinity;
  railTicks.forEach((t, i) => {
    for (const it of t.node.items) {
      const node = railFindNode(it.mid);
      if (!node) continue;
      const top = railAnchorOf(node).offsetTop;
      if (top <= mid && top > best) { best = top; active = i; }
    }
  });
  if (best === -Infinity) {
    const pct = chatEl.scrollHeight > chatEl.clientHeight
      ? chatEl.scrollTop / (chatEl.scrollHeight - chatEl.clientHeight) : 0;
    active = Math.round(pct * (railTicks.length - 1));
  }
  railTicks.forEach((t, i) => t.el.classList.toggle("active", i === active));
}

// 跳转：已在 DOM 里直接瞬时定位（无滑动延迟）；否则先加载该 ord 所在的一页历史，再瞬时定位。
async function jumpToItem(item) {
  let node = railFindNode(item.mid);
  if (!node) {
    await loadWindowAround(item.ord);
    node = railFindNode(item.mid);
  }
  if (!node) { toast("这条消息还没加载出来，请稍后重试", "error"); return; }
  const anchor = railAnchorOf(node);
  const top = Math.max(0, anchor.offsetTop - chatEl.clientHeight / 3);
  chatEl.scrollTop = top;
  syncRailActive();
  anchor.classList.remove("rail-hit");
  void anchor.offsetWidth;        // 强制重排，让动画能重复触发
  anchor.classList.add("rail-hit");
  setTimeout(() => anchor.classList.remove("rail-hit"), 1600);
}

// 加载目标 ord 所在的一页（around_ord）：把该窗口的历史插进时间线。
// 取回的是窗口内 mid/ord/role 索引，正文仍由常规分页接口提供——这里按窗口
// 下界做一次 before_ord 分页，把整页拉回来（复用手头已有的渲染路径）。
async function loadWindowAround(ord) {
  const sid = currentSession, viewVersion = sessionViewVersion;
  const isCurrentView = () => currentSession === sid && sessionViewVersion === viewVersion;
  try {
    const qs = new URLSearchParams({ around_ord: String(ord), limit: "50" });
    const data = await api(`/api/sessions/${encodeURIComponent(sid)}/messages?` + qs);
    if (!isCurrentView()) return;
    const win = data.window || [];
    if (!win.length) return;
    // 窗口下界之前的一页：保证目标条之前的上下文连续（向上翻页入口也能用）
    const lower = win[0].ord;
    const page = await api(`/api/sessions/${encodeURIComponent(sid)}/messages?` +
      new URLSearchParams({ before_ord: String(lower), limit: "100" }));
    if (!isCurrentView()) return;
    // 目标所在的那一段必须也进 DOM，否则 railFindNode 永远找不到目标 mid。
    // 注意：around_ord 返回的 window 每条只有 {mid, ord, role}——【没有正文、
    // tool_calls、stats、trace】，它只是用来定位窗口边界的索引。绝不能把 win 直接
    // 丢进渲染列表：那样每条都会因 content 为空渲染成空气泡（.bubble 的 padding
    // 会撑出一个白色圆角方块），且 role="tool" 的条目也会漏进时间线——这正是
    // 「点定位条冒出一堆空白方块」的根因。
    // 正确做法：拿窗口上界再走一次常规分页，由后端完成与首屏一致的过滤与字段组装。
    const upper = win[win.length - 1].ord;
    const page2 = await api(`/api/sessions/${encodeURIComponent(sid)}/messages?` +
      new URLSearchParams({ before_ord: String(upper + 1), limit: "100" }));
    if (!isCurrentView()) return;
    // 合并两段、按 ord 升序、按 mid 去重（避免与已加载区间重叠重复渲染）。
    const merged = [...(page.messages || []), ...(page2.messages || [])];
    const seen = new Set();
    const toAdd = [];
    for (const m of merged) {
      if (m.mid && (historyMids.has(m.mid) || seen.has(m.mid))) continue;
      if (m.mid) seen.add(m.mid);
      toAdd.push(m);
    }
    toAdd.sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
    insertHistoryBefore(toAdd);
    // 同步向上翻页游标：插入了更早的消息后，histOldestOrd 要跟着前移，
    // 否则后续「加载更早」会用错误游标漏读或重复。
    if (toAdd.length && (histOldestOrd == null || toAdd[0].ord < histOldestOrd)) {
      histOldestOrd = toAdd[0].ord;
    }
    histHasMore = !!page.has_more || (page.messages || []).length > 0;
    updateLoadOlder();
    scheduleRail();
  } catch (e) {
    console.error("加载目标消息窗口失败", e);
  }
}

// 把一页历史插到时间线的最前面（复用向上翻页的插入位置与滚动补偿逻辑）。
function insertHistoryBefore(messages) {
  if (!messages.length) return;
  const frag = document.createDocumentFragment();
  appendHistoryMessages(messages, frag);
  const btn = $("load-older");
  const prevHeight = chatEl.scrollHeight, prevTop = chatEl.scrollTop;
  if (btn) btn.after(frag); else chatEl.insertBefore(frag, chatEl.children[1] || null);
  chatEl.scrollTop = prevTop + (chatEl.scrollHeight - prevHeight);
}

// 按回合尾落位历史消息：后端把 m.changes / m.assessment 挂在【用户消息】上，
// 但 UI 上「本回合改动」应跟在回答和统计行之后（与实时路径一致），而不是压在过程卡上方。
function appendHistoryMessages(messages, frag, { skipExisting = false } = {}) {
  let pendingChanges = null;
  const flushChanges = () => {
    if (!pendingChanges) return;
    frag.appendChild(pendingChanges);
    pendingChanges = null;
  };
  for (const m of messages) {
    if (m.role === "user" && !m._supplement_of) flushChanges();
    if (m.mid) {
      historyMids.add(m.mid);  // 事件流补发去重的比对基准
      // 避免切会话/新任务竞态下重复追加已在 #chat 中的同一条用户消息与过程卡
      if (skipExisting && chatEl.querySelector(`[data-mid="${CSS.escape(m.mid)}"]`)) {
        continue;
      }
    }
    if (m._runningTrace && m.mid && chatEl.querySelector(`[data-turn-mid="${CSS.escape(m.mid)}"], [data-livetrace="${CSS.escape(m.mid)}"]`)) {
      delete m._runningTrace;
    }
    try {
      frag.appendChild(historyNode(m));
      const ch = changesNode(m);
      if (m.role === "user" && ch.childNodes.length) {
        flushChanges();
        pendingChanges = ch;
      } else {
        frag.appendChild(ch);
      }
    } catch (e) {
      console.error("单条历史消息渲染失败，已跳过", m && m.mid, e);
    }
  }
  flushChanges();
}

// 拉取最新的全量用户提问索引（回合结束后调用：本轮提问此刻才落库）。
async function refreshUserIndex() {
  if (!currentSession) return;
  const sid = currentSession, viewVersion = sessionViewVersion;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sid)}/messages?limit=1`);
    if (currentSession !== sid || viewVersion !== sessionViewVersion) return;
    if (Array.isArray(data.user_index)) { railItems = data.user_index; scheduleRail(); }
  } catch (e) { /* 静默：导航条不是关键路径，失败不影响对话 */ }
}

// 合并短时间内的多次重建请求（流式期间 done/turn_end 会连着触发）。
function scheduleRail() {
  if (railScheduled) return;
  railScheduled = true;
  requestAnimationFrame(() => { railScheduled = false; rebuildRail(); });
}

// 回填「最后一个还没打锚的用户气泡」的 mid：本 tab 自己发消息时 mid 未知，
// 服务端在 turn_end 才给。锚点回填后 rail 才认得出这条消息。
function tagLastUntaggedUser(mid) {
  const users = [...chatEl.querySelectorAll('[data-role="user"]')];
  const last = users[users.length - 1];
  if (last && !last.dataset.mid) {
    last.dataset.mid = mid;
    const copyId = last.closest(".msg-group")?.querySelector(".copy-requirement-id");
    if (copyId) copyId.title = `复制需求 ID：${mid}`;
    scheduleRail();
  }
}

chatEl.addEventListener("scroll", syncRailActive, { passive: true });

// ---------- 历史消息回放（分页加载 + 外置归档） ----------
const historyLoads = new Set();
let histOldestOrd = null;  // 已加载最旧一条消息的 ord（向上翻页游标）
let histHasMore = false;   // 其上是否还有更早的消息

// 清掉某会话的未读徽标（绿/红点）：告诉服务端"这个任务的结果我已经看过了"。
// 未读标记语义——回合在用户不在这个会话时跑完才亮徽标，切进去看过就清。
// fire-and-forget：失败不打扰（顶多是列表上多留一个点，下次切换会再试）。
function markSessionSeen(id) {
  if (!id) return;
  // 已读回执落定后重拉一次列表：侧栏徽标（停止中/未读点）的清除以服务端
  // 状态为准，不重拉的话回合结束后"◌ 停止中"会一直挂在旧行上（实测）。
  // 列表自带并发去抖，成功/失败都不阻塞对话区。
  api(`/api/sessions/${encodeURIComponent(id)}/seen`, { method: "POST" })
    .then(() => loadSessions()).catch(() => {});
}

// 当前会话是否处于归档态（切会话/归档/恢复后更新）：归档任务只读——输入框置灰
let currentSessionArchived = false;

function refreshConversationHeader() {
  const title = $("conversation-title"), status = $("conversation-status");
  if (!title || !status) return;
  const session = sessionList?.cache.find(s => s.id === currentSession);
  title.textContent = currentSession ? (session?.title || "当前任务") : "新任务";
  title.title = title.textContent;
  const copyId = $("copy-session-id");
  copyId.disabled = !currentSession;
  copyId.title = currentSession ? `复制会话 ID：${currentSession}` : "创建会话后可复制 ID";
  let label = "准备就绪", state = "idle";
  if (currentSessionArchived) { label = "已归档 · 只读"; state = "archived"; }
  else if (chatLoading) { label = "正在加载对话"; state = "loading"; }
  else if (connectionState === "reconnecting") { label = "连接中断 · 正在重连"; state = "reconnecting"; }
  else if (streaming) {
    label = ({verifying:"正在运行检查",repairing:"正在修复检查失败",finalizing:"正在整理验证结果"})[executionPhase] || "正在处理 · 可继续输入排队";
    state = "running";
    // 卡住自证：流式状态下长时间收不到任何事件（模型慢／连接半死）时，明确的
    // 「仍在等待 N 秒」比一个无信息的转圈有用得多；未超阈值时不改变原有文案。
    const idle = idleSeconds();
    if (idle >= STALL_HINT_SECONDS) {
      const runningTool = Boolean(traceCurrent || (typeof pendingCalls !== "undefined" && pendingCalls.length > 0));
      label = runningTool ? `工具仍在执行中（已 ${idle} 秒）` : `仍在等待模型响应（已 ${idle} 秒）`;
    }
  }
  else if (connectionState === "connecting") { label = "正在连接"; state = "connecting"; }
  else if (currentSession && connectionState === "connected") { label = "已连接"; state = "connected"; }
  status.textContent = label; status.dataset.state = state;
}

function setHistoryLoading(loading) {
  chatLoading = loading;
  document.querySelector(".composer").dataset.loading = String(loading);
  chatEl.setAttribute("aria-busy", String(loading));
  $("send").disabled = !streaming && (chatLoading || workspacePending || currentSessionArchived);
  applyPlaceholder?.(); refreshConversationHeader();
}

function setComposerArchived(archived) {
  currentSessionArchived = archived;
  const input = $("input"), send = $("send");
  input.disabled = archived;
  send.disabled = archived || chatLoading || workspacePending;
  // 注意 $() 只按 id 查（getElementById），不能传 ".composer" 这类选择器：
  // 那样必然得到 null，紧接着的 .classList 会抛异常并中断 switchSession 的后续初始化。
  document.querySelector(".composer").classList.toggle("archived-locked", archived);
  input.placeholder = archived
    ? "该任务已归档（只读），恢复后可继续对话"
    : INPUT_PLACEHOLDER[isMobileMode() ? "mobile" : "desktop"];
  applyPlaceholder?.(); refreshConversationHeader();
}

// 切会话的对外入口：只负责兜住异常，实现在 doSwitchSession。
// 之前切换逻辑里一处 .classList 拿到 null 就抛出，整个切换被中断（后续草稿恢复、
// 历史加载、事件流全没执行），而调用方既没 await 也没 catch，错误淹死在
// unhandledrejection 里很难发现——这里显式打日志，保证失败可见、可定位。
async function switchSession(id, forceReload = false) {
  try {
    await doSwitchSession(id, forceReload);
  } catch (err) {
    console.error("[switchSession] 切换会话失败:", id, err);
  }
}

async function doSwitchSession(id, forceReload) {
  if (id === currentSession && !forceReload) return;
  window.ProjectContextUI?.close();
  const viewVersion = ++sessionViewVersion;
  const isCurrentView = () => currentSession === id && sessionViewVersion === viewVersion;
  saveDraft?.(currentSession);     // 离开前：把输入框内容存进旧会话的草稿
  // 【必须先关旧流，再清界面】下面 loadHistoryPage() 是 await（一次历史请求），
  // 期间如果旧会话的 es 还活着，它推来的 answer_delta 会被 applyEvent 直接画进
  // 刚清空的聊天区——实测：切到一个正在长篇输出的会话，新会话视图里会出现
  // 【上一个会话的执行过程与正文】（"内容跑到别的会话里"）。
  // 原先只有 openEvents() 里的 closeEvents() 关流，而它排在 loadHistoryPage()
  // 之后，于是整个历史加载期间旧流都是活的。resetStreamState 的注释写着
  // "旧会话的事件流已断"，但那时其实还没断——注释与事实不符。
  closeEvents();
  closePicker();
  currentSession = id;
  if (window.CliEngines) CliEngines.setSession(id);
  rememberSession(id);   // 记录当前打开的会话，刷新后回到这里
  markSessionSeen(id);            // 进入即视为已读：清掉该任务的未读徽标
  resetStreamState();  // 流式状态随旧会话一起复位（事件流已在上一步断开）
  // 归档态先同步定一次（用现有 cache）：resetStreamState 里 setStreaming(false)
  // 会用【上一个会话】的归档标志刷 placeholder，不立刻纠正的话，整个历史加载
  // 期间输入框一直显示错误文案（从非归档切进归档任务时尤为明显）。
  // loadSessions 之后再精调一次（服务端最新状态），见下方。
  const metaEarly = sessionList?.cache.find(s => s.id === id);
  setComposerArchived(!(metaEarly && !metaEarly.archived));
  chatEl.innerHTML = "";
  welcome();
  resetBrowserPanel();            // 立刻切换浏览器沙箱上下文，避免旧会话画面残留
  railItems = [];                 // 上一个会话的提问索引作废
  rebuildRail();                  // 时间线已清空：导航条随之收起（等历史装载后再出现）
  restoreDraft?.(id);              // 进入后：载入该会话自己的草稿（不串到别的会话）
  histOldestOrd = null;
  histHasMore = false;
  historyCompletedMids = new Set();
  historyMids = new Set();        // 补发去重基准随任务重建
  // 上下文占用与历史并行拉取、不 await：否则状态条段3 要排在 loadHistoryPage、
  // loadSessions、loadConfig 一串 await 之后，比对话框内容慢半拍才出现。
  // 它自带 currentSession 快照守卫，切走后回来会自行丢弃结果。
  const workspaceLoaded = loadWorkspace();
  refreshCtx();
  await loadHistoryPage();        // 时间线先行：补发定性（finishBoot）要拿它比对
  if (!isCurrentView()) return;
  loadTodos();                    // 本会话的任务清单（若有）：驱动右上角 📋 入口
  // 【顺序即正确性】先拿服务端回合快照（GET /turn），把"这一回合跑到哪了"一次
  // 画全；再开事件流，补发与快照重叠的部分由 seq 闸门丢弃。以前是反过来的：
  // 先开流、等补发把状态推过来，期间界面靠本地旗标猜——停止按钮停在发送态、
  // 过程卡不展开、计时从 0 重数都出在这段窗口里。见 frontend/turn_snapshot.js。
  try {
    await TurnSnapshot.attach({
      sid: id,
      fetchSnapshot: fetchTurnSnapshot,
      apply: (snap) => applyTurnSnapshot(snap, isCurrentView),
      openStream: openEvents,
      isCurrent: isCurrentView,
    });
  } catch (e) {
    // 快照只是"更早画全"的优化：它挂了也必须开流，否则整段会话没有实时更新
    console.error("[turn] 回合快照接入失败，退回等补发", e);
    if (isCurrentView()) openEvents(id);
  }
  await loadSessions();
  if (!isCurrentView()) return;
  // 归档任务可查看不可输入：按服务端最新状态精调（上面已用旧 cache 预设过）。
  // 列表缓存只装未归档列表：从归档区点进来的会话在这里查不到（meta=undefined），
  // 保持"归档"兜底加锁（宁可误锁不可误放），再异步向归档列表确认真实状态。
  const meta = sessionList?.cache.find(s => s.id === id);
  setComposerArchived(!(meta && !meta.archived));
  if (!meta) {
    api("/api/sessions?archived=1").then(list => {
      if (currentSession !== id) return;  // 期间用户已切走：不覆盖新会话的状态
      const archived = list.some(s => s.id === id);
      // 后端确认不在归档区（竞态：刚被恢复但主列表还没刷新）才解锁
      if (!archived) setComposerArchived(false);
    }).catch(() => {});  // 确认失败维持加锁态：只读比可写安全
  }
  await loadConfig(id);  // 模型随任务走：切换后工具栏标签跟着换成该任务的模型
  if (!isCurrentView()) return;
  await workspaceLoaded;
  if (!isCurrentView()) return;
  closeGitPop();    // 工作区变了，旧的提交列表不再对应当前项目
  refreshGitChip(); // 按钮上的分支名随任务的工作区更新
  // 恢复本会话上次未发完的排队消息（刷新/关标签页前排队的内容，见 persistQueue）。
  // 按消息标识合并本地记录和当前标签页的队列。
  await restoreQueue(id);
  if (!isCurrentView()) return;
  renderQueueBar(); // 队列条不随会话流清空：按新会话重画（旧卡片的 DOM 属于上一个任务）
  dispatchNextQueued();  // 切回有排队消息的任务时，接着把排队的发出去
  resetDocsPanel();      // 上一个会话的文档栏不留给新会话：收起并清空
  loadDocsList();        // 刷新文档计数（切会话后 chip 上的数字跟着变）
  resetAttachPop();      // 同理：上一个会话的附件浮窗收起并清空
  loadAttachments();     // 刷新附件计数
}

// 关闭 Git 浮窗并清掉上一次的内容：切换任务/工作区后，列表已失效。
// 不保留滚动位置与筛选态——重新打开时重新拉，避免展示别的项目的提交。
function closeGitPop() {
  const pop = $("git-pop");
  if (!pop) return;
  if (!pop.classList.contains("hosted")) pop.classList.add("hidden");
  $("git-branch-pop").classList.add("hidden");  // 分支面板随之收起
  $("git-body").innerHTML = "";
  $("git-branch").textContent = "";
  $("git-identity").textContent = "";
  $("git-dirty").textContent = "";
  gitOffset = 0;
  gitWho = "all";
}

async function loadHistoryPage() {
  if (!currentSession) return;
  const sid = currentSession, viewVersion = sessionViewVersion;
  const cursor = histOldestOrd;
  const requestKey = `${viewVersion}:${sid}:${cursor}`;
  if (historyLoads.has(requestKey)) return;
  historyLoads.add(requestKey);
  const initialLoad = cursor == null;
  if (initialLoad) setHistoryLoading(true);
  const isCurrentView = () => currentSession === sid && sessionViewVersion === viewVersion;
  try {
    // 默认最近 100 条；向上翻页带 before_ord（已加载最旧一条的 ord）
    const qs = new URLSearchParams({ limit: "100" });
    if (histOldestOrd != null) qs.set("before_ord", histOldestOrd);
    const data = await api(`/api/sessions/${encodeURIComponent(sid)}/messages?` + qs);
    if (!isCurrentView()) return;
    histHasMore = !!data.has_more;
    // 全量用户提问索引：导航条据此一次性画出整个会话的提问（含尚未加载的）
    if (Array.isArray(data.user_index)) {
      railItems = data.user_index;
      scheduleRail();
    }
    window.IntentGuardUI?.setSession(sid, data.intent_status || null);
    window.EvolutionUI?.setSession(sid);
    const _sessionChanges = Array.isArray(data.messages)
      ? data.messages.filter((m) => m && m.changes && m.changes.diff).map((m) => m.changes)
      : [];
    window.ComposerDockUI?.setSession(sid, _sessionChanges);
    if (!data.messages.length) { updateLoadOlder(); return; }
    histOldestOrd = data.messages[0].ord;
    const frag = document.createDocumentFragment();
    // 进行中回合快照（后端 running_trace）：挂在最后一条用户消息上随历史一起
    // 渲染成 running 折叠条——环形缓冲补发把回合开头挤掉时，切回页面也能
    // 立刻看到已累积的执行过程与思考内容，而不是"已工作 N 秒"的空壳。
    if (data.running_trace) {
      for (let i = data.messages.length - 1; i >= 0; i--) {
        if (data.messages[i].role === "user") {
          data.messages[i]._runningTrace = data.running_trace;
          data.messages[i]._runningStartedAt = data.running_started_at;
          break;
        }
      }
    }
    hideWelcome();
    recordCompletedHistory(data.messages);
    appendHistoryMessages(data.messages, frag, { skipExisting: initialLoad });
    const btn = $("load-older");
    // 首次渲染 = chatEl 里还没有任何历史气泡节点（翻页时已存在）。
    // 不能用 btn 是否存在判断：首次加载时若历史 >100 条，load-older 按钮已经
    // 存在，会被误判成翻页而跳过回填（真实踩过的坑）。
    const firstRender = !chatEl.querySelector(".bubble");
    if (btn) {
      // 向上翻页：更早的消息插在"加载更早"按钮之后、现有历史之前；
      // 补偿滚动位置，用户视线的消息不跳动
      const prevHeight = chatEl.scrollHeight, prevTop = chatEl.scrollTop;
      btn.after(frag);
      chatEl.scrollTop = prevTop + (chatEl.scrollHeight - prevHeight);
    } else {
      chatEl.appendChild(frag);
      // 初始加载的落点：回合进行中定位到最后一条用户消息——那是这个进行中
      // 回合的"阅读起点"，直接贴底看到的却是过程面板里最新的思考流，割裂
      // 且位置随机；回合已结束才贴底（看最终答案）。
      const running = document.querySelector('#chat details.trace.running');
      const lastUser = [...chatEl.querySelectorAll('.bubble.user')].pop();
      const anchor = running && lastUser ? lastUser : null;
      if (anchor) anchor.scrollIntoView({ block: "start" });
      else chatEl.scrollTop = chatEl.scrollHeight;
    }
    // 首次渲染时回填状态条统计：刷新页面/切会话后没有事件流，只能从最近一条
    // 带 _stats 的 assistant 还原。翻页时不回填，避免用旧回合覆盖当前显示。
    if (firstRender) refreshStatBar(data.messages);
    updateLoadOlder();
    scheduleRail();  // 历史装载完毕：导航条按新消息重建
  } catch (e) {
    if (!isCurrentView()) return;
    // 历史拉取失败不能静默：以前这里是空 catch，任何渲染/接口异常都被吞掉，
    // 表现成"点进会话一片空白且控制台无痕"，排查代价极高。现在至少留痕 + 给
    // 用户一条可见提示，不再让故障隐形。
    console.error("历史消息加载失败", e);
    const err = document.createElement("div");
    err.className = "bubble error";
    err.textContent = "历史消息加载失败：" + (e && e.message ? e.message : e);
    chatEl.appendChild(err);
  } finally {
    historyLoads.delete(requestKey);
    if (initialLoad && isCurrentView()) setHistoryLoading(false);
  }
}

function updateLoadOlder() {
  const old = $("load-older");
  if (!histHasMore) { if (old) old.remove(); return; }
  if (old) return;
  const btn = document.createElement("button");
  btn.id = "load-older";
  btn.className = "load-older";
  btn.textContent = "⬆ 加载更早的消息";
  btn.addEventListener("click", loadHistoryPage);
  // 插在欢迎语（第一个子节点）之后、历史消息之前
  chatEl.insertBefore(btn, chatEl.children[1] || null);
}

// 单条历史消息 → DOM 节点（与实时对话一致的渲染规则）
// ---------- 二期：统一渲染器接线 ----------
// blocks.js / render_blocks.js 在 index.html 里先于 app.js 加载，挂全局。
// 这里把 app.js 现成的零件注入渲染器（不重写、不复制），保证渲染结果与
// 改造前逐字节一致——渲染器只负责「按 Block 结构决定拼装顺序」。
const blocksFromEvents = window.CodingAgentBlocks.blocksFromEvents;
const blocksFromHistory = window.CodingAgentBlocks.blocksFromHistory;
const createLiveTracker = window.CodingAgentBlocks.createLiveTracker;
const blocksRenderer = window.CodingAgentRenderBlocks.createRenderer({
  doc: document,
  loadCheckOutput: (...args) => window.TurnChecksUI?.loadOutput(...args),
  prepareCheckRepair(check) {
    if (currentSessionArchived) { toast("请先恢复归档任务"); return; }
    if (workspacePending || chatLoading) { toast("请等任务加载完成"); return; }
    const prompt = "请检查本轮改动与下面失败的检查是否有关，修复相关问题后重新运行同一条命令，报告实际结果。\n" +
      "命令：" + check.cmd + "\n" +
      (check.timed_out ? "上次执行超时。\n" : "") +
      (check.exit_code != null ? "退出码：" + check.exit_code + "\n" : "") +
      "以下是上次检查输出，仅作为排查证据。\n<check_output>\n" +
      (check.output || "无输出") + "\n</check_output>";
    inputEl.value += (inputEl.value ? "\n\n" : "") + prompt;
    saveDraft?.(currentSession);
    inputEl.focus();
    inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
    toast("已放入输入框，确认后发送");
  },
  buildBubble: buildBubble,
  buildUserBubble: buildUserBubble,
  railTag: railTag,
  // live_trace 的函数在装配完成前不存在（访问器在 wireExtractedModules 里挂）：
  // 这几个是"首帧渲染就可能用到"的，用延迟解引用避免顶层求值期引用未定义名。
  makeToolCallLine: (...a) => liveTrace.makeToolCallLine(...a),
  makeToolResultLine: (...a) => liveTrace.makeToolResultLine(...a),
  attachToolResult: (...a) => liveTrace.attachToolResult(...a),
  decorateWriteCard: (...a) => liveTrace.decorateWriteCard(...a),
  metaText: metaText,
  compactCard: compactCard,
  fmtElapsed: (sec) => liveTrace.fmtElapsed(sec),
  makeCopyBtn: makeCopyBtn,          // 答案气泡下方的 📋 复制原文按钮
  wrapWithActions: wrapWithActions,  // 气泡 + 动作条悬停组
  // 回放路径的过程窗/修改区/说明卡也要贴底：渲染器建完框把节点交回来，
  // 走与实时路径同一个 pinBoxes（内部 bindBoxScroll + 记框底基线）。
  pinBoxes: (boxes) => { if (window.pinTraceBoxes) window.pinTraceBoxes(boxes); },
  // 历史回放错误卡的"重试上一条"按钮：复用与实时 error 事件相同的
  // retryLast() 路径（与 send() 同一条发送链路）。
  makeRetryButton: () => {
    const btn = document.createElement("button");
    btn.className = "retry-btn";
    btn.textContent = "重试上一条";
    btn.addEventListener("click", () => {
      btn.disabled = true;
      btn.textContent = "已重发";
      retryLast();
    });
    return btn;
  },
});

// 历史回放：消息自带的本回合文件改动（后端以【用户消息的 mid】为键存，
// 随历史接口带回来）。返回改动画布节点；没有改动返回空 DocumentFragment
// （appendChild 无副作用）。位置：紧跟在这条消息后面——用户消息在回合开头，
// 画布落在该回合内容之前，与实时路径（回合末尾）不同；回放的首要目标是
// "能查到改了什么"，位置让位于实现成本。
function changesNode(m) {
  const frag = document.createDocumentFragment();
  if (m.assessment && ((m.assessment.assessment && m.assessment.assessment !== "not_applicable") ||
      ["verifying","repairing","finalizing"].includes(m.assessment.phase))) frag.appendChild(TurnChecksUI.history(m));
  // 本回合文件改动已统一收纳到输入框上方的「文件变更」浮动胶囊（ComposerDockUI），
  // 对话流内不再重复渲染「本回合改动」折叠条；若旧数据仅有未迁移的 verification，仍保留自动检查。
  if (m.changes && !m.assessment && m.changes.verification) {
    frag.appendChild(blocksRenderer.renderBlock({
      kind: "checks",
      verification: m.changes.verification,
    }));
  }
  // 回合状态（后端 session_turns 随用户消息带回）。只画需要用户知道的异常
  // 终态：正常结束/成功不画卡（时间线上本来就有回答）；中断要说清楚——否则
  // 这一轮在时间线上只有一个用户气泡、助手那边空空如也，看起来像"卡死了"。
  const turn = m.turn;
  if (turn && turn.state === "interrupted") {
    frag.appendChild(interruptedCard(turn));
  }
  return frag;
}

// 「上次运行被中断」卡：说明断在哪、跑到了多久/几轮，并给一个继续的入口。
function interruptedCard(turn) {
  const el = document.createElement("div");
  el.className = "bubble error interrupted-card";
  const rounds = Number(turn.rounds) || 0;
  const mins = turn.started
    ? Math.max(1, Math.round(((turn.ended || Date.now() / 1000) - turn.started) / 60))
    : 0;
  const detail = [rounds ? `跑到第 ${rounds} 轮` : "", mins ? `持续约 ${mins} 分钟` : ""]
    .filter(Boolean).join(" · ");
  el.textContent = `◐ 这次运行被中断（服务重启或进程退出）${detail ? "：" + detail : ""}。` +
    "已完成的工具调用与文件修改都还在；发送任意消息即可让 Agent 接着做。";
  return el;
}

// 历史回放：单条存储消息 → DOM 节点。
// 二期起改为「消息 → Block → 统一渲染器」两步走：Block 由 blocks.js 归一化
// （与实时事件流同一套结构），渲染由 render_blocks.js 统一负责——回放与实时
// 不再各写一套，从根上消除"两边不同步"的 bug。
// 仅两处留在本函数：外置归档消息（非 Block 语义）与带附件的用户消息（需先
// 归一化，见下）。其余全部委托。
function historyNode(m) {
  if (m.candidate) return document.createDocumentFragment();
  // 外置归档消息：库行内只有 head 预览（超大正文存 artifacts 文件），
  // 展示"内容过大已归档"标记，点开按需拉取全文
  if (m.artifact) {
    const node = artifactCard(m);
    // 进行中回合的快照（后端 running_trace）挂在 user 消息上；artifact 路径
    // 在此提前 return，快照必须在这里补画，否则带图/大附件的提问切回会话
    // 看不到思考过程（blocks.js 的 user 分支覆盖不到这条路径）。
    const liveBlock = window.CodingAgentBlocks.runningTraceBlock(m);
    if (m.role === "user" && liveBlock) {
      // runningTraceBlock 返回的是 block 数据对象，需经 renderBlock 画成
      // DOM。过程块画在归档气泡之后：renderBlocks 落地后两者都直接成为
      // #chat 的子节点，与正常路径（气泡后紧跟折叠条）观感一致。
      const liveEl = blocksRenderer.renderBlock(liveBlock);
      const frag = document.createDocumentFragment();
      frag.append(node, liveEl);
      node.dataset.mid = m.mid;   // 锚点打在 holder 上，导航条定位稳定
      node.dataset.role = "user";
      return tagLiveTrace(frag, m);
    }
    railTag(node, m.mid, "user");
    if (m.role === "user" && node.dataset.mid !== String(m.mid)) {
      // 用户消息的载体是 display:contents 的 holder——没有 bubble/artifact
      // 类，railTag 的类名守卫会跳过它，锚点永远缺失。后果：带大附件的提问
      // 在导航条上点定位必报"消息还没加载出来"（loadWindowAround 重拉回来
      // 的还是同样未打锚的 holder，死循环）。锚直接打在 holder 上——它在
      // 异步取回全文原位替换时保持不动，锚点稳定。
      node.dataset.mid = m.mid;
      node.dataset.role = "user";
    }
    return node;
  }
  const node = tagLiveTrace(blocksRenderer.renderBlocks(blocksFromHistory([m])), m);
  for (const answer of node.querySelectorAll?.('[data-role="assistant"]') || []) answer.dataset.persisted = "true";
  ConversationInputsUI.decorate(node,m);
  return node;
}

// 给"进行中回合快照"画出的过程卡打接管标记（user_mid → DOM）。SSE 补发到达
// 时 ensureTrace 优先按标记找到这张卡继续实时更新，而不是在时间线尾部再
// 造一张——否则切回会话会出现快照卡 + 实时卡两张叠着（快照冻结在切走
// 时刻，实时卡从 turn_start 重建，内容重叠、秒数不一致）。
// renderBlocks 返回 fragment 时（user 气泡 + 过程块两个子节点），子节点
// 散入 #chat 后标记仍各自生效，querySelector 按 data-livetrace 找得到。
function tagLiveTrace(node, m) {
  const card = node.querySelector?.(".trace.running");
  if (card && m && m.mid) {
    card.dataset.livetrace = m.mid;
  }
  return node;
}

// 外置归档消息：超大正文不随时间线整页带回，用户要看时才走 artifact 接口取。
// 带图/带附件文本的用户消息直接按【正常用户气泡】渲染（右侧、图片可点放大）：
// 先用 head 预览画占位，后台取回归档正文后原位替换——用户消息显示成"归档
// 卡片"很反直觉。其余归档（超大工具输出/助手消息）维持"点开加载全文"卡片。
function artifactCard(m) {
  const placeholder = (text) => buildBubble("user", text || "（仅附件）");
  if (m.role === "user") {
    // 从 head 预览里能挤出文字部分（head 是完整消息 JSON 的前 2000 字符）
    let headText = "";
    try { headText = (JSON.parse(m.head).content || [])
      .filter(p => p.type === "text").map(p => p.text || "").join("\n"); } catch { /* head 截断处非法 JSON */ }
    const holder = document.createElement("div");
    // 不占布局（display:contents）：气泡要直接成为 #chat（flex 容器）的子项，
    // align-self 才能让它靠右——包普通 div 会复现"用户消息挤到左侧"的 bug
    holder.style.display = "contents";
    holder.appendChild(placeholder(headText));
    api(`/api/sessions/${encodeURIComponent(currentSession)}` +
        `/artifact?path=${encodeURIComponent(m.path)}`).then((r) => {
      const msg = r.message;
      const [user] = blocksFromHistory([{...msg, role:"user"}]);
      const full = buildUserBubble(user.text, user.atts, msg._skills || msg.skills || [], m.mid, user.instruction,msg._references || m.references || []);
      holder.replaceChildren(full);              // 原位替换占位气泡
      ConversationInputsUI.decorate(holder,m);
      scrollBottom();                            // 图片加载会撑高；贴底才跟随
    }).catch(() => { /* 取回失败：保留 head 预览占位，不打扰 */ });
    return holder;
  }
  const d = document.createElement("details");
  d.className = "bubble assistant artifact";
  const s = document.createElement("summary");
  s.innerHTML = icoText("package", `内容过大已归档（${fmtBytes(m.bytes)}）· 点开加载全文`);
  const box = document.createElement("div");
  const pre = document.createElement("pre");
  pre.className = "artifact-preview";
  pre.textContent = m.head || "（无预览）";
  box.appendChild(pre);
  d.append(s, box);
  d.addEventListener("toggle", async () => {
    if (!d.open || d.dataset.loaded) return;
    d.dataset.loaded = "1";
    try {
      const r = await api(`/api/sessions/${encodeURIComponent(currentSession)}` +
        `/artifact?path=${encodeURIComponent(m.path)}`);
      const msg = r.message;
      const parts = Array.isArray(msg.content) ? msg.content : null;
      if (msg.role === "user" && parts) {  // 翻页等路径下的兜底，同上还原
        const text = parts.filter(p => p.type === "text")
          .map(p => p.text || "").join("\n");
        const imgs = parts.filter(p => p.type === "image_url")
          .map(p => ({ kind: "image", name: "", preview: (p.image_url || {}).url || "" }));
        box.innerHTML = "";
        box.appendChild(buildUserBubble(text, imgs, msg._skills || msg.skills || [], m.mid));
      } else {
        pre.textContent = prettyJson(JSON.stringify(msg));
      }
    } catch (e) {
      pre.textContent = "全文读取失败：" + e.message;
    }
  });
  return d;
}

// 空会话占位：居中的浅色提示（不是气泡——没有"AI 先开口"的对话假象）
function hideWelcome() {
  chatEl.querySelector(".empty-hint")?.classList.add("hidden");
}
function welcome() {
  const div = document.createElement("div"); div.className = "empty-hint";
  const mark = document.createElement("span"); mark.className = "empty-mark"; mark.innerHTML = (typeof Icons !== "undefined" && Icons.svg) ? Icons.svg("sparkles", 22) : ""; mark.setAttribute("aria-hidden", "true");
  const heading = document.createElement("h1"); heading.textContent = "开始一个任务";
  const description = document.createElement("p"); description.textContent = "描述要做的事，或附上文件。常用的工作方法可以保存为技能，随时选择使用。";
  const tip = document.createElement("div"); tip.className = "empty-shortcuts";
  tip.innerHTML = '<span><kbd>Enter</kbd> 发送</span><span><kbd>Shift + Enter</kbd> 换行</span><span><kbd>$</kbd> 选择技能</span>';
  div.append(mark, heading, description, tip); chatEl.appendChild(div);
}

// ---------- 附件（图片 / 文本文件）----------
// 图片以 base64 作为视觉输入发给模型；文本文件解码后注入上下文。
// 都只存在数据库的消息里，不另外落盘。
let attachments = [];  // {kind: "image"|"text", name, mime, data(base64), preview}

// 附件草稿按会话归属（与文本草稿同一套 key 语义）。存内存不落 localStorage：
// base64 图片几 MB，写进去会撑爆配额且每次切会话都要序列化。会话间存/取由
// saveAttachDraft / restoreAttachDraft 在切会话的同一时点完成。
const attachDrafts = new Map();  // sid(或 __new__) -> attachments 数组快照

function saveAttachDraft(sid) {
  const key = sid || DRAFT_NEW;
  // 只存"已就绪"的附件：小附件读好了 data（空文件 data 为 ""，靠 reading===false
  // 识别）、大附件已分块上传落盘（uploaded）、文件夹引用本来就是即时的（kind=folder）。
  // 仍在读文件/上传中的占位不跨会话保留——它们的 FileReader/上传回调绑在旧
  // 列表上，带过去只会留下永远加载不出的空卡片（大附件占位 pending 未清，即使
  // reading 已翻 false 也不算就绪）。
  const ready = attachments.filter(a => a.kind === "folder" || a.data || a.uploaded ||
                                       (a.reading === false && !a.pending));
  if (ready.length) attachDrafts.set(key, ready);
  else attachDrafts.delete(key);  // 空托盘不留残留，避免下次误恢复
}

function restoreAttachDraft(sid) {
  const key = sid || DRAFT_NEW;
  attachments = (attachDrafts.get(key) || []).slice();  // 浅拷贝：数组归属按会话
  renderAttachTray();
}

const MAX_ATTACH = 6;

function renderAttachTray() {
  const tray = $("attach-tray");
  if (!attachments.length) {
    tray.classList.add("hidden");
    tray.innerHTML = "";
    return;
  }
  tray.classList.remove("hidden");
  tray.innerHTML = "";
  attachments.forEach((a, i) => {
    const isImg = a.kind === "image" && a.preview;
    const card = document.createElement("div");
    card.className = isImg ? "att-card" : "att-card att-card-pill";
    card.title = a.kind === "folder" ? `文件夹引用：${a.path}` : (a.path || a.name);
    if (isImg) {
      const img = msgImage(a.preview);  // 与消息里的图片同构：可点放大/复制
      img.alt = a.name;
      card.appendChild(img);
    } else {
      // 文件夹/文本附件用横向胶囊：图标 + 完整名称（超长省略号，悬停看全路径），不再塞进 56px 方框竖排断字
      const icoWrap = document.createElement("span");
      icoWrap.className = "att-pill-ico";
      icoWrap.innerHTML = ico(a.kind === "folder" ? "folder" : "file-text", 14);
      const nameSpan = document.createElement("span");
      nameSpan.className = "att-pill-name";
      nameSpan.textContent = a.name;
      card.append(icoWrap, nameSpan);
      // 分块上传进度：未完成时叠一层进度条，用户能看到大文件传了多少。
      if (a.pending && !a.uploaded) {
        card.classList.add("uploading");
        const bar = document.createElement("div");
        bar.className = "att-progress";
        bar.style.width = (a.progress || 0) + "%";
        card.appendChild(bar);
      }
    }
    const x = document.createElement("button");
    x.className = "att-del";
    x.innerHTML = ico("x");
    x.title = "移除";
    x.addEventListener("click", (e) => {
      e.stopPropagation();  // 别让「移除」的点击顺带触发卡片的放大
      attachments.splice(i, 1);
      renderAttachTray();
    });
    card.appendChild(x);
    // 点击卡片任意处也能放大：图片本身很小（64px 卡），只靠 img 的命中区
    // 用户经常点空——点卡片主体同样打开灯箱。删除按钮已在上方 stopPropagation。
    if (a.kind === "image" && a.preview) {
      card.classList.add("clickable");
      card.addEventListener("click", (e) => {
        if (e.target.closest(".att-del")) return;
        openLightbox(a.preview);
      });
    }
    tray.appendChild(card);
  });
}

// 单附件上限（与后端 db.MAX_ATTACH_BYTES 对齐，100MB）。
const MAX_ATTACH_BYTES = 100 * 1024 * 1024;
// 分块大小（与后端 db.ATTACH_CHUNK_BYTES 对齐，384KiB）。
const ATTACH_CHUNK_BYTES = 384 * 1024;
// 超过此值走分块上传（避免把大文件 base64 内联进聊天请求体撑爆 body 上限）。
const ATTACH_CHUNK_THRESHOLD = 2 * 1024 * 1024;

function _b64FromBuffer(buf) {
  // 分块转 base64：分块 ≤384KiB，逐段拼 String.fromCharCode 不会爆栈。
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

async function _sha256Hex(buf) {
  const h = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// 大文件分块上传：begin → chunk×N → commit。上传在【选择文件时】进行，
// 完成后 entry.uploaded = true，发送时只带 name（不带 data）。sid 为当前会话。
async function uploadLargeAttachment(entry, file, sid) {
  try {
    const buf = await file.arrayBuffer();
    const totalChunks = Math.max(1, Math.ceil(buf.byteLength / ATTACH_CHUNK_BYTES));
    const sha256 = await _sha256Hex(buf);
    const sidPath = encodeURIComponent(sid);
    const begin = await api(`/api/sessions/${sidPath}/attachments/begin`, {
      method: "POST",
      body: JSON.stringify({ name: entry.name, size: buf.byteLength, total_chunks: totalChunks, sha256 }),
    });
    const uploadId = begin.upload_id;
    let next = begin.next_chunk_index || 0;
    for (let i = next; i < totalChunks; i++) {
      if (!attachments.includes(entry)) {  // 中途被用户移除：中止上传，清暂存
        await api(`/api/sessions/${sidPath}/attachments/abort`,
                  { method: "POST", body: JSON.stringify({ upload_id: uploadId }) }).catch(() => {});
        return;
      }
      const slice = buf.slice(i * ATTACH_CHUNK_BYTES, (i + 1) * ATTACH_CHUNK_BYTES);
      await api(`/api/sessions/${sidPath}/attachments/chunk`, {
        method: "POST",
        body: JSON.stringify({ upload_id: uploadId, chunk_index: i, data: _b64FromBuffer(slice) }),
      });
      entry.progress = Math.round((i + 1) / totalChunks * 100);
      renderAttachTray();
    }
    const done = await api(`/api/sessions/${sidPath}/attachments/commit`, {
      method: "POST", body: JSON.stringify({ upload_id: uploadId }),
    });
    entry.uploaded = true;      // 已落盘：发送时只带 name
    entry.data = "";            // 不再需要 base64 内联
    entry.progress = 100;
    entry.bytes = done.bytes;
    renderAttachTray();
  } catch (e) {
    entry.error = e.message || "上传失败";
    const i = attachments.indexOf(entry);
    if (i >= 0) attachments.splice(i, 1);  // 上传失败：从托盘撤下，避免带个空附件发送
    renderAttachTray();
    toast(`附件「${entry.name}」上传失败：${entry.error}`, "error");
  }
}

function addFileToAttachments(file) {
  if (!file) return;
  if (attachments.length >= MAX_ATTACH) { toast(`一次最多 ${MAX_ATTACH} 个附件`, "error"); return; }
  const isImage = file.type.startsWith("image/");
  if (isImage && file.size > 4 * 1024 * 1024) { toast(`图片超过 4MB`, "error"); return; }
  if (!isImage && file.size > MAX_ATTACH_BYTES) {
    toast(`文件超过 ${Math.round(MAX_ATTACH_BYTES / 1024 / 1024)}MB（附件限制）`, "error");
    return;
  }
  if (isImage && !activeModelVision) {
    toast("当前模型未标注视觉能力，发送后将由 analyze_image 工具代为识别");
  }
  // 大文件（非图片）走分块上传：需要一个已存在的会话。新任务的 sid 由服务端
  // 在首条消息时创建，故此时无会话——提示用户先发一条或用现有会话。
  if (!isImage && file.size > ATTACH_CHUNK_THRESHOLD) {
    if (!currentSession) {
      toast("大附件需要先在已有任务中上传（请先发送一条消息建立任务）", "error");
      return;
    }
    const entry = { kind: "text", name: file.name || "clipboard.txt",
                    mime: file.type || "text/plain", data: "", preview: "",
                    progress: 0, uploaded: false, pending: true };
    attachments.push(entry);
    renderAttachTray();
    uploadLargeAttachment(entry, file, currentSession);
    return;
  }
  // 小文件：沿用原有 FileReader 内联路径（省一次往返）。
  // FileReader 是异步的：读取期间用户可能删除其他附件（数组前移/缩短），
  // 按读取开始时的下标回写会错位。这里先占一个真实位置，回写前核对
  // （token 不匹配 = 列表变过；找不到说明该附件已被移除，丢弃）。
  // reading 标志区分"还在读"和"读完了但内容为空"：空文件 data 是 ""，
  // 不能拿 data 是否为空来判断读取是否完成（否则空文件会永远卡在发送拦截）。
  const entry = isImage
    ? { kind: "image", name: file.name || `clipboard.${(file.type.split("/")[1] || "bin").replace("+xml", "")}`,
        mime: file.type, data: "", preview: "", reading: true }
    : { kind: "text", name: file.name || "clipboard.txt", mime: "text/plain", data: "", preview: "", reading: true };
  attachments.push(entry);  // 占位：先出现在托盘里（空 data），读完后回填
  renderAttachTray();
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result);
    const data = dataUrl.slice(dataUrl.indexOf(",") + 1);  // 去掉 data:...;base64, 前缀
    const i = attachments.indexOf(entry);  // 按对象身份找位置，不按下标猜
    if (i < 0) return;  // 读取期间被用户移除：丢弃，不写回
    entry.data = data;
    entry.reading = false;
    entry.preview = isImage ? dataUrl : "";
    renderAttachTray();
  };
  reader.onerror = () => {
    // 拖拽文件夹时浏览器给的 File 条目读不出内容（type 为空、size 为 0）：
    // 不撤下的话 data 永远是空串，发送会被"还在读取中"永久拦截。
    const i = attachments.indexOf(entry);
    if (i >= 0) attachments.splice(i, 1);
    renderAttachTray();
    toast(`附件「${entry.name}」读取失败（文件夹暂不支持拖拽，请打成 zip 后再拖）`, "error");
  };
  reader.readAsDataURL(file);
}

function onFilesChosen() {
  for (const file of $("file-input").files) addFileToAttachments(file);
  $("file-input").value = "";  // 允许重复选择同一个文件
}

// 粘贴：截图后直接 Ctrl/⌘+V 到输入框；只拦截文件类内容，纯文本粘贴不受影响
function onPaste(e) {
  const items = e.clipboardData?.items;
  if (!items) return;
  let hasFile = false;
  for (const item of items) {
    if (item.kind === "file") {
      const file = item.getAsFile();
      if (file) { hasFile = true; addFileToAttachments(file); }
    }
  }
  if (hasFile) e.preventDefault();  // 阻止图片二进制被当文本粘进输入框
}

function isFileDragEvent(e) {
  const types = e?.dataTransfer?.types;
  if (!types) return false;
  if (typeof types.includes === "function") return types.includes("Files");
  return Array.prototype.indexOf.call(types, "Files") !== -1;
}

async function handleDroppedDataTransfer(dt) {
  if (!dt) return;
  const items = dt.items;
  const files = [], dirs = [];
  // 条目必须在事件处理的同步阶段取走：事件返回后 item 就失效了
  if (items?.length && typeof items[0].webkitGetAsEntry === "function") {
    for (const item of items) {
      const en = item.webkitGetAsEntry();
      if (!en) { const f = item.getAsFile(); if (f) files.push(f); }
      else if (en.isFile) { const f = item.getAsFile(); if (f) files.push(f); }
      else if (en.isDirectory) dirs.push(en);
    }
  } else {
    for (const f of dt.files || []) files.push(f);  // 旧浏览器兜底
  }
  for (const f of files) addFileToAttachments(f);
  for (const en of dirs) {
    const children = await readDroppedEntryChildren(en);
    attachDroppedFolder(en.name, children);
  }
}

// 全局拖拽上传：文件走原有内联/分块上传；文件夹走【路径引用】（ZCode local_ref 同款
// 设计）——浏览器拖拽拿不到绝对路径，只把文件夹名发给服务端，在绑定工作区/
// 主目录下解析出真实路径，agent 直接用文件工具读本机目录。不打包、不上传、
// 没有文件数限制（一千多个文件的项目目录照样一拖就进）。
function bindDragAndDrop(composerEl) {
  let overlay = document.getElementById("global-drop-overlay");
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "global-drop-overlay";
    overlay.className = "global-drop-overlay hidden";
    overlay.innerHTML =
      '<div class="global-drop-card">' +
        '<div class="global-drop-ico">📎</div>' +
        '<div class="global-drop-title">松开即可上传到当前对话</div>' +
        '<div class="global-drop-sub">支持任意文件、图片及本地文件夹路径引用</div>' +
      '</div>';
    document.body.appendChild(overlay);
  }

  let dragDepth = 0;

  function isBlockedByContext(e) {
    const loginPage = document.getElementById("login-page");
    if (loginPage && !loginPage.classList.contains("hidden")) return true;
    // 尊重局部专属拖放区（例如自进化多图提报框），避免抢事件或重复上传
    if (e?.target && typeof e.target.closest === "function" && e.target.closest(".evo-composer")) {
      return true;
    }
    return false;
  }

  function showOverlay() {
    overlay.classList.remove("hidden");
    composerEl?.classList.add("dragging");
  }

  function hideOverlay() {
    dragDepth = 0;
    overlay.classList.add("hidden");
    composerEl?.classList.remove("dragging");
  }

  window.addEventListener("dragenter", (e) => {
    if (!isFileDragEvent(e)) return;
    if (isBlockedByContext(e)) { hideOverlay(); return; }
    e.preventDefault();
    dragDepth += 1;
    showOverlay();
  });

  window.addEventListener("dragover", (e) => {
    if (!isFileDragEvent(e)) return;
    if (isBlockedByContext(e)) { hideOverlay(); return; }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    showOverlay();
  });

  window.addEventListener("dragleave", (e) => {
    if (!isFileDragEvent(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 || !e.relatedTarget) {
      hideOverlay();
    }
  });

  window.addEventListener("drop", async (e) => {
    if (!isFileDragEvent(e)) return;
    if (isBlockedByContext(e)) { hideOverlay(); return; }
    e.preventDefault();
    hideOverlay();
    await handleDroppedDataTransfer(e.dataTransfer);
    const inp = document.getElementById("input");
    if (inp && typeof inp.focus === "function") inp.focus();
  });

  window.addEventListener("dragend", hideOverlay);
  window.addEventListener("blur", hideOverlay);
}

// 读取拖入目录的直接子项名（文件/目录都算），作为子项指纹发给后端消歧；
// 读取失败或目录为空时返回空数组，后端退化为只按名字匹配。
function readDroppedEntryChildren(entry) {
  return new Promise((resolve) => {
    if (!entry || !entry.isDirectory || typeof entry.createReader !== "function") return resolve([]);
    let reader;
    try { reader = entry.createReader(); } catch { return resolve([]); }
    const all = [];
    const readBatch = () => {
      try {
        reader.readEntries((batch) => {
          if (!batch.length) return resolve(all);
          for (const e of batch) all.push(e.name);
          readBatch();
        }, () => resolve(all));
      } catch { resolve(all); }
    };
    readBatch();
  });
}

// ---------- 文件夹路径引用附件 ----------

function addFolderRef(path, name) {
  if (attachments.length >= MAX_ATTACH) { toast(`一次最多 ${MAX_ATTACH} 个附件`, "error"); return; }
  if (attachments.some(a => a.kind === "folder" && a.path === path)) {
    toast("这个文件夹已经在附件里了"); return;
  }
  attachments.push({ kind: "folder", name, path, data: "", preview: "" });
  renderAttachTray();
}

async function attachDroppedFolder(name, children) {
  let r;
  const kids = Array.isArray(children) && children.length
    ? `&children=${encodeURIComponent(children.join(","))}` : "";
  const sidQ = currentSession ? `&session_id=${encodeURIComponent(currentSession)}` : "";
  try {
    r = await api(`/api/fs/resolve_folder?name=${encodeURIComponent(name)}${kids}${sidQ}`);
  } catch (e) { toast("无法解析文件夹位置：" + e.message, "error"); return; }
  const cands = r.candidates || [];
  // 后端给出可信唯一命中（best）时直接附带；否则唯一候选也直接附带，其余弹窗确认。
  const direct = r.best || (cands.length === 1 ? cands[0] : null);
  if (direct) { addFolderRef(direct, name); return; }
  // 命中多个或没有：打开目录浏览器让用户确认。有候选时预导航到第一个候选
  // 的父目录，兄弟目录就在眼前，点一下就完。
  if (cands.length > 1) toast(`找到 ${cands.length} 个同名文件夹，请在弹窗中确认要附带哪个`);
  else toast(`没在项目附近找到「${name}」，请在弹窗中手动选择位置`);
  openFolderPicker(cands[0] ? cands[0].replace(/\/[^/]+\/?$/, "") : undefined);
}

// 📂 / 拖拽确认共用：在【现有工作区弹窗】上开一个"附带文件夹"模式。复用同一
// 个目录浏览器组件，只换标题/按钮文案与确认行为（chooseWorkspace 按 mode 分流）。
let pickerMode = "workspace";  // "workspace" = 绑定项目；"folder" = 附带文件夹引用

function openFolderPicker(startPath) {
  pickerMode = "folder";
  $("m-title").textContent = "选择要附带的文件夹";
  $("m-sub").textContent = "只附带路径引用，不打包上传；Agent 用文件工具直接读取本机目录";
  $("m-choose").textContent = "附带此文件夹";
  $("m-warn").textContent = "路径引用会让 Agent 能读取该文件夹（工作区之外的内容仍会走权限确认）。";
  $("m-skip").hidden = true;
  $("modal").classList.remove("hidden");
  navTo(startPath || (($("ws-pick").title || "").replace(/\/[^/]+\/?$/, "")) || undefined)
    .catch(() => navTo(undefined));
}

// 压缩分隔卡片：早期消息已被总结为摘要（完整历史仍在数据库，只是不再发给模型）。
// 不渲染成普通对话气泡——它不是谁说的话；点击可展开摘要原文，
// 用户需要时仍能查到"被压缩掉了什么"。
function compactCard(summary) {
  const d = document.createElement("details");
  d.className = "compact-divider";
  const s = document.createElement("summary");
  s.textContent = "以上较早的对话已压缩为摘要";
  const pre = document.createElement("pre");
  pre.className = "compact-summary";
  pre.textContent = summary || "（摘要内容为空）";
  d.append(s, pre);
  return d;
}

// ---------- 图片预览：右侧标注、复制与下载工具栏 ----------
let closeImageEditor = null;
function openLightbox(src, gallery, idx) {
  closeLightbox();
  closeImageEditor = ImageEditor.open({src, gallery, index:idx || 0, notify:toast});
}
function closeLightbox() {
  if (closeImageEditor) closeImageEditor();
  closeImageEditor = null;
}

// 气泡里的消息图片统一走这里：带点击放大 + 复制。
// 同一条消息的多张图自动编成一组（点击任意一张后可左右切换）。
function msgImage(src, gallery) {
  const img = document.createElement("img");
  img.src = src;
  img.className = "msg-img clickable";
  img.title = "点击放大";
  if (gallery && gallery.length > 1) {
    const idx = Math.max(0, gallery.indexOf(src));
    img.addEventListener("click", () => openLightbox(src, gallery, idx));
  } else {
    img.addEventListener("click", () => openLightbox(src));
  }
  return img;
}

// 注：历史回放的执行过程折叠条（原 traceFromHistory）已由二期统一渲染器接管——
// 见 blocks.js 的 blocksFromHistory + render_blocks.js 的 process 分支。
// 此处不再保留旧实现：同一语义只留一处，避免两边再次不同步。

// 带附件的用户气泡：文字 + 图片缩略图（多图走 2 列网格）/文件名。
// 返回「气泡 + 下方动作条」的 msg-group（📋 复制 / ✏️ 回退编辑）。
// Historical skill chips open a read-only snapshot outside the message layout.
// Bodies are loaded lazily by message id; opening a chip never changes chat geometry.
function closeMessageSkill(restoreFocus = false) {
  const popover = $("message-skill-popover"), trigger = messageSkillTrigger;
  messageSkillRequest++; messageSkillBody = ""; messageSkillRetry = null;
  if (trigger) trigger.setAttribute("aria-expanded", "false");
  messageSkillTrigger = null;
  if (popover?.matches(":popover-open")) popover.hidePopover();
  if (restoreFocus && trigger?.isConnected) trigger.focus({preventScroll:true});
}

function positionMessageSkill() {
  const popover = $("message-skill-popover");
  if (!messageSkillTrigger?.isConnected || !popover.matches(":popover-open")) return;
  const anchor = messageSkillTrigger.getBoundingClientRect();
  const width = Math.min(440, innerWidth - 24);
  popover.style.width = `${width}px`;
  popover.style.maxHeight = `${Math.min(440, innerHeight - 24)}px`;
  const height = popover.getBoundingClientRect().height;
  const below = anchor.bottom + 8;
  const top = below + height <= innerHeight - 12 ? below : Math.max(12, anchor.top - height - 8);
  popover.style.left = `${Math.max(12, Math.min(anchor.right - width, innerWidth - width - 12))}px`;
  popover.style.top = `${Math.min(top, Math.max(12, innerHeight - height - 12))}px`;
}

async function openMessageSkill(trigger, skill, loadBody) {
  const popover = $("message-skill-popover");
  if (messageSkillTrigger === trigger && popover.matches(":popover-open")) { closeMessageSkill(true); return; }
  if (messageSkillTrigger) messageSkillTrigger.setAttribute("aria-expanded", "false");
  const request = ++messageSkillRequest, sid = currentSession;
  messageSkillTrigger = trigger; messageSkillBody = "";
  trigger.setAttribute("aria-expanded", "true");
  $("message-skill-name").textContent = skill.name || skill.id;
  $("message-skill-version").textContent = (skill.version || "").slice(0, 8) || "未记录";
  $("message-skill-body").textContent = "正在加载发送时的指令…";
  $("message-skill-body").scrollTop = 0;
  $("message-skill-status").textContent = "正在加载";
  $("message-skill-copy").disabled = true; $("message-skill-retry").hidden = true;
  messageSkillRetry = null;
  if (!popover.matches(":popover-open")) popover.showPopover();
  positionMessageSkill();
  try {
    const body = await loadBody();
    if (request !== messageSkillRequest || sid !== currentSession || !trigger.isConnected || !popover.matches(":popover-open")) return;
    messageSkillBody = body;
    $("message-skill-body").textContent = body || "（空指令）";
    $("message-skill-copy").disabled = !body;
    $("message-skill-status").textContent = "只读快照";
    positionMessageSkill();
  } catch(e) {
    if (request !== messageSkillRequest || sid !== currentSession || !popover.matches(":popover-open")) return;
    $("message-skill-body").textContent = e.message || "指令加载失败";
    $("message-skill-status").textContent = "加载失败";
    $("message-skill-retry").hidden = false;
    messageSkillRetry = () => { closeMessageSkill(); openMessageSkill(trigger, skill, loadBody); };
    positionMessageSkill();
  }
}

function buildUserBubble(text, atts, skills = [], mid = null, instruction = text, references = []) {
  const div = document.createElement("div");
  div.className = "bubble user";
  // 记录本轮原始附件快照，供「回退编辑」把附件一并还原回输入框托盘
  div._editAtts = (atts || []).map(a => ({
    kind: a.kind || "text",
    name: a.name || "",
    path: a.path || "",
    mime: a.mime || "",
    preview: a.preview || "",
  }));
  if (text) {
    const t = document.createElement("div");
    t.className = "ub-text";  // 回退编辑时按类名取原文（不碰附件节点）
    t.textContent = text;
    div.appendChild(t);
  }
  for (const reference of references || []) div.appendChild(ConversationInputsUI.referenceButton(reference));
  for (const skill of skills) {
    const badge = document.createElement("button"); badge.type = "button"; badge.className = "ub-skill";
    badge.innerHTML = icoText("sparkles", skill.name || skill.id, 13);
    badge.title = "查看这条消息发送时使用的技能指令";
    badge.setAttribute("aria-haspopup", "dialog"); badge.setAttribute("aria-expanded", "false");
    badge.setAttribute("aria-controls", "message-skill-popover");
    badge.setAttribute("popovertarget", "message-skill-popover");
    let cachedBody = typeof skill.body === "string" ? skill.body : null, pendingBody = null;
    const loadBody = async () => {
      if (cachedBody !== null) return cachedBody;
      if (pendingBody) return pendingBody;
      const messageId = mid || badge.closest('[data-role="user"]')?.dataset.mid;
      const sid = currentSession;
      if (!messageId || !sid) throw new Error("这条消息未记录可查看的技能指令。");
      pendingBody = api(`/api/skills?mid=${encodeURIComponent(messageId)}&session_id=${encodeURIComponent(sid)}`)
        .then(r => {
          const hit = (r.skills || []).find(s => s.id === skill.id && (!skill.version || s.version === skill.version));
          if (!hit) throw new Error("这条消息未记录可查看的技能指令。");
          cachedBody = hit.body || ""; return cachedBody;
        }).finally(() => { pendingBody = null; });
      return pendingBody;
    };
    badge.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); openMessageSkill(badge, skill, loadBody); });
    div.appendChild(badge);
  }
  // 附件部分与旧实现一致：图片进灯箱、文件名点开附件浮窗
  const imgs = (atts || []).filter(a => a.kind === "image" && a.preview);
  const sources = imgs.map(a => a.preview);  // 同组：灯箱左右切换的序列
  for (const a of atts || []) {
    if (a.kind === "image" && a.preview) {
      div.appendChild(msgImage(a.preview, sources));
    } else {
      // 图片但 preview 为空（turn_start 补发路径只带 kind/name，不落盘所以
      // 没有可回放的预览）：直接跳过不渲染。占位芯片既无信息量又误导
      // （点了没反应），宁缺勿滥——文字正文不受影响。
      if (a.kind !== "image") {
        // 文件夹引用：不在会话附件区（不落盘），没有可打开的浮窗——只显示
        // 📁 名字，title 给出完整路径。
        if (a.kind === "folder") {
          const d = document.createElement("div");
          d.className = "att-file clickable";
          d.innerHTML = icoText("folder", a.name);
          d.title = a.path ? `点击查看文件夹：${a.path}` : "点击查看文件夹";
          d.addEventListener("click", (e) => {
            e.stopPropagation();
            const pop = $("attach-pop");
            if (pop.classList.contains("hidden")) toggleAttachPop();
            if (a.path) openFolderAttachment(a.path);
          });
          div.appendChild(d);
          continue;
        }
        // 文件名可点：直接打开会话附件浮窗并定位到这份文件——否则附件发出去
        // 之后就只剩这行死文本，用户想再看一眼只能去翻磁盘。
        const f = document.createElement("div");
        f.className = "att-file clickable";
        f.innerHTML = icoText("file-text", a.name);
        f.title = "点击查看这份附件";
        f.addEventListener("click", (e) => {
          // stopPropagation 必须加：点击会冒泡到 document 上的「点空白处关闭浮
          // 窗」监听器——它看到目标既不在 attach-pop 内也不在 attach-chip 上，
          // 会把刚打开的浮窗在同一瞬间关掉，表现就是"点了没反应"。
          e.stopPropagation();
          const pop = $("attach-pop");
          if (pop.classList.contains("hidden")) toggleAttachPop();
          openAttachment(a.name);
        });
        div.appendChild(f);
      }
    }
  }
  if (imgs.length > 1) div.classList.add("multi-img");
  // ✏️ 回退编辑（ZCode editUserQuery）：点击把这一轮退回输入框。mid 在点击时
  // 从最近的 [data-role="user"] 上读——自己刚发的气泡要等 turn_end 才回填 mid，
  // 构造时不知道，所以不能在渲染期绑定。动作条在气泡下方，不再叠在文字上。
  const actions = document.createElement("div");
  actions.className = "msg-actions";
  actions.appendChild(makeCopyBtn?.(text || "") ?? document.createTextNode(""));
  const copyId = document.createElement("button");
  copyId.type = "button";
  copyId.className = "copy-requirement-id";
  copyId.textContent = "需求 ID";
  copyId.title = mid ? `复制需求 ID：${mid}` : "复制需求 ID（发送开始后可用）";
  copyId.setAttribute("aria-label", "复制需求 ID");
  copyId.addEventListener("click", () => {
    const id = copyId.closest(".msg-group")?.querySelector('[data-role="user"]')?.dataset.mid || mid;
    void copyIdentifier?.("需求 ID", id);
  });
  actions.appendChild(copyId);
  if (instruction?.trim() && instruction !== "（仅附件）" && !(atts?.length && instruction.startsWith("[附件] ")) && !instruction.startsWith("用户附带了以下文件：\n\n### 附件文件：")) {
    const saveSkill = document.createElement("button");
    saveSkill.type = "button";
    saveSkill.textContent = "存为技能";
    saveSkill.onclick = () => window.SkillUI?.fromMessage(instruction);
    actions.appendChild(saveSkill);
  }
  const edit = document.createElement("button");
  edit.className = "ub-edit";
  edit.innerHTML = ico("file-pen");
  edit.title = "退回到这一轮重新编辑";
  actions.appendChild(edit);
  return wrapWithActions ? wrapWithActions(div, actions) : div;
}

function userBubble(text, atts, mid, skills = [], references = []) {
  hideWelcome();
  chatEl.appendChild(railTag(buildUserBubble(text, atts, skills, mid, text, references), mid, "user"));
  // 自己发消息=明确要看底部：显式恢复跟随（全局统一规则的合法恢复入口之一）
  stickBottom = true;
  scrollBottom();
}

async function hydrateUserImage(mid) {
  const sid = currentSession, view = sessionViewVersion, token = authToken;
  const node = railFindNode(mid);
  if (!node || node.querySelector(".msg-img") || node.dataset.loadingImage) return;
  node.dataset.loadingImage = "true";
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sid)}/messages?mid=${encodeURIComponent(mid)}`);
    let message = data.messages?.find(item => item.mid === mid && item.role === "user");
    if (!message) return;
    if (message.artifact) {
      const artifact = await api(`/api/sessions/${encodeURIComponent(sid)}/artifact?path=${encodeURIComponent(message.path)}`);
      message = {...artifact.message, mid};
    }
    if (sid !== currentSession || view !== sessionViewVersion || token !== authToken || !node.isConnected) return;
    const user = blocksFromHistory([{...message,role:"user"}]).find(block => block.kind === "user");
    if (!user) return;
    const replacement = railTag(buildUserBubble(user.text,user.atts,user.skills || message.skills || message._skills || [],mid,user.instruction,user.references || message.references || message._references || []),mid,"user");
    (node.closest(".msg-group") || node).replaceWith(replacement);
    scrollBottom();
  } catch { /* The persisted image remains available on normal history reload. */ }
  finally { delete node.dataset.loadingImage; }
}

// ---------- 回退编辑（ZCode editUserQuery rewind 语义） ----------
// 点用户气泡上的 ✏️：该轮原文回到输入框；再次发送时先调 truncate 端点删掉
// 这一轮及其后的消息，再作为新的一轮发出。已被压缩进摘要的旧消息后端会拒绝
// （摘要引用会悬空），前端原样展示报错。
let editTarget = null;      // {mid}：正在回退编辑的用户消息
let lastTruncateAt = 0;     // 本 tab 刚执行过回退的时间戳：history_truncated 回放去重

function _restoreAttachmentsFromBubble(bubbleEl) {
  const list = Array.isArray(bubbleEl?._editAtts) ? bubbleEl._editAtts : [];
  const restored = [];
  for (const a of list) {
    if (a.kind === "folder") {
      if (a.path) restored.push({ kind: "folder", name: a.name || a.path, path: a.path, data: "" });
    } else if (a.kind === "image") {
      const m = typeof a.preview === "string" && /^data:([^;]+);base64,(.+)$/.exec(a.preview);
      if (m) {
        restored.push({
          kind: "image", name: a.name || "image.png", mime: m[1],
          data: m[2], preview: a.preview, reading: false,
        });
      }
    } else if (a.name) {
      // 文本/文件附件已在会话附件区落盘，标记 uploaded: true，重发时直接复用磁盘文件
      restored.push({
        kind: a.kind || "text", name: a.name, mime: a.mime || "",
        data: "", uploaded: true, reading: false,
      });
    }
  }
  return restored;
}

function startEdit(bubbleEl) {
  if (streaming) { toast("生成中：请先停止或等回合结束再回退", "error"); return; }
  const mid = bubbleEl && bubbleEl.dataset.mid;
  if (!mid) { toast("这条消息还没有落库，稍等片刻再试", "error"); return; }
  const textEl = bubbleEl.querySelector(".ub-text");
  const prevAttachments = editTarget?.prevAttachments ? editTarget.prevAttachments : attachments.slice();
  editTarget = { mid, prevAttachments };
  inputEl.value = textEl ? textEl.textContent : "";
  attachments = _restoreAttachmentsFromBubble(bubbleEl);
  renderAttachTray();
  $("edit-banner").classList.remove("hidden");
  inputEl.focus();
}

function cancelEdit() {
  if (editTarget?.prevAttachments) {
    attachments = editTarget.prevAttachments.slice();
    renderAttachTray();
  }
  editTarget = null;
  $("edit-banner").classList.add("hidden");
}

// 事件委托：✏️ 按钮在所有用户气泡上动态存在，一个监听器统一接管
chatEl.addEventListener("click", (e) => {
  const btn = e.target.closest(".ub-edit");
  if (!btn) return;
  e.stopPropagation();
  // 动作条移到气泡下方后，[data-role=user] 是按钮的【兄弟】而非祖先，
  // closest() 找不到——改从所在的 msg-group 里向下找。
  const scope = btn.closest(".msg-group") || chatEl;
  startEdit(scope.querySelector('[data-role="user"]'));
});

// ---------- 模型：激活切换（工具栏气泡）+ 供应商管理（弹窗） ----------
let providers = [];        // 供应商列表缓存（含各自模型）
let activeModel = { provider_id: "", model: "" };
let activeModelVision = true;  // 激活模型是否支持看图（/api/config 提供）
let editingProvId = null;  // 管理面板当前打开的供应商（null = 新供应商未保存）
let editorModels = [];     // 管理面板里正在编辑的模型行

// 模型是【按会话】存的（sessions.provider_id/model）：没单独选过的会话跟随
// 全局默认（settings.active_model，也就是新任务的初始模型）。sid 为空 = 看全局默认。
async function loadConfig(sid = null) {
  try {
    const q = sid ? `?session_id=${encodeURIComponent(sid)}` : "";
    const cfg = await api("/api/config" + q);
    // 竞态闸门：切会话是异步的，慢响应可能在切走之后才回来——回显的
    // session_id 与请求的不符就丢弃，免得工具栏标签被上一个会话的模型覆盖。
    if ((cfg.session_id || "") !== (sid || "")) return;
    activeModel = { provider_id: cfg.provider_id, model: cfg.model };
    contextWindow = cfg.context_window || contextWindow;
    activeModelVision = !!cfg.vision;   // 激活模型能否看图（决定附件上传时的提示）
    lastCfg = cfg;                      // 设置面板展示用
    const label = `${cfg.provider_name || "模型"} / ${cfg.model || "—"}`;
    $("model-label").textContent = label;
    $("model-chip").title = sid ? `本任务使用的模型：${label}`
                                : `默认模型（新任务的初始模型）：${label}`;
    updateCtxChip();
  } catch (e) {
    $("model-label").textContent = "模型未配置";
  }
}

// 气泡里列模型。带当前任务 id 请求：勾选态与"切到哪个"都按该任务的模型算；
// 新任务（还没有会话）则以全局默认为基准——在气泡里选中它 = 设定新任务的初始模型。
async function loadModelPop() {
  const sid = currentSession || "";
  const data = await api("/api/models" + (sid ? `?session_id=${encodeURIComponent(sid)}` : ""));
  $("model-pop-head").textContent = sid ? "切换此任务使用的模型"
                                        : "设置默认模型（新任务的初始模型）";
  // 提示切换后果：任务内 = 只影响本任务、历史不丢；新建视图 = 已有任务不受影响
  $("model-pop-hint").textContent = sid
    ? "切换仅本任务生效：对话历史保留，下一轮起使用新模型"
    : "仅影响之后新建的任务；已有任务继续使用各自绑定的模型";
  const list = $("model-pop-list");
  list.innerHTML = "";
  let lastProv = null;
  for (const m of data.models) {
    if (m.provider_id !== lastProv) {  // 按供应商分组显示
      lastProv = m.provider_id;
      const head = document.createElement("div");
      head.className = "mp-head";
      head.textContent = m.provider_name;
      list.appendChild(head);
    }
    const isActive = m.provider_id === activeModel.provider_id && m.model === activeModel.model;
    const row = document.createElement("div");
    row.className = "mp-row" + (isActive ? " active" : "");
    const name = document.createElement("span");
    name.textContent = m.model;
    const win = document.createElement("span");
    win.className = "mp-win";
    win.textContent = fmtWan(m.context_window);
    const check = document.createElement("span");
    check.className = "mp-check";
    check.innerHTML = isActive ? ico("check") : "";
    row.append(name, win, check);
    row.addEventListener("click", async () => {
      try {
        const payload = { provider_id: m.provider_id, model: m.model };
        if (sid) payload.session_id = sid;   // 带 id = 只改这个任务；不带 = 改全局默认
        const cfg = await api("/api/active-model", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        activeModel = { provider_id: cfg.provider_id, model: cfg.model };
        contextWindow = cfg.context_window || contextWindow;
        activeModelVision = !!cfg.vision;   // 视觉标记随模型变（影响发图提示）
        lastCfg = cfg;
        $("model-label").textContent = `${cfg.provider_name} / ${cfg.model}`;
        $("model-pop").classList.add("hidden");
        updateCtxChip();
        toast(sid ? `此任务已切换到 ${cfg.provider_name} / ${cfg.model}`
                  : `新任务默认模型：${cfg.provider_name} / ${cfg.model}`);
      } catch (e) {
        toast("切换失败：" + e.message, "error");
      }
    });
    list.appendChild(row);
  }
  if (!data.models.length) {
    const empty = document.createElement("div");
    empty.className = "mp-empty";
    empty.textContent = "还没有可用模型，点下方「管理模型」添加";
    list.appendChild(empty);
  }
}

// 浮窗横向定位：以触发按钮左缘为基准，先量出浮窗实际宽度再夹进视口（两侧各留边距）。
// 此前只写 left = rect.left，窗口窄时浮窗整个伸出右边界被裁掉（真实复现：模型浮窗）。
function placePopLeft(pop, anchorRect, edge = 8) {
  // 先临时显示以便量宽（display:none 时 offsetWidth 为 0），定位完成前不可见
  const wasHidden = pop.classList.contains("hidden");
  pop.style.visibility = "hidden";
  pop.classList.remove("hidden");
  const w = pop.offsetWidth || 240;
  pop.style.left = Math.max(edge, Math.min(anchorRect.left, innerWidth - w - edge)) + "px";
  pop.style.visibility = "";
  if (wasHidden) pop.classList.add("hidden");
}

function toggleModelPop() {
  const pop = $("model-pop");
  if (!pop.classList.contains("hidden")) { pop.classList.add("hidden"); return; }
  loadModelPop().then(() => {
    const rect = $("model-chip").getBoundingClientRect();
    placePopLeft(pop, rect);
    pop.style.bottom = (innerHeight - rect.top + 8) + "px";
    pop.classList.remove("hidden");
  }).catch((e) => toast(e.message));
}

// ---------- 管理模型（供应商 CRUD + 模型列表 + 测试链接） ----------
async function openProvModal(defaultView) {
  if (window.ModelCenter && typeof window.ModelCenter.open === "function") {
    return window.ModelCenter.open(defaultView);
  }
  $("model-pop").classList.add("hidden");
  $("prov-modal").classList.remove("hidden");
  providers = await api("/api/providers").catch(() => []);
  if (usageMode) { showUsageView(); return; }  // 上次开着用量页：保持住
  const valid = providers.some(p => p.id === editingProvId);
  openProvEditor(valid ? editingProvId : (providers[0]?.id ?? null));
}

function renderProvList() {
  const ul = $("prov-list");
  ul.innerHTML = "";
  for (const p of providers) {
    const li = document.createElement("li");
    li.className = "prov-item" + (p.id === editingProvId ? " active" : "");
    const dot = document.createElement("span");
    dot.className = "prov-dot " + (p.enabled ? "on" : "off");
    const name = document.createElement("span");
    name.textContent = p.name;
    li.append(dot, name);
    li.addEventListener("click", () => openProvEditor(p.id));
    ul.appendChild(li);
  }
}

function openProvEditor(pid) {
  editingProvId = pid;
  usageMode = false;  // 从用量页点回某个供应商：恢复编辑器视图
  $("usage-view").classList.add("hidden");
  $("prov-editor").classList.remove("hidden");
  renderProvList();
  const p = providers.find(x => x.id === pid);
  $("p-name").value = p?.name || "";
  $("p-url").value = p?.base_url || "";
  $("p-format").value = p?.api_format || "openai";
  $("p-rr").checked = !!(p && p.reasoning_replay);
  $("p-win").value = p?.context_window || 128000;
  $("p-key").value = "";
  $("p-key").placeholder = p?.api_key_masked ? `已保存（${p.api_key_masked}），留空不变` : "输入 API Key";
  $("p-enabled").checked = p ? p.enabled : true;
  $("p-test-result").textContent = "";
  $("p-delete").style.display = pid === "default" ? "none" : "";
  editorModels = p ? p.models.map(m => ({ ...m })) : [{ name: "", context_window: 262144, enabled: true }];
  renderModelRows();
}

function renderModelRows() {
  const box = $("p-models");
  box.innerHTML = "";
  editorModels.forEach((m, i) => {
    const row = document.createElement("div");
    row.className = "pm-row";
    const name = document.createElement("input");
    name.className = "mono pm-name";
    name.placeholder = "模型名";
    name.value = m.name;
    name.addEventListener("input", () => (editorModels[i].name = name.value));
    const win = document.createElement("input");
    win.className = "mono pm-win-input";
    win.placeholder = "窗口";
    win.title = "上下文窗口（token），用于容量显示";
    win.value = m.context_window;
    win.addEventListener("input", () => (editorModels[i].context_window = parseInt(win.value) || 262144));
    // 两个勾都带短文字标签：纯图标靠 hover title 看不出语义（用户反馈）
    const en = document.createElement("label");
    en.className = "pm-check";
    en.title = "启用（出现在聊天工具栏）";
    en.innerHTML = `<input type="checkbox" ${m.enabled ? "checked" : ""}><span>可用</span>`;
    en.querySelector("input").addEventListener("change", (ev) => (editorModels[i].enabled = ev.target.checked));
    const vision = document.createElement("label");
    vision.className = "pm-check";
    vision.title = "视觉：该模型支持看图（非视觉模型发图时，由它代为识别）";
    vision.innerHTML = `<input type="checkbox" ${m.vision ? "checked" : ""}><span class="pm-vision">${ico("eye")}</span>`;
    vision.querySelector("input").addEventListener("change", (ev) => (editorModels[i].vision = ev.target.checked));
    const test = document.createElement("button");
    test.className = "pm-test";
    test.innerHTML = ico("zap");
    test.title = "测试该模型是否连通";
    test.addEventListener("click", async () => {
      if (!editorModels[i].name.trim()) return toast("先填写模型名再测试", "error");
      test.textContent = "…";
      test.className = "pm-test";
      try {
    const r = await api("/api/providers/test", {
      method: "POST",
      body: JSON.stringify({
        provider_id: editingProvId,
        base_url: $("p-url").value.trim(),
        api_format: $("p-format").value,
        api_key: $("p-key").value.trim(),  // 留空 = 用已保存的 Key
        model: editorModels[i].name.trim(),
      }),
    });
        test.innerHTML = r.ok ? ico("check") : ico("x");
        test.classList.add(r.ok ? "ok" : "err");
        test.title = r.ok ? `连通（${r.latency_ms}ms）` : summarize(r.error, 120);
      } catch (e) {
        test.innerHTML = ico("x");
        test.classList.add("err");
        test.title = e.message;
      }
    });
    const del = document.createElement("button");
    del.className = "t-del big";
    del.innerHTML = ico("trash-2");
    del.title = "删除模型";
    del.addEventListener("click", async () => {
      if (editingProvId && m.name) {
        try {
          await api("/api/providers/models/delete", {
            method: "POST",
            body: JSON.stringify({ provider_id: editingProvId, name: m.name }),
          });
        } catch (e) { /* 模型还没保存过，静默 */ }
      }
      editorModels.splice(i, 1);
      renderModelRows();
    });
    row.append(name, win, test, vision, en, del);
    box.appendChild(row);
  });
  if (!editorModels.length) {
    const empty = document.createElement("div");
    empty.className = "pm-empty";
    empty.textContent = "（还没有模型）";
    box.appendChild(empty);
  }
  // 列表底部的"添加模型"入口（动态重建，所以在这里挂事件）
  const addBtn = document.createElement("button");
  addBtn.id = "p-model-add";
  addBtn.className = "add-row";
  addBtn.textContent = "＋ 添加模型";
  addBtn.addEventListener("click", () => {
    editorModels.push({ name: "", context_window: 262144, enabled: true });
    renderModelRows();
  });
  box.appendChild(addBtn);
}

async function saveProv() {
  const name = $("p-name").value.trim();
  const base = $("p-url").value.trim();
  if (!name) { $("p-name").focus(); return toast("请填写供应商名称", "error"); }
  if (!base) { $("p-url").focus(); return toast("请填写 Base URL", "error"); }
  try {
    const r = await api("/api/providers/save", {
      method: "POST",
      body: JSON.stringify({
        id: editingProvId,
        name, base_url: base,
        api_format: $("p-format").value,
        reasoning_replay: $("p-rr").checked,
        api_key: $("p-key").value.trim(),   // 留空 = 保持已保存的 Key
        context_window: parseInt($("p-win").value) || undefined,  // 不填/非法 = 保持原值
        enabled: $("p-enabled").checked,
        models: editorModels.filter(m => m.name.trim()),
      }),
    });
    toast("已保存");
    editingProvId = r.id;
    providers = await api("/api/providers");
    renderProvList();
    openProvEditor(editingProvId);
    loadConfig();  // 若改的是激活模型，刷新工具栏显示
  } catch (e) {
    toast("保存失败：" + e.message, "error");
  }
}

async function deleteProv() {
  if (!editingProvId) return;
  if (editingProvId === "default") return toast("默认供应商不可删除");
  try {
    await api("/api/providers/delete", { method: "POST", body: JSON.stringify({ id: editingProvId }) });
  } catch (e) {
    return toast(e.message);
  }
  toast("已删除供应商");
  providers = await api("/api/providers");
  editingProvId = providers[0]?.id ?? null;
  openProvEditor(editingProvId);
}

async function testProv() {
  const result = $("p-test-result");
  result.textContent = "测试中…";
  result.className = "status";
  try {
    const r = await api("/api/providers/test", {
      method: "POST",
      body: JSON.stringify({
        provider_id: editingProvId,
        base_url: $("p-url").value.trim(),
        api_format: $("p-format").value,
        api_key: $("p-key").value.trim(),  // 留空 = 用已保存的 Key
        model: (editorModels.find(m => m.name.trim()) || {}).name || "",
      }),
    });
    if (r.ok) {
      result.textContent = `连接成功（${r.latency_ms}ms）`;
      result.classList.add("ok");
    } else {
      result.textContent = summarize(r.error, 90);
      result.classList.add("err");
    }
  } catch (e) {
    result.textContent = e.message;
  }
}

// ---------- 模型用量页（管理模型弹窗内，与供应商编辑器互斥） ----------
// 状态：usageMode = 弹窗当前显示的是编辑器还是用量页（切回供应商时恢复编辑器）
let usageMode = false;

function showProvEditor() {
  usageMode = false;
  $("usage-view").classList.add("hidden");
  $("prov-editor").classList.remove("hidden");
}

function showUsageView() {
  usageMode = true;
  editingProvId = null;  // 用量页不属于任何供应商 → 清掉选中态，左侧取消高亮
  $("prov-editor").classList.add("hidden");
  $("usage-view").classList.remove("hidden");
  renderProvList();
  loadUsage().catch((e) => toast("加载用量失败：" + e.message, "error"));
}

function fmtTokens(n) {
  if (n == null) return "—";
  if (n >= 1e8) return (n / 1e8).toFixed(2) + " 亿";
  if (n >= 1e4) return (n / 1e4).toFixed(1) + " 万";
  return String(n);
}

// 展开状态：key = "provider_id|model"，值为 true 时该模型行下画会话明细
const usageExpanded = new Set();
// 项目组折叠状态：key = "provider_id|model|项目名"，折叠时只留小计行；整表重建时清空
const usageProjCollapsed = new Set();

async function toggleUsageRows(providerId, model, tr) {
  const key = providerId + "|" + model;
  if (usageExpanded.has(key)) {
    usageExpanded.delete(key);
    tr.parentElement.querySelectorAll(`tr[data-detail="${CSS.escape(key)}"]`)
      .forEach((el) => el.remove());
    return;
  }
  usageExpanded.add(key);
  const days = $("usage-range").value;
  const q = `?days=${days}&provider_id=${encodeURIComponent(providerId)}&model=${encodeURIComponent(model)}`;
  let rows = [];
  try {
    rows = await api("/api/usage/sessions" + q);
  } catch (e) {
    usageExpanded.delete(key);
    return toast("加载会话明细失败：" + e.message, "error");
  }
  // 明细行插在本模型行之后，按项目分组：项目小计行（▾）+ 组内会话行（└）。
  // 组顺序沿用明细行的用量倒序（Map 保持首次出现序）；切时间范围重载时整表重建，状态自然重置
  const frag = document.createDocumentFragment();
  if (rows.length) {
    const groups = new Map();  // 项目名 → 组内会话明细（未绑定项目/已删除会话归"其他"）
    for (const r of rows) {
      const p = r.project || "其他";
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(r);
    }
    for (const [proj, items] of groups) {
      const sum = items.reduce((a, r) => ({
        turns: a.turns + r.turns,
        prompt: a.prompt + r.prompt_tokens,
        completion: a.completion + r.completion_tokens,
      }), { turns: 0, prompt: 0, completion: 0 });
      const gkey = key + "|" + proj;
      const collapsed = usageProjCollapsed.has(gkey);  // 模型收起再展开后保留之前的折叠状态
      const gtr = document.createElement("tr");
      gtr.className = "usage-detail usage-proj-row";
      gtr.dataset.detail = key;
      gtr.dataset.projKey = gkey;
      gtr.innerHTML =
        `<td class="mono"><span class="usage-arrow">${collapsed ? "▸" : "▾"}</span> ${esc(proj)}</td>` +
        `<td>${sum.turns}</td><td>${fmtTokens(sum.prompt)}</td><td>${fmtTokens(sum.completion)}</td><td></td>`;
      frag.appendChild(gtr);
      const itemRow = (r) => {
        const dtr = document.createElement("tr");
        dtr.className = "usage-detail";
        dtr.dataset.detail = key;
        dtr.dataset.projItem = gkey;
        dtr.innerHTML =
          `<td class="mono">└ ${esc(r.session_title)}</td><td>${r.turns}</td>` +
          `<td>${fmtTokens(r.prompt_tokens)}</td><td>${fmtTokens(r.completion_tokens)}</td><td></td>`;
        return dtr;
      };
      if (!collapsed) for (const r of items) frag.appendChild(itemRow(r));
      gtr.addEventListener("click", () => {
        const arrow = gtr.querySelector(".usage-arrow");
        if (usageProjCollapsed.has(gkey)) {  // 折叠中 → 展开：小计行后重新插入会话行
          usageProjCollapsed.delete(gkey);
          arrow.textContent = "▾";
          const pf = document.createDocumentFragment();
          for (const r of items) pf.appendChild(itemRow(r));
          gtr.after(pf);
        } else {                             // 展开中 → 折叠：只留小计行
          usageProjCollapsed.add(gkey);
          arrow.textContent = "▸";
          gtr.parentElement.querySelectorAll(`tr[data-proj-item="${CSS.escape(gkey)}"]`)
            .forEach((el) => el.remove());
        }
      });
    }
  } else {
    const dtr = document.createElement("tr");
    dtr.className = "usage-detail";
    dtr.dataset.detail = key;
    dtr.innerHTML = `<td class="mono">└ （无明细）</td><td colspan="4"></td>`;
    frag.appendChild(dtr);
  }
  tr.after(frag);
}

async function loadUsage() {
  const days = $("usage-range").value;
  const q = days === "0" ? "?days=0" : `?days=${days}`;
  const rows = await api("/api/usage/summary" + q);
  const total = rows.reduce((a, r) => ({
    turns: a.turns + r.turns,
    prompt: a.prompt + r.prompt_tokens,
    completion: a.completion + r.completion_tokens,
  }), { turns: 0, prompt: 0, completion: 0 });
  $("usage-total").innerHTML =
    `<span>回合 <b>${total.turns}</b></span>` +
    `<span>输入 <b>${fmtTokens(total.prompt)}</b></span>` +
    `<span>输出 <b>${fmtTokens(total.completion)}</b></span>`;
  const body = $("usage-body");
  body.innerHTML = "";
  usageExpanded.clear();  // 整表重建（含切时间范围），展开状态一并重置
  usageProjCollapsed.clear();
  if (!rows.length) {
    body.innerHTML = `<div class="usage-empty">该范围内还没有用量记录${days !== "0" ? "，试试切到「全部」" : ""}</div>`;
    return;
  }
  // 按供应商分组：同一家厂商的模型画进一张表
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.provider_name)) groups.set(r.provider_name, []);
    groups.get(r.provider_name).push(r);
  }
  for (const [pname, models] of groups) {
    const card = document.createElement("div");
    card.className = "usage-card";
    const sum = models.reduce((a, r) => a + r.prompt_tokens + r.completion_tokens, 0);
    // 供应商名与模型名都来自用户可编辑的配置（供应商名可自填），必须转义后再
    // 拼进 innerHTML——否则一个叫 `<img src=x onerror=...>` 的供应商就能注入。
    // 同文件的其它用量表（项目行/会话行）早就用了 esc()，这里当初漏了。
    card.innerHTML =
      `<div class="usage-card-head"><b>${esc(pname)}</b>` +
      `<span>共 ${fmtTokens(sum)} tokens</span></div>` +
      `<table class="usage-table"><thead><tr>` +
      `<th>模型</th><th>回合</th><th>输入 ↑</th><th>输出 ↓</th><th>缓存命中</th>` +
      `</tr></thead><tbody>` +
      models.map(r => {
        const rate = r.prompt_tokens ? Math.round(r.cached_tokens / r.prompt_tokens * 100) : 0;
        // 模型行可点：展开该模型在各个会话上的用量明细（usageExpanded 记状态）
        // data-* 属性同样转义：它们会被读回（tr.dataset.key 等）并出现在选择器里
        return `<tr class="usage-model-row" data-provider="${esc(r.provider_id)}" ` +
               `data-model="${esc(r.model)}" ` +
               `data-key="${esc(r.provider_id + "|" + r.model)}">` +
               `<td class="mono"><span class="usage-arrow">▸</span> ${esc(r.model)}</td><td>${r.turns}</td>` +
               `<td>${fmtTokens(r.prompt_tokens)}</td><td>${fmtTokens(r.completion_tokens)}</td>` +
               `<td>${r.cached_tokens ? `${fmtTokens(r.cached_tokens)}（${rate}%）` : "—"}</td></tr>`;
      }).join("") +
      `</tbody></table>`;
    body.appendChild(card);
  }
  // 事件委托：点模型行切换会话明细展开（详情行由 toggleUsageRows 动态插入）
  body.querySelectorAll(".usage-model-row").forEach((tr) => {
    tr.addEventListener("click", () => {
      tr.querySelector(".usage-arrow").textContent =
        usageExpanded.has(tr.dataset.key) ? "▸" : "▾";
      toggleUsageRows(tr.dataset.provider, tr.dataset.model, tr);
    });
  });
}

// ---------- 工作区（按任务隔离：带 session_id 查/改该任务的；不带 = 用户默认） ----------
let confirmedWorkspace;
let wsCustom = false;  // 新任务视图 = 是否已预绑项目；会话视图 = 该会话是否绑定项目

function setWorkspacePending(pending) {
  workspacePending = pending;
  $("send").disabled = !streaming && (pending || chatLoading || currentSessionArchived);
}

function workspaceGuard() {
  const generation = ++workspaceGeneration, view = sessionViewVersion, sid = currentSession;
  return () => generation === workspaceGeneration && view === sessionViewVersion && sid === currentSession;
}

async function loadWorkspace() {
  const isCurrent = workspaceGuard();
  if (!currentSession) {
    setWorkspacePending(false);
    wsCustom = !!pendingProjectPath;
    setWsLabel(pendingProjectPath || "");
    defaultWorkspace = "";
    renderWsChip();
    // 从顶部「+ 新任务」新建不默认绑定项目，只有从项目组内「+」新建或手动选择才绑定
    return;
  }
  setWorkspacePending(true);
  wsCustom = false;
  setWsLabel("");
  $("ws-short").textContent = "确认项目中…";
  window.SkillUI?.changeContext();
  try {
    const w = await api("/api/workspace" + `?session_id=${encodeURIComponent(currentSession)}`);
    if (!isCurrent()) return;
    confirmedWorkspace = w.execution_path ?? w.path;
    wsCustom = !!w.custom;
    setWsLabel(w.path);
    renderWsChip();
    setWorkspacePending(false);
    window.SkillUI?.changeContext();
    refreshGitChip();
    loadPermMode();
  } catch (e) {
    if (!isCurrent()) return;
    $("ws-short").textContent = "重新选择项目";
    toast("无法确认工作目录：" + e.message);
  }
}

function setWsLabel(path) {
  const seg = (path || "").replace(/\/+$/, "").split("/").pop() || path;
  $("ws-short").textContent = seg || "工作区";
  $("ws-pick").title = path || "";
}

// 新任务视图将采用的默认项目（用户没预选目录时）；空 = 没有默认，仍提示选择
let defaultWorkspace = "";
async function loadDefaultWorkspace(isCurrent) {
  try {
    const w = await api("/api/workspace");
    if (!isCurrent() || currentSession || pendingProjectPath || !w.path) return;
    defaultWorkspace = w.path;
    wsCustom = true;
    setWsLabel(w.path);
    renderWsChip();
    refreshGitChip();
  } catch { /* 拿不到默认项目：维持「选择项目」提示 */ }
}

// 侧栏等外围模块用：新任务视图将采用的目录（预选 > 默认），已有会话时返回空串（它们改用 session_id）
window.currentWorkspaceHint = () => (currentSession ? "" : (pendingProjectPath || defaultWorkspace || ""));

function renderWsChip() {
  // 未选过项目：像"选择项目"的下拉（示意待选）；选过：显示目录名
  $("ws-short").textContent = wsCustom ? (($("ws-pick").title || "").replace(/\/+$/, "").split("/").pop() || "工作区")
                                        : "选择项目";
  $("ws-pick").classList.toggle("ws-unset", !wsCustom);
  // 默认项目只加一个样式类（CSS 画一枚小「默认」标）；title 必须始终是路径本身——
  // 别处有逻辑把 ws-pick.title 当目录读，写成说明文字会让它们拿到一句话当路径。
  $("ws-pick").classList.toggle("ws-default", Boolean(wsCustom && defaultWorkspace && !currentSession && !pendingProjectPath));
  window.SkillUI?.changeContext();
}

let directoryRequest = 0;
let mCwd = "", mParent = null, mHome = "";

async function navTo(path) {
  const request = ++directoryRequest;
  const qs = path ? `?path=${encodeURIComponent(path)}` : "";
  mCwd = "";
  const info = await api("/api/fs/dirs" + qs);
  if (request !== directoryRequest) return;
  mCwd = info.path;
  mParent = info.parent;
  mHome = info.home;
  renderCrumbs(info.path);
  renderPickerTarget();
  const ul = $("m-list");
  ul.innerHTML = "";
  for (const name of info.dirs) {
    const li = document.createElement("li");
    li.title = `进入 ${name}`;
    const icon = document.createElement("span");
    icon.className = "m-dir-icon";
    icon.innerHTML = ico("folder");
    const label = document.createElement("span");
    label.className = "m-dir-name";
    label.textContent = name;
    const go = document.createElement("span");
    go.className = "m-dir-go";
    go.textContent = "›";
    li.append(icon, label, go);
    li.addEventListener("click", () => navTo((mCwd.endsWith("/") ? mCwd : mCwd + "/") + name));
    ul.appendChild(li);
  }
  if (!info.dirs.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "这里没有子目录了，可直接选当前文件夹";
    ul.appendChild(li);
  }
  $("m-up").disabled = !info.parent;
}

// 位置栏面包屑：每一级都能点回去（比反复按「上级」快，也一眼看出自己在哪）。
// 路径可能是 POSIX（/a/b）或 Windows（C:\\a\\b），统一按分隔符拆。
function renderCrumbs(path) {
  const box = $("m-crumbs");
  if (!box) return;
  box.innerHTML = "";
  const raw = String(path || "");
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) {
    const cur = document.createElement("span");
    cur.className = "m-crumb current"; cur.textContent = "/";
    box.appendChild(cur); return;
  }
  const rootLabel = /^[A-Za-z]:$/.test(parts[0]) ? parts[0] + "\\" : "/";
  const mk = (label) => { const b = document.createElement("button"); b.type = "button"; b.className = "m-crumb"; b.textContent = label; return b; };
  const root = mk(rootLabel); root.dataset.path = rootLabel; box.appendChild(root);
  let acc = rootLabel.endsWith("\\") || rootLabel.endsWith("/") ? rootLabel : rootLabel + "/";
  parts.forEach((seg, i) => {
    const last = i === parts.length - 1;
    const sep = document.createElement("span"); sep.className = "m-crumb-sep"; sep.textContent = "›"; box.appendChild(sep);
    if (/^[A-Za-z]:$/.test(seg)) { acc = seg + "\\"; }
    else { acc += seg + (last ? "" : "/"); }
    if (last) {
      const cur = document.createElement("span");
      cur.className = "m-crumb current"; cur.textContent = seg; cur.title = raw; cur.setAttribute("aria-current", "location");
      box.appendChild(cur);
    } else {
      const b = mk(seg); b.title = `回到 ${acc}`; b.dataset.path = acc; box.appendChild(b);
    }
  });
  box.scrollLeft = box.scrollWidth;   // 长路径时把最深一级滚进视野
}

// 底部：把"确认的是哪个文件夹"写清楚，按钮文案带上文件夹名，避免「此」指代不明。
function renderPickerTarget() {
  const base = (mCwd || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || mCwd || "当前目录";
  const choose = $("m-choose"), target = $("m-target");
  if (pickerMode === "folder") {
    if (choose) { choose.textContent = `附带 ${base}`; choose.title = `附带文件夹 ${mCwd}`; }
    if (target) { target.hidden = false; target.textContent = `将附带：${mCwd}`; target.title = mCwd; }
  } else {
    if (choose) { choose.textContent = "选择此目录"; choose.title = `把工作区绑定到 ${mCwd}`; }
    if (target) target.hidden = true;
  }
}

async function openPicker() {
  pickerMode = "workspace";  // 复位：弹窗默认是绑定项目语义（folder 模式由 openFolderPicker 设置）
  $("m-title").textContent = "选择工作区文件夹";
  $("m-sub").textContent = "Agent 将在此文件夹内读写文件、执行命令";
  $("m-choose").textContent = "选择此目录";
  $("m-warn").textContent = "Agent 将获得该文件夹内完整的读写与命令执行权限，请勿选择系统目录。";
  $("m-skip").hidden = !!currentSession;
  $("modal").classList.remove("hidden");
  try {
    const cur = $("ws-pick").title;
    const parent = cur ? cur.replace(/\/[^/]+\/?$/, "") : "";
    await navTo(parent || undefined);
  } catch (e) {
    await navTo(undefined);
  }
}

// 关闭选择弹窗：✕ / 取消 / Esc / 点遮罩空白处都走这里
function closePicker() {
  window.DatabaseWorkbench?.projectPickerClosed();
  directoryRequest++;
  pickerMode = "workspace";
  $("modal").classList.add("hidden");
}

async function chooseWorkspace() {
  const path = mCwd;
  if (!path || $("m-choose").disabled) return;
  // 文件夹附带模式：选中的目录变成路径引用附件，不绑定工作区
  if (pickerMode === "folder") {
    closePicker();
    addFolderRef(path, path.replace(/\/+$/, "").split("/").pop() || path);
    return;
  }
  // 新任务还没有会话：选择=预绑到这个任务的首次发送（建会话时原子绑定）
  if (!currentSession) {
    if (pendingProjectPath !== path) window.SkillUI?.startProject(path);
    pendingProjectPath = path;
    wsCustom = true;
    setWsLabel(path);
    renderWsChip();
    refreshGitChip();  // 预选项目后徽章立即显示该项目的分支（不必等首条消息）
    $("modal").classList.add("hidden");
    window.DatabaseWorkbench?.projectChanged();
    toast(`已选择项目 ${path.split("/").pop()}`);
    return;
  }
  const isCurrent = workspaceGuard();
  setWorkspacePending(true);
  $("m-choose").disabled = true;
  try {
    const w = await api("/api/workspace", {
      method: "POST", body: JSON.stringify({ path, session_id: currentSession }),
    });
    if (!isCurrent()) return;
    setWorkspacePending(false);
    wsCustom = true;
    confirmedWorkspace = w.path;
    window.DatabaseWorkbench?.projectChanged();
    setWsLabel(w.path);
    renderWsChip();
    renderQueueBar();
    dispatchNextQueued();
    $("modal").classList.add("hidden");
    refreshGitChip();
    loadPermMode();
    bubble("note", `（本任务已绑定项目 ${w.path}，之后我的文件操作和命令都在这个目录里进行；其他任务不受影响）`);
  } catch (e) {
    if (!isCurrent()) return;
    toast("切换失败：" + e.message, "error");
    await loadWorkspace();
  } finally {
    $("m-choose").disabled = false;
  }
}

// ---------- 权限模式（按工作区记忆；闸门每次判定现读，切换立即生效） ----------
const PERM_LABELS = { readonly: "只读", restricted: "受限", confirm: "确认", yolo: "完全访问" };
let permMode = "confirm";

async function loadPermMode() {
  if (!currentSession) return;  // 新任务没有会话级模式，保持全局选择
  const generation = workspaceGeneration, view = sessionViewVersion;
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(currentSession)}/perm_mode`);
    if (generation !== workspaceGeneration || view !== sessionViewVersion) return;
    permMode = r.mode || "confirm";
    renderPermChip();
  } catch (e) { /* 拉取失败保留当前显示 */ }
}

function renderPermChip() {
  $("perm-label").textContent = PERM_LABELS[permMode] || permMode;
  $("perm-chip").classList.toggle("perm-chip-warn", permMode === "yolo");
}

function togglePermPop() {
  const pop = $("perm-pop");
  if (!pop.classList.contains("hidden")) { pop.classList.add("hidden"); return; }
  for (const row of pop.querySelectorAll(".perm-row")) {
    row.classList.toggle("active", row.dataset.mode === permMode);
    row.onclick = async () => {
      const mode = row.dataset.mode;
      pop.classList.add("hidden");
      if (!currentSession) {  // 新任务：先记住选择，发送建会话后跟随工作区写入
        permMode = mode; renderPermChip(); return;
      }
      try {
        const r = await api(`/api/sessions/${encodeURIComponent(currentSession)}/perm_mode`,
          { method: "POST", body: JSON.stringify({ mode }) });
        permMode = r.mode; renderPermChip();
        toast(`权限模式：${PERM_LABELS[permMode]}`);
      } catch (e) { toast("切换失败：" + e.message, "error"); }
    };
  }
  const rect = $("perm-chip").getBoundingClientRect();
  placePopLeft(pop, rect);
  pop.style.bottom = (innerHeight - rect.top + 8) + "px";
  pop.classList.remove("hidden");
}

// ---------- 上下文容量 ----------
// 环形徽章：弧线 = 占用比例，环心 = token 缩写（>80% 切警示百分比）。
// 查看：hover 预览（200ms 延时防误触，移出即收）与点击钉住共用 ctx-pop；
// pinned 状态点击才置/清，outside-click 关闭逻辑不变（3520 行处的配对）。
const CTX_RING_CIRC = 2 * Math.PI * 15.5;   // 与 index.html 的 r=15.5 一致 ≈ 97.4

function ctxUsagePct() {
  const tokens = usageNow ? (usageNow.context_tokens ?? usageNow.prompt_tokens) : 0;
  return Math.min(100, (tokens / (contextWindow || 1)) * 100);
}

function updateCtxChip() {
  // 顶部 ctx-chip 已移除（上下文只在状态条第三段展示）：保留函数以便旧引用
  // 安全空转，避免逐个拔除调用点引入回归。
  const chip = $("ctx-chip");
  if (!chip) return;
  if (!usageNow) { label.textContent = "—"; arc.style.strokeDasharray = "0 100"; chip.classList.remove("warn"); return; }
  // context_tokens = 最近一次真实请求的 prompt_tokens（模型当前上下文大小）；
  // prompt_tokens 是回合内多轮请求的累加值（历史被重复计数），只作兼容回退。
  const tokens = usageNow.context_tokens ?? usageNow.prompt_tokens;
  const pct = ctxUsagePct();
  arc.style.strokeDasharray = `${(pct / 100) * CTX_RING_CIRC} ${CTX_RING_CIRC}`;
  chip.classList.toggle("warn", pct > 80);
  // 小数值 token 缩写意义不大时也不切百分比——只在 >80% 才切警示百分比
  label.textContent = pct > 80 ? Math.round(pct) + "%" : fmtWan(tokens);
}

async function refreshCtx() {
  if (!currentSession) { usageNow = null; updateCtxChip(); return; }
  const sid = currentSession;   // 快照：await 期间若用户又切了会话，回来时丢弃本次结果
  try {
    const c = await api(`/api/context?session_id=${encodeURIComponent(sid)}`);
    if (currentSession !== sid) return;  // 已切走：不覆盖新会话的数据
    contextWindow = c.window || contextWindow;
    usageNow = { prompt_tokens: c.tokens, context_tokens: c.tokens,
                 context: c.breakdown, cache_hit_rate: c.cache_hit_rate };
    updateCtxChip();
    // 段3（上下文占用）的数据源：/api/context 一定可用，是它最可靠来源
    // （历史 _stats 可能因旧数据/压缩缺失）。注意【不能】塞进 prompt_tokens——
    // 那是 Token 卡"本回合消耗"的字段，把上下文容量灌进去会让 Token 卡
    // 误报"本回合消耗 = 上下文大小"（真实踩过的坑：11万 tok 却输出 0，自相矛盾）。
    // 用独立字段 ctx_tokens 专供段3，与累计消耗彻底分家。
    statUsage = { ...(statUsage || {}), ctx_tokens: c.tokens,
                  context: c.breakdown, cache_hit_rate: (statUsage && statUsage.cache_hit_rate) || c.cache_hit_rate };
    updateStatBar();
  } catch (e) { /* 忽略 */ }
}

let ctxPinned = false;   // 点击钉住：钉住时 hover 移出不收起，再点一次（或点外部）才关
let ctxHoverTimer = null;

function showCtxPop(anchor) {
  // anchor：定位锚点元素（默认顶部 ctx-chip；状态条第三段调用时传该段，
  // 否则浮卡会飘到页顶之外，表现为"点了没反应"）
  const pop = $("ctx-pop");
  renderCtxPop();
  const el = anchor || $("ctx-chip") || $("stat-seg-ctx");
  const rect = el.getBoundingClientRect();
  placePopLeft(pop, rect);
  pop.style.bottom = (innerHeight - rect.top + 8) + "px";
  pop.classList.remove("hidden");
  // 与另两张卡互斥
  $("stat-pop")?.classList.add("hidden");
  $("tok-pop")?.classList.add("hidden");
}

function hideCtxPop() {
  if (ctxPinned) return;               // 钉住中：hover 移出不收
  $("ctx-pop").classList.add("hidden");
}

// 悬浮预览：200ms 延时防划过误触；移出立即收（未钉住时）
function bindCtxHover() {
  const chip = $("ctx-chip");
  if (!chip || chip.dataset.hoverBound) return;
  chip.dataset.hoverBound = "1";
  chip.addEventListener("mouseenter", () => {
    clearTimeout(ctxHoverTimer);
    ctxHoverTimer = setTimeout(() => { if (!ctxPinned) showCtxPop(); }, 200);
  });
  chip.addEventListener("mouseleave", () => {
    clearTimeout(ctxHoverTimer);
    hideCtxPop();
  });
}

function toggleCtxPop() {
  const pop = $("ctx-pop");
  if (!pop.classList.contains("hidden") && ctxPinned) {
    // 钉住中再点 → 取消钉住并关闭
    ctxPinned = false;
    $("ctx-chip").classList.remove("pinned");
    pop.classList.add("hidden");
    return;
  }
  ctxPinned = true;
  $("ctx-chip").classList.add("pinned");
  showCtxPop();
}

// 分段条配色：与 ctx-breakdown 行前的色点一一对应（常量表，不涉不可信内容）
const CTX_SEG_COLORS = {
  system: "#8b949e", tools: "#d29922", user: "#3fb950",
  assistant: "#58a6ff", tool_results: "#bc8cff",
};

function renderCtxPop() {
  const nums = $("ctx-nums"), fill = $("ctx-fill"), bd = $("ctx-breakdown");
  const tokens = usageNow ? (usageNow.context_tokens ?? usageNow.prompt_tokens) : 0;
  const pct = Math.min(100, (tokens / contextWindow) * 100);
  nums.textContent = `${fmtWan(tokens)} / ${fmtWan(contextWindow)}（${pct.toFixed(1)}%）`;
  fill.style.width = pct + "%";
  fill.classList.toggle("warn", pct > 80);

  // 分段条：进度条内部按五类构成切分（ZCode contextUsage 的 breakdown
  // 可视化）——一眼看到 token 花在哪儿，而不是只有一个总数。
  fill.innerHTML = "";  // 只拼固定 key 的 span 常量，无不可信内容
  const b = (usageNow && usageNow.context) || {};
  const bTotal = Math.max(1, Object.values(b).reduce((x, y) => x + (y || 0), 0));
  for (const [key, color] of Object.entries(CTX_SEG_COLORS)) {
    const seg = document.createElement("div");
    seg.className = "ctx-seg";
    seg.style.background = color;
    seg.style.flexGrow = String(b[key] || 0);
    fill.appendChild(seg);
  }

  const labels = { system: "系统提示词", tools: "工具定义", user: "用户消息", assistant: "助手回复", tool_results: "工具结果" };
  // 构成缺失（/api/context 没透出 breakdown，或全是 0）时不渲染百分比行：
  // 五行全 0.0% 会让人以为"1.3 万 token 里系统提示词占 0%"——那是没数据，
  // 不是真的零占用（实测见过：老会话回放时 breakdown 缺失）。
  const hasBd = Object.values(b).some((v) => v > 0);
  bd.innerHTML = "";
  if (!hasBd) {
    const row = document.createElement("div");
    row.className = "ctx-row ctx-bd-missing";
    row.textContent = "构成明细暂不可用（当前数据源未提供分类占用）";
    bd.appendChild(row);
  }
  for (const [key, label] of Object.entries(labels)) {
    const row = document.createElement("div");
    row.className = "ctx-row";
    const dot = document.createElement("i");
    dot.className = "ctx-dot";
    dot.style.background = CTX_SEG_COLORS[key];
    const name = document.createElement("span");
    name.textContent = label;
    const val = document.createElement("b");
    val.textContent = hasBd ? ((b[key] || 0) / bTotal * 100).toFixed(1) + "%" : "—";
    row.append(dot, name, val);
    bd.appendChild(row);
  }
  // 缓存命中率始终显示（此前 >78% 才显示，导致恒 0 命中时反而看不见——
  // 而这恰是"供应商没透传缓存"的关键信号，必须可见）。
  const hit = usageNow && usageNow.cache_hit_rate;
  $("ctx-cache").textContent = hit != null ? hit + "%" : "—";
}

// ---------- 常驻事件流（SSE 断线重连） ----------
// 「每轮一个流」改为「命令(POST 立即返回) + 常驻事件流(GET events)」：
// 回合过程（delta/done/…）全部从 events 通道到达。断线重连三件套：
//   * 浏览器 EventSource 断线自动重连，并自动携带 Last-Event-ID 头（服务端优先采用）；
//   * 每会话最近 seq 存 localStorage，页面刷新后以 ?since= 续接正在进行的回合；
//   * seq 闸门（lastSeq）：服务端补发可能带回本页已应用过的事件（正在进行的
//     回合会从 turn_start 起整段补发），按 seq 跳过——这是"不丢字不重复"的关键。
let es = null;               // 当前任务的 EventSource（每任务一条，切换任务时换）
let lastSeq = null;          // 本页已应用（渲染过）的最大事件 seq；null = 全新观看者
let eventViewVersion = -1, eventSession = null;
let finishingBoot = false, activeTurnMid = null;
let bootBuffer = null;       // 补发段缓冲：caught_up 到达前无法判定回合完整性，先攒着
let myNonce = null;          // 本 tab 发出的当前回合 nonce：turn_start 不重复画自己的气泡

// —— 会话任务清单状态 ——
// 必须声明在这里（而非清单 UI 函数附近的文件后段）：resetStreamState() 在
// showLogin() 里被同步调用，而 showLogin 可能在本文件顶层求值完成前就跑
// （首屏无有效 token）。若声明留在后面，resetStreamState 对 todoAutoOpened
// 的写入落在 let 的 TDZ 内 → ReferenceError，其后的状态复位全部被跳过。
let sessionTodos = [];          // [{content, status}]，空数组 = 当前会话没有清单
let todoAutoOpened = false;     // 本回合是否由 streaming 自动展开过（防重复触发）
let todoDoneAnnounced = false;  // "全部完成"是否已展示过（边沿触发，一回合只弹一次）
let todoDoneTimer = null;       // 完成展示的自动收起定时器

const seqKey = (sid) => `sse_seq_${sid}`;

// 续接锚点（localStorage）的【合帧写】：只在每帧写一次"目前见到过的最大 seq"。
// 原先每条带 id 的事件都同步 setItem 一次，而 answer_delta 是逐 token 到达的
// ——一条长回答就是几千次同步 localStorage 写（同步 API，会阻塞主线程并触发
// 落盘），期间点击/滚动都发涩。真正需要持久化的只是最大 seq，逐条写是纯冗余。
// 与流式增量（stream_buffer.js）用 rAF 合帧同一个套路，保持前端只有一套节流节奏。
let pendingSeq = null;     // 待写锚点；null = 无待写
let seqSession = null;     // 该锚点属于哪个会话（切会话时防止写到新会话名下）

function noteSeq(sid, seq) {
  if (!sid || seq == null) return;
  // 同会话累积最大值；换了会话就立刻把上一个冲刷掉，避免串会话
  if (seqSession !== null && seqSession !== sid) flushSeq();
  seqSession = sid;
  pendingSeq = pendingSeq === null ? seq : Math.max(pendingSeq, seq);
  if (seqFlushScheduled) return;
  seqFlushScheduled = true;
  // rAF 在后台标签页会被暂停——那正是最需要落盘的时候（用户切走/关页面），
  // 所以配一个 setTimeout 兜底，两者谁先到都冲刷。
  requestAnimationFrame(flushSeq);
  setTimeout(flushSeq, 1000);
}

let seqFlushScheduled = false;

function flushSeq() {
  seqFlushScheduled = false;
  if (pendingSeq === null || !seqSession) return;
  try {
    localStorage.setItem(seqKey(seqSession), String(pendingSeq));
  } catch (e) {
    // 隐私模式/配额满：续接锚点写不进去只是"刷新后可能重复补发"，
    // 前端按 mid 归并幂等，不该因此打断事件处理
  }
  pendingSeq = null;
  // 保留 seqSession：同会话后续 noteSeq 继续累积
}

function closeEvents(resetBackoff = true) {
  if (es) { es.close(); es = null; }
  bootBuffer = null;
  // 只取消"待执行的重连"，不无条件清零退避间隔。
  // 【踩过的坑】openEvents 开头就调 closeEvents()，若这里顺手把 reconnectDelay
  // 归位 MIN，那么每次重连都把退避重置——3s→6s→12s 永远停在 3s，退避形同虚设
  // （实测连续重连的延迟始终在 3s 附近抖动，从未增长）。
  cancelReconnectTimer(resetBackoff);
}

function openEvents(sid, keepBackoff = false) {
  // keepBackoff：本次是"失败后重连"，不清退避（否则永远从 MIN 重来）。
  // 用户主动切会话/首次打开则清空，从最短间隔起步。
  if (!sid || sid !== currentSession) return;
  connectionState = "connecting"; refreshConversationHeader();
  const sameView = eventViewVersion === sessionViewVersion && eventSession === sid;
  closeEvents(!keepBackoff);
  eventViewVersion = sessionViewVersion; eventSession = sid;
  if (!sameView) lastSeq = null; // Only a rebuilt view needs a fresh replay cursor.
  bootBuffer = [];         // 补发段先缓冲，caught_up 后一次性定性（见 finishBoot）
  const qs = [`token=${encodeURIComponent(authToken)}`];  // EventSource 带不了 Authorization 头
  const stored = localStorage.getItem(seqKey(sid));
  if (stored != null) qs.push(`since=${stored}`);
  es = new EventSource(`/api/sessions/${encodeURIComponent(sid)}/events?` + qs.join("&"));
  const source = es, viewVersion = sessionViewVersion;
  const isCurrentSource = () => es === source && sid === currentSession && viewVersion === sessionViewVersion;
  es.onmessage = e => { if (isCurrentSource()) onSSEEvent(e); };
  // onerror 默认交给 EventSource 自动重连（携带 Last-Event-ID 头），缺口太大/
  // 服务重启由服务端 resync 事件驱动。两个例外：
  //  1) 已登出：无限重连没意义，直接停。
  //  2) 连接数被服务端限流（503 too_many_streams）：此时浏览器默认的 ~3s 固定
  //     重连会与其它标签页形成"越连越满"的正反馈——服务端刚腾出槽，一批重连
  //     立刻打满，谁都连不上，表现为"刷新几次后彻底连不上"。这里按指数退避
  //     （3s→6s→12s…封顶 30s）错开，并给各标签页加随机抖动，让它们不要同时
  //     回来。成功连上（收到任何事件）后退避计时清零。
  es.onerror = () => {
    if (!isCurrentSource()) return;
    if (!authToken) { closeEvents(); return; }
    // 任何 onerror 都接管重连（不再依赖 readyState===CLOSED 判断）：
    // 实测服务端返回 4xx 时 readyState 未必是 CLOSED，照那个条件判断会导致
    // 永远不重连——静默失联比紧密重连更糟。这里统一走退避重连；而正常的
    // 瞬断也由同一路径覆盖，行为一致。
    connectionState = "reconnecting"; refreshConversationHeader();
    scheduleReconnect(sid);
  };
  // 收到任何一条事件都算连上了：退避计时归零，下次断开从最短间隔重试
  es.addEventListener("open", () => { if (isCurrentSource()) reconnectDelay = RECONNECT_MIN_MS; });
}

let reconnectDelay = 3000;      // 当前退避间隔（ms）
let reconnectTimer = null;
const RECONNECT_MIN_MS = 3000;
const RECONNECT_MAX_MS = 30000;   // 封顶：再久用户就明显感到"卡住了"

function scheduleReconnect(sid) {
  if (reconnectTimer) return;      // 已有待执行的重连：不叠加
  // ±30% 抖动：多标签页同时被限流时错开，避免同刻一起回来再次打满
  const jitter = reconnectDelay * (0.7 + Math.random() * 0.6);
  // 先推进退避（而不是等回调里再推进）：否则任何"提前取消计时器"的路径
  // 都会让间隔卡在 MIN，退避失效。
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (sid === currentSession) openEvents(sid, /* keepBackoff */ true);
  }, jitter);
}

/** 取消待执行的重连。reset=true 时把退避间隔也归位（用户主动切会话用）。 */
function cancelReconnectTimer(reset) {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (reset) reconnectDelay = RECONNECT_MIN_MS;
}

function onSSEEvent(e) {
  let evt;
  try { evt = JSON.parse(e.data); } catch { return; }
  // 任何事件（含心跳 caught_up）都算「后端还活着」：卡住自证看的是这个时间戳。
  noteEventActivity();
  const seq = e.lastEventId ? Number(e.lastEventId) : null;
  if (seq != null && !Number.isNaN(seq) && currentSession) {
    // 续存"看过的最新 seq"：页面随时刷新都能以它续接。合帧写（见 noteSeq）
    // ——逐 token 事件下逐条同步 setItem 会明显卡主线程。
    noteSeq(currentSession, seq);
  }
  if (connectionState !== "connected") { connectionState = "connected"; refreshConversationHeader(); }
  if (evt.type === "caught_up") return finishBoot(evt);
  if (evt.type === "resync") return handleResync(evt);
  // seq 闸门：跳过本页已应用过的事件（服务端为覆盖"刷新接上正在输出的回合"
  // 场景，会把进行中回合从 turn_start 起整段补发，与本页已渲染部分重叠）
  if (seq != null && lastSeq != null && seq <= lastSeq) return;
  if (bootBuffer !== null) { bootBuffer.push({ seq, evt }); return; }
  applyEvent(evt, seq);
}

// 补发段定性：把缓冲里的事件按回合分组，逐组决定渲染与否。
//  * 完整回合（…turn_end 俱全）且提问及完成的回答都已在时间线 → 该回合其实
//    早已落库（断线期间完成、刷新页面时历史已含它），跳过渲染，否则与时间线重复；
//  * 其余（时间线里没有的完整回合、以及没有 turn_end 的"进行中"尾巴）→ 渲染。
// 回合开头之前的孤立尾巴（补发从回合中段起）也按"隐式完整回合"处理：它必然
// 跟着一个 turn_end——进行中回合的 turn_start 一定被服务端一并补发（见
// 后端 replay_plan），不会出现悬空尾巴；turn_end.user_mid 同样能判定去留。
function finishBoot(caughtUp) {
  connectionState = "connected"; refreshConversationHeader();
  const viewVersion = sessionViewVersion;
  const buf = bootBuffer || [];
  bootBuffer = null;
  const segments = [];
  let cur = { events: [], userMid: null, closed: false };
  for (const item of buf) {
    if (item.evt.type === "turn_start") {
      segments.push(cur);
      cur = {events:[item], userMid:null, closed:false};
    } else {
      cur.events.push(item);
      if (item.evt.type === "turn_end") {
        cur.closed = true; cur.userMid = item.evt.user_mid;
        segments.push(cur); cur = {events:[], userMid:null, closed:false};
      }
    }
  }
  segments.push(cur);
  // Replay must finish before a queued message can mutate nonce, trace and DOM.
  finishingBoot = true;
  try {
    for (const seg of segments) {
      if (viewVersion !== sessionViewVersion) return;
      if (seg.closed && seg.userMid && historyCompletedMids.has(seg.userMid)) {
        for (const {seq} of seg.events) {
          if (seq != null && (lastSeq == null || seq > lastSeq)) lastSeq = seq;
        }
        continue;
      }
      for (const {seq, evt} of seg.events) {
        if (viewVersion !== sessionViewVersion) return;
        if (seq != null && lastSeq != null && seq <= lastSeq) continue;
        applyEvent(evt, seq);
      }
    }
    const srvStart = Number(caughtUp && caughtUp.started_at) * 1000;
    // 补发里是否出现了 turn_start：有 = 客户端亲眼看到某轮从哪儿开始，足以自行定性
    // 结局；没有 = 只拿到一段"尾巴"，那就不许断言"这轮结束了"（见 bootVerdict）。
    const sawTurnStart = segments.some((seg) => seg.events[0]?.evt.type === "turn_start");
    // 本页自己刚提交、回合还没在服务端起步（回令还在、没见到它的 turn_start）
    const ownPending = Boolean(myNonce) && !activeTurnMid;
    const verdict = TurnSnapshot.bootVerdict({
      caughtUp,
      localStreaming: streaming,
      activeTurnMid,
      completedMids: historyCompletedMids,
      sawTurnStart,
      ownPending,
    });
    if (verdict.action === "none" && ownPending) armOwnTurnGrace();
    if (verdict.action === "settle") {
      // 服务端这一轮已经结束了（补发段完整覆盖到 turn_end）：走正常收尾，
      // 不能按"断线中断"处理——那会绕过已读标记与桌面通知。
      applyRoundEndActions(endRound(refreshTurnState(), "normal"));
    } else if (verdict.action === "interrupt") {
      finalizeInterruptedRound();
    } else if (verdict.action === "running") {
      // 服务端仍在跑：确认生成中，并按服务端给出的回合起点续算计时。
      if (srvStart > 0 && !qStart) qStart = srvStart;
      setStreaming(true);
    }
  } finally {
    finishingBoot = false;
  }
  if (viewVersion === sessionViewVersion) dispatchNextQueued();
}

// 本页刚发出的回合还没在服务端起步时（见 bootVerdict 的 ownPending 分支），提交也
// 可能真的起不来（队列被暂停 / 服务异常）。留一个宽限：到点仍没看到自己的
// turn_start，就再问一次服务端，确实没在跑才按中断收尾。
let ownTurnGraceTimer = null;
function armOwnTurnGrace() {
  clearTimeout(ownTurnGraceTimer);
  const sid = currentSession, view = sessionViewVersion;
  ownTurnGraceTimer = setTimeout(async () => {
    ownTurnGraceTimer = null;
    if (!myNonce || activeTurnMid || !streaming || sid !== currentSession || view !== sessionViewVersion) return;
    const snap = await fetchTurnSnapshot(sid).catch(() => null);
    if (sid !== currentSession || view !== sessionViewVersion) return;
    if (snap && snap.running) return;  // 服务端在跑：turn_start 很快就到
    if (myNonce && !activeTurnMid && streaming) {
      finalizeInterruptedRound("这次提交没有开始执行（服务端没有运行中的回合），可重新发送");
    }
  }, 12000);
}

// 本页是否正在实时渲染"这一回合"（进行中回合的 mid 与最后一条用户消息的 mid 一致）。
// TurnSnapshot.planApply 用它决定"接管 / 跳过 / 以服务端为准"。
async function fetchTurnSnapshot(sid) {
  try { return await api(`/api/sessions/${encodeURIComponent(sid)}/turn`); }
  catch (e) { console.warn("[turn] 快照拉取失败，退化为等补发", e && e.message); return null; }
}

// 用快照接管本地视图：把过程轨迹挂到本轮用户消息上，走与"刷新时后端在历史
// 里带 running_trace"完全相同的渲染路径。只增补、不重建——本页已在实时渲染
// 的同一回合一律跳过（planApply 的 skip 分支），否则会把流式中的内容闪掉。
function applyTurnSnapshot(rawSnap, isCurrentView) {
  try { applyTurnSnapshotInner(rawSnap, isCurrentView); }
  catch (e) { console.error("[turn] 快照应用失败（不影响事件流）", e); }
}

function applyTurnSnapshotInner(rawSnap, isCurrentView) {
  const snap = TurnSnapshot.normalize(rawSnap);
  if (!snap.userMid || !isCurrentView()) return;
  const plan = TurnSnapshot.planApply(snap, { turnMid: activeTurnMid ||
    [...chatEl.querySelectorAll('[data-role="user"]')].pop()?.dataset.mid || null });
  if (plan.action !== "adopt") {
    // 已经在实时渲染：只补两条本地可能缺的信息（不重画任何已存在的节点）
    if (plan.action === "skip") {
      if (!qStart && snap.startedAt) qStart = snap.startedAt * 1000;
    }
    return;
  }
  const already = [...chatEl.querySelectorAll('[data-role="user"]')]
    .some(node => node.dataset.mid === snap.userMid);
  if (!already) tagLastUntaggedUser(snap.userMid);   // 本 tab 刚发出、服务端才落定 mid
  let liveEl = null;
  if (snap.trace && snap.trace.length) {
    const block = window.CodingAgentBlocks.runningTraceBlock({
      _runningTrace: snap.trace, _runningStartedAt: snap.startedAt, role: "user", mid: snap.userMid,
    });
    // 已有同回合的过程卡（补发或历史 running_trace 先到一步）就不画第二张
    const escMid = CSS.escape(snap.userMid);
    const dup = chatEl.querySelector(
      `[data-turn-mid="${escMid}"], [data-livetrace="${escMid}"], details.trace.running`
    );
    if (block && !dup) {
      liveEl = blocksRenderer.renderBlock(block);
      if (liveEl) {
        liveEl.dataset.livetrace = snap.userMid;
        liveEl.dataset.turnMid = snap.userMid;
      }
    }
  }
  if (liveEl) {
    const rawUser = chatEl.querySelector(`[data-role="user"][data-mid="${CSS.escape(snap.userMid)}"]`);
    const anchor = rawUser?.closest?.(".msg-group") || rawUser;
    if (anchor) anchor.after(liveEl); else chatEl.appendChild(liveEl);
  }
  // 启动 L1 现场：停在权限确认 / 正常跑都进入"生成中"（停止按钮 + 计时），
  // 计时起点用服务端给的回合真起点，避免刷新后从 0 重数。
  activeTurnMid = snap.userMid;
  ConversationInputsUI.sync(true);
  liveTracker.feed({ type: "turn_start", started_at: snap.startedAt });
  qStart = snap.startedAt ? snap.startedAt * 1000 : Date.now();
  setStreaming(true);
  clearInterval(metaTimer);
  metaTimer = setInterval(() => {
    if (metaEl && streaming) metaEl.textContent = metaText((Date.now() - traceStart()) / 1000, usageNow);
    if (traceEl && streaming) traceTick();
  }, 100);
  // 快照应用期间用户若已切走：上面挂的计时器属于旧视图，立刻撤掉。
  // 注意只撤计时器、**不撤 streaming**——视图切换本身会走 resetStreamState 复位，
  // 这里再调一次会在"同帧内先 setStreaming(true) 再 false"，表现为一切就绪但
  // 按钮还是"发送"（实测过的坑）。
  if (!isCurrentView()) { clearInterval(metaTimer); metaTimer = null; return; }
  const label = TurnSnapshot.statusLabel(snap);
  if (label && connectionState === "connecting") {
    // 开流前先给一句准确的状态；流连上后由 refreshConversationHeader 接管
    const status = $("conversation-status");
    if (status) { status.textContent = label.label; status.dataset.state = label.state; }
  }
  if (snap.roundNo) curRoundNo = snap.roundNo;
  refreshConversationHeader();
}

// 回合收尾的【公共半边】：两条"回合结束"路径都必须走的清理与推进。
//
// 动作清单本身就是被单测锁死的契约：queue_state.endRound(state, kind) 返回
// 该执行哪些动作，"normal"（turn_end 事件）与 "interrupted"（断线/重启后判定
// 回合已死）共有 clearMetaTimer / setStreaming:false / clearNonce / advanceQueue。
// 这里用 applyRoundEndActions 把动作名翻译成真实副作用——两边共用一份，
// 从机制上杜绝"某个收尾路径漏了一步"。
//
// 此前漏掉的是 advanceQueue：用户排队 B、C → 流断/服务重启 → 重连判定回合已死
// → 本页流式态复位但队列不动 → B、C 永远卡在队列条上，用户再发 D 还会插队到
// 它们前面（send() 当时只判 streaming）。单测见 queue_state.test.mjs。
function applyRoundEndActions(actions) {
  for (const a of actions) {
    switch (a) {
      case "clearMetaTimer": clearInterval(metaTimer); break;
      case "setStreaming:false": setStreaming(false); break;
      case "clearNonce": myNonce = null; break;
      // 回合已收尾：原回合不可再补，输入框回到"下一条任务"
      case "clearTurn": activeTurnMid = null; ConversationInputsUI.sync(false); break;
      case "advanceQueue": if (!finishingBoot) dispatchNextQueued(); break;
      case "clearTraceRunning":
        if (traceEl) traceEl.classList.remove("running");
        break;
      default:
        // markSeen / appendInterruptNote 由调用方处理（它们需要 kind 相关
        // 的上下文：markSeen 用 currentSession，note 文案带解释）
        break;
    }
  }
}

// 断线/重启后回合已死（服务端 running=false 但本页挂着"生成中"）的统一收尾。
// 原来这段在 finishBoot 里逐字重复两份，收敛到一处；渲染器路径的过程卡计时器
// （render_blocks）见 running 类被摘即自停——这里必须摘 running，否则已死回合
// 的秒数会在屏上永远走字。
//
// 与 turn_end 的差别（有意为之，不是遗漏）：这里【不】标记已读、【不】弹桌面
// 通知——回合其实没跑完，宣称"回答已完成"是撒谎。但公共半边（计时器/流式态/
// 队列推进）必须走同一份实现，这正是此前出 bug 的地方。
function finalizeInterruptedRound(message) {
  applyRoundEndActions(endRound(refreshTurnState(), "interrupted"));
  if (liveBubble) {
    liveBubble.classList.remove("streaming");
    const note = document.createElement("div");
    note.className = "meta";
    // 措辞纠正：用户消息在【回合开始时就已落库】（见 services/turn.py），
    // 所以"输入未保存"是错的——保存了，缺的是这一轮的助手回答。
    note.textContent = "（连接中断，本回合未完成；你的输入已保存，回答未生成）";
    chatEl.appendChild(note);
  }
  toast(message || "连接已恢复；中断的回合没有生成回答，可重新发送");
}

// resync：服务端判定缺口补不齐（缓冲被挤掉 / 服务重启内存清空）。
// 处理：断开自动重连 → 全量刷新时间线 → 以 resync.seq 为锚重连。重连后若
// 回合仍在进行，服务端会从回合 turn_start 起整段补发，自然接上；若已结束，
// 全量刷新的时间线已含它。绝不能停在重连里——缺口不会自愈。
function handleResync(evt) {
  if (es) { es.close(); es = null; }
  bootBuffer = null;
  // 清掉退避：下面的 switchSession 会立刻重连，留着的计时器会在片刻后再连一次
  // 造成重复连接（且新连接的退避间隔会从旧值起步）。
  cancelReconnectTimer(true);
  lastSeq = null;        // 时间线即将整页重建：闸门清零
  // 锚点直接写（不走合帧）：紧接着就要 switchSession 重连，读的就是这个值，
  // 延迟一帧写会让重连读到旧锚点、白补一段。先把待写的合帧值冲刷掉再写新值，
  // 否则 flushSeq 稍后会把旧的最大值盖回来。
  flushSeq();
  if (currentSession) {
    seqSession = currentSession;
    pendingSeq = evt.seq ?? 0;
    flushSeq();
  }
  const keep = currentSession;
  currentSession = null;  // 绕过 switchSession 的同 id 早退
  switchSession(keep);
}

// ⏱ 耗时 + token 统计行（跟随当前回答气泡）
// 两个口径必须分开标注：↑↓ 是本回合多次请求的【累计账单】（工具循环每轮都
// 重发全部历史，历史被重复计数）；「上下文」是模型当前真实占用（最后一次
// 请求的 prompt_tokens，即徽章口径）。单次请求的回合两者相等，不重复标注。
// ---------- harness 式状态条（输入框下方） ----------
// 数据源：usage 事件（逐轮）与 done 事件（回合权威汇总 timing）。两者都在时
// 优先用 done 的 timing（口径完整：含 tool_total_s / ttft_avg / tps）。
let statTiming = null;   // 最近一次 done 的 timing（权威）
let statUsage = null;    // 最近一次 usage（含累计 tokens / 轮数）

function fmtDur(s) {
  if (s == null) return "—";
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} 秒`;
  return `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`;
}

function updateStatBar() {
  const bar = $("stat-bar");
  if (!bar) return;
  const u = statUsage, t = statTiming;
  if (!u && !t) { bar.classList.add("hidden"); return; }
  bar.classList.remove("hidden");

  // 段1：轮数 · 步数 · tok/s（入口已精简，仅在元素存在时更新）
  const rounds = (u && u.round) || (t && t.rounds) || 0;
  const steps = liveTracker.state() ? liveTracker.state().steps : 0;
  const tps = (t && t.tps) || null;
  const p1 = [];
  if (rounds) p1.push(`${rounds} 轮`);
  if (steps) p1.push(`${steps} 步`);
  if (tps) p1.push(`${Math.round(tps)} tok/s`);
  const runLabel = $("stat-run-label");
  if (runLabel) runLabel.textContent = p1.length ? p1.join(" · ") : "—";

  // 段2：本回合累计消耗（入口已精简，仅在元素存在时更新）
  const turns = u ? (u.prompt_tokens || 0) + (u.completion_tokens || 0) : 0;
  const rate = t ? t.cache_hit_rate : (u && u.cache_hit_rate);
  const p2 = [];
  if (turns) p2.push(fmtWan(turns) + " tok");
  if (rate != null) p2.push(`缓存命中 ${rate}%`);
  const tokLabel = $("stat-tok-label");
  if (tokLabel) tokLabel.textContent = p2.length ? p2.join(" · ") : "—";

  // 段3：上下文占用 %（优先 ctx_tokens = /api/context 的上下文容量；
  // 回落到 _stats.usage / usageNow / contextTokens，避免 done 事件不含 context_tokens 时徽标消失）
  const ctxTok = (u && (u.ctx_tokens || u.context_tokens))
    || (usageNow && usageNow.context_tokens)
    || (typeof contextTokens === "number" ? contextTokens : 0)
    || 0;
  const ctxLabel = $("stat-ctx-label");
  if (ctxLabel) {
    ctxLabel.textContent = ctxTok
      ? `${Math.min(100, (ctxTok / (contextWindow || 1)) * 100).toFixed(0)}%` : "—";
  }

  // 没数据的段直接藏起来；目前工具栏只常驻上下文段，没有上下文数据就整条收起
  $("stat-seg-run")?.classList.toggle("seg-empty", !p1.length);
  $("stat-seg-tok")?.classList.toggle("seg-empty", !p2.length);
  $("stat-seg-ctx")?.classList.toggle("seg-empty", !ctxTok);
  if (!ctxTok) { bar.classList.add("hidden"); return; }

  renderStatPop();
  renderTokPop();
}

function resetStatBar() {
  statUsage = null; statTiming = null;
  $("stat-pop")?.classList.add("hidden");
  $("tok-pop")?.classList.add("hidden");
  updateStatBar();  // 无数据 → 自动隐藏状态条
}

// 回放/切会话回填：从最近一条 assistant 历史的 _stats 还原统计（无事件流时用）
function refreshStatBar(history) {
  let found = false;
  if (Array.isArray(history)) {
    for (let i = history.length - 1; i >= 0; i--) {
      const s = history[i] && history[i]._stats;
      if (!s) continue;
      // context_tokens 在 _stats 顶层（不在 usage 里），段3 的上下文占用 %
      // 依赖它——不回填的话刷新后段3会显示「—」。这里补进 statUsage。
      if (s.usage) statUsage = { ...s.usage,
                                 context_tokens: s.context_tokens ?? s.usage.context_tokens };
      else if (s.context_tokens != null) statUsage = { context_tokens: s.context_tokens };
      if (s.llm_total_s != null || s.tool_total_s != null) {
        statTiming = { llm_total_s: s.llm_total_s, tool_total_s: s.tool_total_s,
                       ttft_avg_s: s.ttft_avg_s, tps: s.tps,
                       cache_hit_rate: s.cache_hit_rate, rounds: s.rounds };
      }
      found = true;
      break;
    }
  }
  // 找不到带 _stats 的 assistant（旧回合/该会话从未落 timing）时，【不要清空】
  // 已有数据：refreshCtx 可能已用 /api/context 填好段3。此前无条件清零会把它
  // 刚设好的内容覆盖掉，导致"刷新/切会话后状态条整条消失"（真实踩过的坑）。
  if (!found) {
    // 已有数据就保留；完全空时才按无数据处理（updateStatBar 会自行隐藏）
    if (!statUsage && !statTiming) { updateStatBar(); return; }
    return;
  }
  updateStatBar();
}

function renderStatPop() {
  const t = statTiming;
  $("stat-model").textContent = (currentSession && $("model-label")?.textContent) || "";
  $("stat-llm").textContent = t ? fmtDur(t.llm_total_s) : "—";
  $("stat-tool").textContent = t ? fmtDur(t.tool_total_s) : "—";
  $("stat-ttft").textContent = t && t.ttft_avg_s != null ? `${t.ttft_avg_s.toFixed(1)} 秒` : "—";
  $("stat-tps").textContent = t && t.tps != null ? `${Math.round(t.tps)} tok/s` : "—";
}

function renderTokPop() {
  const u = statUsage, t = statTiming;
  // 缓存三行：供应商未返回 cache 字段时（本地中转常见）显示「未返回」而非 0，
  // 否则会被误读成"缓存完全没命中"——那是另一回事（字段有值但命中率为 0）。
  const hasCache = u && (u.prompt_cache_hit_tokens != null || u.prompt_cache_miss_tokens != null);
  const hit = hasCache ? (u.prompt_cache_hit_tokens || 0) : 0;
  const miss = hasCache ? (u.prompt_cache_miss_tokens || 0) : 0;
  const out = u ? (u.completion_tokens || 0) : 0;
  const prompt = u ? (u.prompt_tokens || 0) : 0;
  const ctxTok = (u && (u.ctx_tokens || u.context_tokens)) || 0;
  const total = prompt + out;
  // 有没有【本回合真实消耗】数据：回填旧会话时只有 /api/context 的上下文容量
  // （02 series），没有 turn 消耗。此时标题与总量都该按"上下文占用"口径说，
  // 否则会出现「本回合消耗 11万 tok 但输出 0」的自相矛盾（真实踩过的坑）。
  const hasTurn = total > 0;
  const title = $("tok-title");
  if (title) title.textContent = hasTurn ? "本回合 Token 消耗" : "当前上下文占用";
  const head = hasTurn ? total : ctxTok;
  $("tok-total").textContent = head ? fmtWan(head) + " tok" : "—";
  const rate = t ? t.cache_hit_rate
    : (hit + miss > 0 ? Math.round(hit / (hit + miss) * 100) : null);
  $("tok-rate").textContent = rate != null ? rate + "%"
    : (hasCache ? "0%" : "未返回");
  $("tok-hit").textContent = hasCache ? hit.toLocaleString() + " tok" : "—";
  $("tok-miss").textContent = hasCache ? miss.toLocaleString() + " tok" : "—";
  $("tok-out").textContent = out ? out.toLocaleString() + " tok" : "0 tok";
  // 口径说明随数据来源切换
  const hint = $("tok-hint");
  if (hint) hint.textContent = hasTurn
    ? "这是【本回合按量计费的总量】，不是上下文大小：工具循环每轮都重发全部历史，所以多轮回合的总量 ≈ 单轮大小 × 轮数，远大于当前上下文（见左侧 %）。"
    : "这是【当前上下文占用】（最近一次请求的输入大小），不是某回合的用量。往会话里发一条并答完，这里才会显示那次回合的实际消耗。";
}

// 浮卡定位：贴在被点的那一段上方（与 ctx-pop 同一套视觉）
function showStatPop(popId, segId) {
  const pop = $(popId), seg = $(segId);
  if (!pop || !seg) return;
  const rect = seg.getBoundingClientRect();
  placePopLeft(pop, rect);
  pop.style.bottom = (innerHeight - rect.top + 8) + "px";
  pop.classList.remove("hidden");
  const other = popId === "stat-pop" ? "tok-pop" : "stat-pop";
  $(other)?.classList.add("hidden");
}

function metaText(elapsed, u) {
  // 耗时只到秒，不显示 3.2s / 142.2s 这种小数
  let t = `${Math.max(0, Math.round(Number(elapsed) || 0))}s`;
  if (u && u.total_tokens) {
    // 万位缩写：原始 5 位数直接怼在统计行里读起来费劲（33359 → 3.3万）
    t += ` · 累计 ↑${fmtWan(u.prompt_tokens)} ↓${fmtWan(u.completion_tokens)}`;
    // context_tokens 只在流中 usage 事件顶层有；done 的 usage 是纯累计快照，
    // 借 usageNow 兜底——它同样来自本回合最后一次 usage 事件，口径一致。
    const ctx = u.context_tokens ?? (usageNow && usageNow.context_tokens);
    if (ctx && ctx !== u.prompt_tokens) t += ` · 上下文 ${fmtWan(ctx)}`;
    t += " tokens";
  }
  return t;
}

// 取到（或创建）mid 对应的回答气泡。参照 ZCode 交错流式架构：
// 实时正文直接挂在主对话流 #chat 中按正常正文字号逐 token 流式输出（不再藏进
// 折叠的过程卡里等 done 才弹出）；若随后又来了 tool_call/round，则由
// demoteLiveBubbleToTrace() 就地冻结为过程说明，回合正常 done 后统一收入
// 「已工作 N 秒」折叠历史，最终答案始终留在外面。
function ensureLiveMsg(mid) {
  mid = mid || curMid || "_";
  let b = liveMsgs.get(mid);
  if (!b) {
    ensureTrace();
    const el = document.createElement("div");
    el.className = "bubble assistant streaming";
    el.dataset.liveMid = mid;
    if (activeTurnMid) el.dataset.answerFor = activeTurnMid;
    placeAnswerGroup(el, activeTurnMid);
    b = { el, text: "" };
    liveMsgs.set(mid, b);
    if (!metaEl) {
      metaEl = document.createElement("div");
      metaEl.className = "meta";
    }
    metaEl.textContent = metaText((Date.now() - traceStart()) / 1000, usageNow);
    el.after(metaEl);
    if (stickBottom) chatEl.scrollTop = chatEl.scrollHeight;
  }
  liveBubble = b.el;  // 兼容既有的"当前气泡"语义（retire/done 收尾用）
  return b;
}

// 「💬 说明」卡：整回合所有过程说明（中间轮正文）共居的一张卡。流式正文
// 直接住进来（可能还是最终答案），降级时原地留下、卡上出现 chip；若最终
// 升级为答案被移走，空卡随之摘除。
function ensureNoteBox() {
  if (!noteBox) {
    ensureTrace();
    // 接管快照卡时卡里可能已有回放画出的说明卡：认领，避免双卡
    noteBox = traceEl.querySelector(".note-box");
  }
  if (!noteBox) {
    noteBox = document.createElement("div");
    noteBox.className = "note-box";
    traceEl.appendChild(noteBox);
    orderTraceSections();  // 说明卡先建也要排在过程窗/修改区之后
    // 【建卡即贴底】卡插入这一下就把页面撑高了（实测 +21px），而增量补偿
    // （pinBoxBottomAtView）要等下一个 answer_delta 才被调用——中间空出一帧，
    // 用户会看到内容"卡"在半空一帧再跳到底。这里在布局变更的源头补一次，
    // 与 pinInside 的"谁改布局谁负责对齐"同一纪律。
    pinInside(noteBox);
    pinBoxBottomAtView(noteBox);
  }
  bindBoxScroll(noteBox);   // 说明卡同样自动贴底、上滚停止跟随
  return noteBox;
}

function pruneNoteBox() {
  if (!noteBox) return;
  // 先摘掉「空白残段」：只判 !firstElementChild 是不够的——一个只含空格/换行的
  // <div class="process-text"> 仍是子元素，卡不会摘，反而在段间虚线（前后相邻
  // 选择器）处留下一大条空行，视觉上就是"大白卡、文字贴在底部"。
  for (const p of noteBox.querySelectorAll(".process-text")) {
    if (!p.textContent.trim()) p.remove();
  }
  if (!noteBox.firstElementChild) {
    noteBox.remove();
    noteBox = null;
  }
}

// SSE 事件 → 页面更新（事件类型见 backend/app.py 的 _run_round）
function retireLiveBubble() {
  // 当前气泡"退役"：去掉打字机光标（否则中间轮次的气泡会一直闪），空的直接移除
  if (!liveBubble) return;
  liveBubble.classList.remove("streaming");
  if (!liveBubble.textContent) liveBubble.remove();
}

// 把当前流式正文"定格为过程说明"：下一个 round / tool_call / 权限卡事件一到，
// 就证明这段不是最终答案。参照 ZCode：回合运行期间原地留在主对话流里、渲染成
// 安静的 Markdown 说明（不再被藏进折叠面板），等整轮 done 收口时再统一归入
// 「已工作 N 秒」折叠历史。
function demoteLiveBubbleToTrace() {
  const el = liveBubble;
  if (!el) return;
  el.classList.remove("streaming");
  const raw = el.dataset.liveText || el.textContent || "";
  if (!raw.trim()) {
    el.remove();
    liveBubble = null;
    pruneNoteBox();
    return;
  }
  el.classList.remove("bubble", "assistant");
  el.classList.add("assistant-note", "demoted");
  if (activeTurnMid) el.dataset.noteFor = activeTurnMid;
  // 去重：补发重放时若同回合已有相同说明，保留先到那份
  const scope = activeTurnMid
    ? chatEl.querySelectorAll(`.assistant-note[data-note-for="${CSS.escape(activeTurnMid)}"]`)
    : [];
  for (const p of scope) {
    if (p !== el && (p.dataset.liveText || p.textContent) === raw) {
      el.remove();
      liveBubble = null;
      return;
    }
  }
  renderIntoBubble(el, raw);
  liveBubble = null;
}

// 最终答案定稿：把流式期间挂在执行过程面板里的那个气泡【移出面板】，插到
// 正文区（折叠条之后）、升级为正常字号，并做 Markdown 渲染。
// 这是"先小字流出、完成后升级"的落点——升级只发生一次，且是"小→大"的揭晓，
// 不像旧实现每段都"大→小"地缩一次。
function finalizeAnswer(el, text, mid) {
  // 若该段是刚才流式直出在主区里的气泡，原地升级为 Markdown 最终正文并挂复制栏；
  // 若仍来自旧快照/过程卡内，也会通过 placeAnswerGroup 移回主对话流。
  el.classList.remove("streaming", "process-text", "assistant-note", "demoted");
  el.classList.add("bubble", "assistant");
  delete el.dataset.noteFor;
  renderIntoBubble(el, text);
  // 答案下方挂 📋 复制动作条（与用户气泡的 ✏️ 条同一套悬停交互）
  const actions = document.createElement("div");
  actions.className = "msg-actions";
  actions.appendChild(makeCopyBtn?.(text) ?? document.createTextNode(""));
  const group = wrapWithActions ? wrapWithActions(el, actions) : el;
  if (activeTurnMid) group.dataset.answerFor = activeTurnMid;
  placeAnswerGroup(group, activeTurnMid);
  railTag(group, mid, "assistant");  // 锚点落到组内气泡上；导航条只画用户提问
  // 正常完成时，把本回合留在主区里的过程说明段（assistant-note）收进「已工作」折叠历史，
  // 保持终态与 ZCode 一致：默认只展示折叠条 + 最终答案，展开后按顺序查看全部说明与工具。
  if (activeTurnMid && traceEl) {
    const notes = [...chatEl.querySelectorAll(`.assistant-note[data-note-for="${CSS.escape(activeTurnMid)}"]`)];
    if (notes.length) {
      const nb = ensureNoteBox();
      nb.classList.add("demoted");
      for (const n of notes) {
        const raw = n.dataset.liveText || n.textContent || "";
        if (!raw.trim()) { n.remove(); continue; }
        n.classList.remove("assistant-note");
        n.classList.add("process-text");
        delete n.dataset.noteFor;
        nb.appendChild(n);
      }
    }
  }
  pruneNoteBox();
  if (metaEl && group.parentNode === chatEl && metaEl !== group.nextElementSibling) {
    metaEl.remove();
    group.after(metaEl);
  }
}

// 答案组落位。默认紧跟本回合过程卡；但本回合提问之后若又出现了【别的回合】的
// 内容（用户继续追问 / 新回合已开），就不能再看 traceEl ——必须落在
// "本回合提问之后、下一回合起点之前"的最后，即最后一个归属于 activeTurnMid
// 或不属于任何回合的元素之后。
function placeAnswerGroup(group, userMid) {
  if (!userMid) { traceEl.after(group); return; }  // 无归属信息（旧路径）：沿用原行为
  const anchor = turnTailAnchor(userMid);
  if (anchor) anchor.after(group); else traceEl.after(group);
}

// 本回合提问在聊天流里的锚节点。提问气泡本身包在 .msg-group.is-user（靠右、限宽）
// 里，直接拿内层气泡做兄弟遍历会被组边界困住（内层气泡的下一个兄弟是组内动作条，
// 再下一个就是 null，永远走不出这个组）。这里统一爬到外层组，兄弟遍历才发生在
// chatEl 层，与历史回放的落位口径一致。
function userTurnNode(userMid) {
  const inner = chatEl.querySelector(`[data-role="user"][data-mid="${CSS.escape(userMid)}"]`);
  return inner?.closest?.(".msg-group") || inner;
}

// 读一个兄弟节点的回合归属：组本身不一定带 role/mid（锚点打在内层气泡上），需要
// 下钻到内层用户气泡/答案组去取。
function probeTurnNode(n) {
  const innerUser = n.querySelector?.('[data-role="user"]');
  return {
    role: n.dataset?.role || innerUser?.dataset?.role,
    mid: n.dataset?.mid || innerUser?.dataset?.mid,
    answerFor: n.dataset?.answerFor,
    turnMid: n.dataset?.turnMid,
    isTrace: n.classList?.contains("trace"),
  };
}

// 本回合的"尾部锚点"：从本回合提问气泡的下一个兄弟开始往后扫，遇到下一回合
// 的提问气泡就停，返回扫到的最后一个元素。
function turnTailAnchor(userMid) {
  const q = userTurnNode(userMid);
  if (!q) return null;
  const stopAt = nextTurnStart(q);
  let tail = q;
  for (let n = q.nextElementSibling; n && n !== stopAt; n = n.nextElementSibling) {
    // 本轮自己的气泡若还挂在说明卡里（流式中），不在兄弟链上，不影响判定
    tail = n;
  }
  return tail === q ? null : tail;
}

// 从某个节点往后找"下一回合的起点"：另一个用户提问，或一个属于别的回合的
// 答案组/过程卡。找不到返回 null。用于给"本回合"划一个不越界的尾巴。
function nextTurnStart(fromNode) {
  const own = probeTurnNode(fromNode);
  const ownMid = own.mid;
  for (let n = fromNode.nextElementSibling; n; n = n.nextElementSibling) {
    const p = probeTurnNode(n);
    if (p.role === "user" && p.mid && p.mid !== ownMid) return n;
    if (p.answerFor && p.answerFor !== ownMid) return n;
    if (p.isTrace && p.turnMid && p.turnMid !== ownMid) return n;
  }
  return null;
}

// 流式增量按帧合并：delta 到达频率远高于屏幕刷新率，逐条写 DOM 会各强制一次
// 重排，把主线程切碎——生成期间整个页面都会变迟钝。合帧与"丢弃未刷增量"的
// 语义在 stream_buffer.js（有单测）；这里只负责把取出的增量写进 DOM。原因与做法见该文件头：三个模块级变量 + 四处手写 clear() 的写法
// 曾让"done 之后 rAF 晚到、把旧增量追加到权威回答后面"这类 bug 只能靠翻日志找。
const streamBuffer = createStreamBuffer({ smooth: true, onFlush: () => flushStreamBuffers() });
let pendingThinkText = "";   // 本次帧里取出的推理文本（下面的贴底逻辑用它判断）
let lastLiveMdAt = 0;        // 流式 Markdown 渲染节流时间戳（ms）
let thinkStartedAt = 0;      // 本轮思考开始时间戳（用于「思考 · 持续了 N 秒」）

function flushStreamBuffers() {
  if (streamBuffer.flush((mid, text) => {
    const b = ensureLiveMsg(mid);
    b.text += text;
    b.el.dataset.liveText = b.text;
    // 分块增量渲染：已闭合块冻结不动，仅尾块按 rAF（60fps）即时渲染，彻底消除 80ms 顿挫感；
    // done 时仍会用权威正文做最后一次完整定稿渲染。
    if (typeof renderStreamingMarkdown === "function") {
      renderStreamingMarkdown(b.el, b.text);
    } else {
      renderIntoBubble(b.el, b.text);
    }
  }, (text) => { pendingThinkText = text; })) {
    // 实时正文直接住在主对话流 #chat：跟随时贴底，用户上滚看历史不强拽。
    if (stickBottom) chatEl.scrollTop = chatEl.scrollHeight;
  }
  if (pendingThinkText) {
    if (thinkSeg) {
      thinkSeg.textContent += pendingThinkText;
      ProcGroups.updateThink(thinkBox || procBox, { streaming: true, text: thinkSeg.textContent });
    }
    pendingThinkText = "";
    // 贴底真正滚动的 .pg-body 容器（而非只滚动外层 .proc-line），确保长回合
    // 思考始终自动跟随最新一轮，不一直停在开头 1~3 轮。
    const thinkBody = thinkSeg?.closest?.(".pg-body");
    if (thinkBody) bindBoxScroll(thinkBody);
    pinInside(thinkBody || thinkBox || procBox);
  }
  // 【召回盲区】页面不在跟随态时，流式增长只改变 scrollHeight、不触发 chatEl
  // 的 scroll 事件——updateBackBottom 不会被调用，按钮状态冻结在旧值。非跟随
  // 时每次帧刷同步一次，"离底即出现"不滞后；跟随态按钮恒隐藏，不白读几何。
  if (!stickBottom) updateBackBottom();
}

// 【已铲除】旧 scrollInside 是第三套贴底判定（48px 邻近直写、不认任何跟随态）：
// 它的写入触发 scroll 事件，叠在 pinInside 写入回声之后被 rAF 拿去判定，彼刻布局
// 尚未含本次写入 → away 读到旧值 → 跟随态被误掐 → 说明卡从此停在顶部（"贴顶"
// 的根因之一）。并入 pinInside 统一规则后已无调用方。

// 【框内贴底】过程窗/修改区/说明卡三个框与主页面同一套规则：内容增长时自动
// 贴底；用户一旦手动往上滚就停止跟随（不打扰看历史）；滚回底部自动恢复。
// 早期版本 pinInside 是无条件强拽——用户上滚会被每帧拉回，根本翻不了历史。
// 这里用 WeakMap 记每个框的"是否贴底"，侦听挂在框自身（框是动态创建的，用
// 事件委托挂在 chatEl 上统一处理）。
const boxStick = new WeakMap();   // box -> true(跟随) / false(用户在看历史)

function boxIsSticky(box) {
  const v = boxStick.get(box);
  return v === undefined ? true : v;   // 默认跟随（新框首次出现即贴底）
}

// 强制贴底：仅当该框处于"跟随"态才拽（用户上滚后不打扰）
function pinInside(box, force = false) {
  if (!box) return;
  if (!force && !boxIsSticky(box)) return;
  // 【防掉帧】只有真的不在底部时才写 scrollTop。rAF 每帧调用本函数，若无条件
  // 赋值会每帧触发一次同步布局（读 scrollHeight + 写 scrollTop），流式期间
  // 叠加在 DOM 写入上就是明显卡顿。差值 <1px 直接跳过。
  const target = box.scrollHeight - box.clientHeight;
  if (Math.abs(box.scrollTop - target) < 1) return;
  // 写入回声豁免用「目标位置比对」：凡停在写入目标处（±2px）的 scroll 都是
  // 我们自己的回声，不参与跟随判定；用户拖动滚动条位置必然不同。这只解决
  // 「贴底写入自身」的回声；另一类写入来源是 orderTraceSections 挪动节点导致
  // 的 scrollTop 清零——那个在源头修（只挪错位的框），不在这里兜。
  box.__lastPinTarget = target;
  box.scrollTop = target;
}

// 【框底钉在视口原位】框自身长高 dy 时，把外层聊天区同步往上推相同的 dy——
// 结果：框的底边（也就是用户正在读的那一行）在屏幕上原地不动，新内容从框
// 顶部涌入。这是"内容在窗内向上流动"的视觉，而不是"窗口往下爬"。
//
// 为什么不能只靠"框内贴底"两级滚动：外层页面的 scrollTop 是整数，亚像素的
// 文字行增长被四舍五入吃掉；再加上外层是否跟随（stickBottom）还会被滚动事件
// 重置。把"长高多少就下移多少"做成算术恒等式后，这种行为不再依赖任何滚动
// 状态，思考时逐字流动、工具行插入时整条命令从底部滑入，两种节奏都贴底。
//
// 基线存在 WeakMap 里（键是框节点），不是框上的临时属性：
//  - 实时路径（app.js）与回放路径（render_blocks.js）的框是同一种 DOM 节点，
//    共用这一份实现与这一份状态，不再有两套口径；
//  - 实时路径重建过程窗（新建 procBox 节点）时，旧框的基线随节点被回收，
//    新框天然从零开始，不会拿着上一张卡的位置去算增量。
// 调用方不需要自己记账：先 pinInside(box) 把框内滚到底，再调本函数即可；
// 任何改变面板布局的动作（展开/收起、插入工具行）之前要先 resetPinMeters()，
// 让基线在布局跳位后重新对账。
const pinMeter = new WeakMap();   // box -> 上次已对账的框底视口坐标(y)

function pinBoxBottomAtView(box) {
  if (!box || !box.isConnected || !chatEl) return;
  const y = box.getBoundingClientRect().bottom;   // 框底相对视口
  const prev = pinMeter.get(box);
  if (prev === undefined) {
    // 首次见到：记基线。但若此刻页面本就该跟随却不在底部（框是新建的、
    // 出现时就把内容顶下去了），也要补一次——否则基线记在"已离底"的位置，
    // 之后的增量补偿都以这个错误位置为参照。
    pinMeter.set(box, y);
    pinFollowPage(box);
    return;
  }
  const dy = y - prev;                             // 本次真实长高（负值=变矮）
  // 负值（内容变矮，如收起/清理）不补偿：往下拽会把页面弹回去，反而更糟。
  if (dy > 0.5) {
    // 页面跟随与否只认全局唯一的 stickBottom + 该框自己的跟随态（boxStick）。
    // 旧实现自设「离底<200px 就推」——用户上滑翻历史时只要剩不到一屏，每帧
    // 仍被推回底部，是"全局上滑仍被强制贴底"的元凶；跟随态下无 4px 死区问题，
    // 因为 stickBottom 一旦为 true 就由本函数持续补偿。
    if (stickBottom && boxIsSticky(box)) chatEl.scrollTop += Math.min(dy, 40);  // 单次上限：防异常跳变
    // 下移后框底应回到原位（y）；写不进（已到页面底）时如实取实际值，
    // 欠下的差额留到下一帧继续补，不会丢失。
    pinMeter.set(box, box.getBoundingClientRect().bottom);
  } else {
    // 框底不在基线处（用户在看历史，或本就静止）：把基线重对齐到实测值，
    // 下次仍只补真实增量。绝不能"记下未补的欠账"——没补的那段高度最终会被
    // 压回，记账只会在之后把页面多推一截。
    pinMeter.set(box, y);
  }
  // 【增量补偿之外的必要兜底】上面只补"框又长高了多少"。但框一旦触到自身的
  // max-height（.note-box 是 260px）就不再长高——文字转为【框内滚动】，dy 恒
  // 为 0，页面永远停在离底若干像素处（实测卡在 32px），直到 done 时
  // finalizeAnswer 把答案移出、scrollBottom() 一次性拽到底。用户观感就是
  // "流式期间不自动贴底，结束时才跳一下"。
  // 所以跟随态下还要按"页面是否真的到底"收敛一次：这是奔向目标的闭环，
  // 不是又一套独立规则（判据仍是全局 stickBottom + 该框 boxStick）。
  pinFollowPage(box);
}

// 跟随态下把页面收敛到底部。与 pinInside 同精神：先比对目标位置，已在底部
// （±1px）就不写——避免每帧无谓的同步布局。不跟随时完全不动（用户在看历史）。
function pinFollowPage(box) {
  if (!stickBottom || !boxIsSticky(box)) return;
  const target = chatEl.scrollHeight - chatEl.clientHeight;
  if (Math.abs(chatEl.scrollTop - target) < 1) return;
  chatEl.scrollTop = target;
  // 这一写会改变框的视口位置：把基线对齐到写后的实测值，否则下一帧会把这
  // 次"页面移动"误算成"框长高"，再补一次（双重补偿 → 越过底部）。
  pinMeter.set(box, box.getBoundingClientRect().bottom);
}
// 渲染器路径（render_blocks.js 建的过程窗/说明卡/修改区）也要能用同一条规则：
// 它没有 app.js 的闭包作用域，挂全局给它取。
window.pinTraceBoxes = function (boxes) {
  for (const b of boxes || []) { if (b) { pinInside(b); pinBoxBottomAtView(b); } }
};

// 上滚/下滑离开底部 → 退出跟随。语义修正：**跟随与否只看"用户是否在底部"**，
// 不再用时间冷静期。此前用 900ms 冷静期，冷静期一过 scroll 回调就把"用户主动
// 停在中间看内容"判成该跟随，把视图拽回底部（用户反馈"下滑看最新的，过几秒
// 自动跳回上方"——其实是相反方向：停在中间被拽走）。
function boxOnLeaveBottom(box) {
  boxStick.set(box, false);
}
// 用户自己滚回底部（<4px）→ 恢复跟随。这是唯一的恢复入口：不设时间、不抢位置。
function boxOnScroll(box) {
  const away = box.scrollHeight - box.scrollTop - box.clientHeight;
  boxStick.set(box, away < 4);
}
// 统一注册：框创建时调一次即可（弱表去重）
function bindBoxScroll(box) {
  if (!box || box.__stickBound) return;
  box.__stickBound = true;
  // 【防误伤】框不可滚（内容还没超出限高）时，框上的滚轮/触摸实际滚的是外层
  // 页面——此时把框判成"用户在看历史"是冤案：等框长到限高开始内滚，贴底早已
  // 被解绑，从此永远停在旧内容上（2026-10-10 用户截图：说明卡流式中不贴底的
  // 根因）。所以"离开底部"只在框真的可滚时才成立。
  const boxScrollable = () => box.scrollHeight > box.clientHeight + 1;
  box.addEventListener("wheel", (e) => {
    if (e.deltaY < 0 && boxScrollable()) boxOnLeaveBottom(box);   // 上滚：立刻停跟随，不等 scroll
  }, { passive: true });
  let lastY = null;
  box.addEventListener("touchstart", (e) => { lastY = e.touches[0].clientY; }, { passive: true });
  box.addEventListener("touchmove", (e) => {
    if (lastY != null && e.touches[0].clientY > lastY && boxScrollable()) boxOnLeaveBottom(box);  // 手指下移=内容上划
    lastY = e.touches[0].clientY;
  }, { passive: true });
  // scroll（含拖动滚动条、键盘、惯性滚动）：按位置判定跟随状态。用 rAF 合并
  // 避免每帧读 scrollHeight 造成同步布局（掉帧源之一）。
  // 【防自噬】pinInside 写 scrollTop 也会触发 scroll 事件——那帧 rAF 里读到的
  // away 可能仍是旧值（布局未含刚写入的滚动量）。不拦的话，程序自己的贴底写入
  // 会被误判成"用户滚离底部"，把跟随态掐掉，下一帧又不贴 → 拉扯。挂在框上的
  // 一次性标记：写入后的第一帧豁免判定（竖向轴；wheel 横滚不产生竖向 scroll）。
  box.addEventListener("scroll", () => {
    if (box.__scrollRafQueued) return;
    box.__scrollRafQueued = true;
    requestAnimationFrame(() => {
      box.__scrollRafQueued = false;
      // 自己写入的回声（位置=写入目标）不参与跟随判定，见 pinInside 注释
      if (box.__lastPinTarget != null && Math.abs(box.scrollTop - box.__lastPinTarget) < 2) return;
      boxOnScroll(box);
    });
  }, { passive: true });
}

function queueStreamDelta(kind, mid, text) {
  if (!text) return;
  // 推理增量走同一个缓冲（文档模型不同、单桶即可），answer 按 mid 分桶。
  streamBuffer.push(kind === "answer" ? "answer" : "thinking", mid, text);
}

// 事件应用（常驻事件流与补发段共用同一条路径——补发重放的就是当初的事件流）。
// 事件类型见 backend/app.py 的 _run_round：回合边界 turn_start/turn_end 是
// 新增的，其余与旧的每轮流式输出一致。
function applyEvent(evt, seq) {
  if (seq != null) lastSeq = seq;
  const t = evt.type;
  if (t === "message_committed") {
    const answer = chatEl.querySelector(`[data-role="assistant"][data-mid="${CSS.escape(evt.stream_mid || "")}"]`);
    if (answer) { answer.dataset.mid = evt.mid; answer.dataset.persisted = "true"; }
    if (evt.mid) historyMids.add(evt.mid);
    return;
  }
  if (t === "turn_inputs_changed") { void ConversationInputsUI.refresh(); return; }
  if (t === "queue_changed") { void ServerQueueUI.refresh(); return; }
  if (t === "turn_start") {
    clearTimeout(ownTurnGraceTimer); ownTurnGraceTimer = null;  // 自己的回合起步了，宽限作废
    const submission = inFlight.get(evt.nonce);
    if (submission) submission.confirmed = true;
    const recovered = pendingQueue.find(entry => entry.nonce === evt.nonce && entry.owner === who);
    if (recovered) {
      pendingQueue.splice(pendingQueue.indexOf(recovered), 1);
      Outbox.remove(recovered).catch(() => {});
      renderQueueBar();
    }
    activeTurnMid = evt.user_mid || null;
    // 回合真起点确认：此刻起输入框的发消息=插入本回合（见 ConversationInputsUI.wanted）
    ConversationInputsUI.sync(true);
    if (evt.nonce && evt.nonce === myNonce && evt.user_mid) tagLastUntaggedUser(evt.user_mid);
    // 回合开始。本 tab 自己发的消息（nonce 相同）不重复画气泡——发起方在
    // send/dispatch 时已带缩略图画过；其他标签页/刷新后的页面靠事件里的
    // 原文补画（附件只带名字：图片 base64 不该进环形缓冲占容量）。
    // 另一种不补画的情况：输入消息已随回合开始提前落库、且刚加载的历史里
    // 已有它（user_mid 在 historyMids）——切会话回来的页面时间线已含这条
    // 输入，再画一次就重复了。
    const alreadyShown = evt.user_mid && (historyMids.has(evt.user_mid) ||
      [...chatEl.querySelectorAll('[data-role="user"]')].some(node => node.dataset.mid === evt.user_mid));
    if ((!evt.nonce || evt.nonce !== myNonce) && !alreadyShown) {
      userBubble(evt.input || "（仅附件）",
        (evt.atts || []).map(a => ({ kind: a.kind, name: a.name, preview: "" })),
        evt.user_mid, evt.skills || [],evt.references || []);
      scheduleRail();  // 补画的用户消息也要进导航条
    }
    if (evt.user_mid && evt.atts?.some(att => att.kind === "image")) void hydrateUserImage(evt.user_mid);
    // 回合级状态复位（原在 performSend 里；改为事件驱动后，刷新页面接上
    // 正在进行的回合也走同一套初始化）
    liveMsgs = new Map();
    liveBubble = null; traceEl = null; procBox = null; traceCurrent = "";
    // editBox 必须与 procBox 一同作废：它同样指向【上一回合】traceEl 里的
    // .edit-box。旧 traceEl 在回合结束后不从 DOM 移除（done 只摘 running、
    // 改 summary），所以 editBox.isConnected 仍为真——editBoxEl() 的
    // `if (editBox && editBox.isConnected) return editBox` 会把上一回合的修改区
    // 原样交回，本回合的 write_file/apply_patch 卡片全被 append 进上一回合的卡里，
    // 而本回合卡片空无一物（用户看到的"改动跑到别的块里"）。
    editBox = null;
    placeholderOpen = false; autoThinkOpen = false; userToggledTrace = false;
    userClosedGroups.clear();  // 新回合：分组的自动开合重新接管
    ProcGroups.userOpened?.clear();
    thinkStartedAt = 0;
    // ↑ 开合状态随回合重建作废（新卡、新开合语义）
    tracePhase = "正在理解问题…";  // 回合开场：模型还没吐任何内容时的友好占位
    metaEl = null; pendingCalls = [];
    thinkBox = null; thinkSeg = null; noteBox = null; curRoundNo = 0; roundNeedHead = true;
    subagentBox = null; subagentCards.clear();  // 子代理嵌套卡随回合重置
    window.DualBoard?.resetLive();
    liveTracker.reset();  // 工具记账随回合重置（与 blocksFromEvents 的 turn_start 行为一致）
    // 服务端回合起点喂给记账器：补发/切会话场景下 qStart 为 0，traceTick 的
    // traceStart() 退回 tracker.startedAt——没有这条，秒数基准会漂移闪跳。
    liveTracker.feed({ type: "turn_start", started_at: evt.started_at });
    permissionCards = new Map();  // 新回合的确认卡是新的请求：旧卡引用随时间线一起失效
    streamBuffer.discard();
    usageNow = null; curMid = null;
    // 计时起点：本 tab 自己发消息时不存在 evt.started_at（该字段是服务端给
    // 补发/多标签页路径用的），取当下；有则用服务端给的回合真起点。
    qStart = turnStartFromEvent(evt);
    clearInterval(metaTimer);
    metaTimer = setInterval(() => {
      if (metaEl && streaming) metaEl.textContent = metaText((Date.now() - traceStart()) / 1000, usageNow);
      if (traceEl && streaming) traceTick();  // 折叠条秒数实时跳动
    }, 100);
    setStreaming(true);
    loadSessions();  // 新任务/新标题此刻才在服务端落定，列表刷新
  } else if (t === "round") {
    flushStreamBuffers();  // 上一轮的增量先落进旧气泡，再开新一轮
    // 上一段正文（若有）是"过程性说明"：新轮次已开，证明它不是最终答案。
    // 降级进说明卡（所有轮次的说明共居一卡），思考窗内则开新一轮的分段。
    demoteLiveBubbleToTrace();
    tracePhase = "深度思考中…";  // 推理/正文还没来，先给个阶段占位
    thinkSeg = null;  // 新一轮：思考窗【只有一个】，窗内开新分段（标题随段）
    curRoundNo = evt.round || 0;
    roundNeedHead = true;  // 这轮若始终没有思考流（非思考模型），标题在工具行前补画
    curMid = evt.mid;  // 本轮回答段落的 mid：后续 delta/done 归并的键
  } else if (t === "reasoning_delta") {
    traceOpenForThinking();  // 【方案A】思考流阶段保持展开（首个正文增量才收回）
    // 整回合所有轮次的思考都流进同一个固定小窗：窗子高度恒定、内部滚动贴底，
    // 页面不随思考往下刷；轮次标题不再是时间线上的一行，降为窗内分段头。
    // 推理与回答是两个流：这里绝不带 mid（后端也不再发），否则同一 mid 会
    // 把推理归并进回答气泡——思考过程冒充正文正是要杜绝的那个 bug。
    if (!thinkBox) {
      // 【单窗】思考流与工具行共用同一个过程监视窗（procBoxEl）：思考是窗内
      // 的一个分段，工具行是窗内的条目，时序交错、共居一窗——这正是"过程收敛
      // 在一个框里滚"的终态。旧版思考单独开 .think-line、工具行平铺面板，
      // 长回合时过程内容铺满页面（用户截图指出的刷屏）。
      thinkBox = procBoxEl();  // 不走 appendTrace：思考流不算一步
    }
    if (!thinkSeg) {
      roundNeedHead = false;  // 这轮的思考来了：标题进窗内，时间线不用补
      if (!thinkStartedAt) thinkStartedAt = Date.now();
      const headText = `思考 · 第 ${curRoundNo || "?"} 轮`;
      // 快照窗里可能已有同一轮的思考段（切回时快照只存到当下，补发却从轮首
      // 重放整轮）：整段让位给补发的完整流，避免同轮思考出现"前缀段+全文段"。
      for (const h of thinkBox.querySelectorAll(".think-seg-head")) {
        if (h.textContent === headText) {
          if (h.nextElementSibling) h.nextElementSibling.remove();
          h.remove();
          break;
        }
      }
      const head = document.createElement("div");
      head.className = "think-seg-head";
      head.textContent = headText;
      thinkSeg = document.createElement("div");
      thinkSeg.className = "think-seg-body";
      const tb = ProcGroups.body(thinkBox, "think");   // 思考进「🧠 思考过程」分组
      tb.append(head, thinkSeg);
      ProcGroups.sync(thinkBox);
    }
    queueStreamDelta("think", null, evt.delta);
    // 【贴底右移】思考段长高多少，就把窗外层容器整体下移多少：即便窗内滚动
    // 因任何原因没跟上（渲染器路径的窗尺寸变化错过一帧），用户此刻读到的那
    // 一行也始终停在窗底部。基线由 pinBoxBottomAtView 自己记在 WeakMap 里。
    // 放在 delta 分支（思考流打字的每一条事件）而非下方节流的帧刷新里：每段
    // 思考的最终高度必须归零，拖后一帧就会在下一个工具行插入时欠账。
    pinBoxBottomAtView(thinkBox);
  } else if (t === "answer_delta") {
    if (thinkStartedAt) {
      ProcGroups.updateThink(thinkBox || procBox, {
        streaming: false,
        durationSec: (Date.now() - thinkStartedAt) / 1000,
        rounds: curRoundNo,
      });
    }
    tracePhase = "正在撰写回答…";
    queueStreamDelta("answer", evt.mid, evt.delta);
    // 【贴底右移】同思考流：说明卡长高多少就把外层下移多少，卡底（正在读的
    // 那一行）钉在视口原位。说明卡不限高，卡内没有可滚的余量，全靠这一步。
    if (noteBox) pinBoxBottomAtView(noteBox);
  } else if (t === "todo_update") {
    // 任务清单不再画进对话流：改为驱动右上角 📋 浮窗实时更新（后端同时已落库，
    // 重进会话走 loadTodos() 仍能看到）。
    const todos = Array.isArray(evt.todos) ? evt.todos : [];
    setSessionTodos(todos);
  } else if (t === "tool_call") {
    flushStreamBuffers();
    if (thinkStartedAt) {
      ProcGroups.updateThink(thinkBox || procBox, {
        streaming: false,
        durationSec: (Date.now() - thinkStartedAt) / 1000,
        rounds: curRoundNo,
      });
    }
    demoteLiveBubbleToTrace();
    // 这轮没有思考流（非思考模型/纯工具轮）：不再往时间线插一行"🧠 思考 · 第 N 轮"
    // ——那是截图里"两个思考栏"的第二个来源（第一个是折叠条 summary）。思考一律
    // 收敛进唯一的滚动窗；纯工具轮没有推理内容，就不该在时间线上凭空多一行标题。
    roundNeedHead = false;
    tracePhase = "";  // 阶段让位：接下来摘要行显示具体的工具名（"正在读取…"）
    // 记账交给共用追踪器（与回放同一套配对逻辑），DOM 侧只负责画这一行
    const act = liveTracker.feed(evt);
    if (act && act.kind === "tool_open") toolCallLine(act.tool.name, act.tool.arguments);
    else toolCallLine(evt.name, evt.arguments);  // 兜底：极端序列下仍画出来
    if (evt.name === "spawn_subagent") {
      // 新一次派出开始：子代理嵌套容器随调用行重建（上一批的卡已定格在原处）
      subagentBox = null;
      subagentCards.clear();
    }
  } else if (t === "tool_result") {
    const act = liveTracker.feed(evt);
    toolResultLine(evt.name, evt.result, act && act.kind === "tool_close" ? act.tool : null);
  } else if (t === "subagent") {
    // 子代理过程（嵌套 trace，协议 §4.3）：按 parent 挂进当前 spawn_subagent
    // 调用行下方的嵌套卡；不进平铺配对、不计步数（与回放/记账器同一口径）。
    applySubagentEvent(evt);
  } else if (t === "dual_board") {
    window.DualBoard?.updateLive(evt);
  } else if (t === "permission_request") {
    liveTracker.feed(evt);  // 记账（tool_wait），DOM 由 showPermissionCard 画
    showPermissionCard(evt);
  } else if (t === "usage") {
    usageNow = evt;   // 供上下文气泡与统计行使用
    statUsage = evt;
    if (evt.timing) statTiming = evt.timing;  // 进行中的计时快照（done 时会用更全的覆盖）
    updateCtxChip();
    updateStatBar();
    if (metaEl) metaEl.textContent = metaText(evt.elapsed_s, usageNow);
  } else if (t === "done") {
    flushStreamBuffers(); // Preserve same-frame reasoning before the authoritative answer is finalized.
    streamBuffer.discard();  // 完整回答直接覆盖：丢弃未刷增量，防止 rAF 晚到追加旧文本
    const b = ensureLiveMsg(evt.mid);
    b.el.classList.remove("streaming");
    // done.answer 是权威正文，但只在它"确有内容"时才覆盖气泡：
    // 为空（模型本轮只产出推理）或与本轮已收到的增量不符时整体覆盖，会把
    // 推理文字或空白写进正文区——思考过程属于「执行过程」面板，不是回答。
    const authoritative = typeof evt.answer === "string" ? evt.answer : "";
    // 定稿即把纯文本气泡升级为 Markdown 渲染：流式期间用 textContent 快刷，
    // 只有此刻（内容已冻结）才做一次解析重建——既保住打字机性能，又让最终
    // 答案带上标题/列表/代码块的骨架。下面三处赋值统一走 renderIntoBubble。
    if (!authoritative) {
      // 正文为空：保留已流出的增量（若有），一条都没有则不留空白气泡
      b.text = b.text || "";
      if (!b.text) { b.el.remove(); pruneNoteBox(); }  // 气泡曾住说明卡：别留空卡
      else finalizeAnswer(b.el, b.text, evt.mid);
    } else if (authoritative === b.text) {
      finalizeAnswer(b.el, b.text, evt.mid);  // 与增量一致：照常定稿
    } else if (b.text && !authoritative.includes(b.text)) {
      // 服务端正文与已渲染增量对不上（疑似推理混入/乱序）：保留用户已看到的
      // 流式内容，不整体覆盖，并留一行提示便于排查
      finalizeAnswer(b.el, b.text, evt.mid);
      const warn = document.createElement("div");
      warn.className = "meta";
      warn.textContent = "（本轮回答与流式内容不一致，已保留流式版本）";
      chatEl.appendChild(warn);
    } else {
      b.text = authoritative;
      finalizeAnswer(b.el, authoritative, evt.mid);
    }
    clearInterval(metaTimer);
    // 防御性空值保护：正常路径下上一行 ensureLiveMsg() 已保证 metaEl 非空
    // （见其内部 !metaEl 时新建），此处几乎不会命中。但反例存在——若将来
    // ensureLiveMsg 的建 metaEl 分支被改/被提前 return 绕过，这里就是裸的
    // TypeError，会连带跳过其后的「摘 running / 折叠过程卡 / 刷新列表」，
    // 表现为过程卡秒数永不停走。保留空值兜底的成本近乎为零。
    if (!metaEl) {
      metaEl = document.createElement("div");
      metaEl.className = "meta";
      (traceEl || chatEl).appendChild(metaEl);
    }
    metaEl.textContent = metaText(evt.elapsed_s, evt.usage);
    if (evt.usage) { statUsage = evt.usage; }
    if (evt.timing) { statTiming = evt.timing; }  // 回合权威汇总（模型/工具用时、TTFT、TPS）
    updateStatBar();
    if (evt.mid) historyMids.add(evt.mid);  // 已在屏上：防后续补发重复渲染
    if (traceEl) {
      if (thinkStartedAt) {
        ProcGroups.updateThink(thinkBox || procBox, {
          streaming: false,
          durationSec: (Date.now() - thinkStartedAt) / 1000,
          rounds: curRoundNo,
        });
      }
      if (procBox) ProcGroups.closeTools(procBox);
      // 做完任务自动折叠：正文回归"只要答案"；点折叠条仍可回看全过程
      traceEl.open = false;
      resetPinMeters();   // 收起面板：钉底基线随布局作废
      autoThinkOpen = false;  // 【方案A】思考期自动展开的标记随收尾清掉
      // 摘掉 running：渲染器路径的秒数计时器（render_blocks）见此标记即自停，
      // 快照卡与实时卡共用这一收尾；本 tab 的 metaTimer 已在上面 clearInterval。
      traceEl.classList.remove("running");
      const st = liveTracker.state();
      traceEl.querySelector("summary").textContent =
        `已工作 ${fmtElapsed(evt.elapsed_s)} · ${st ? st.steps : 0} 步`;
    }
    // 兜底：同回合若因竞态残留了带 .running 的快照卡，一并收尾摘掉 running，防止秒数空跑
    if (activeTurnMid) {
      const escTurn = CSS.escape(activeTurnMid);
      for (const d of chatEl.querySelectorAll(`details.trace.running[data-turn-mid="${escTurn}"], details.trace.running[data-livetrace="${escTurn}"]`)) {
        d.classList.remove("running");
        d.open = false;
      }
    }
    scrollBottom();  // 回答完成：贴底用户直接看到答案，上滑用户不受打扰
    loadSessions();  // 任务时间/排序刷新
  } else if (t === "compacted") {
    // 回答结束后的自动压缩（不产生回答流）：补一张分隔卡片并刷新容量显示。
    // 到达顺序在 done 之后——回答气泡已定稿，卡片插在对话流末尾即正确位置。
    chatEl.appendChild(compactCard(evt.summary));
    scrollBottom();
    usageNow = { prompt_tokens: evt.prompt_tokens, context_tokens: evt.prompt_tokens,
                 context: evt.context, cache_hit_rate: null };
    updateCtxChip();
    toast("早期对话已压缩为摘要，上下文占用已下降");
  } else if (t === "turn_phase") {
    executionPhase = evt.phase === "finished" ? "" : evt.phase;
    refreshConversationHeader();
    TurnChecksUI.phase(evt);
  } else if (t === "check_update") {
    TurnChecksUI.update(evt);
  } else if (t === "turn_changes") {
    // 本回合改了哪些文件（后端 snapshot.diff，turn_end 之前到达）。
    // 统一记入当前会话的「文件变更」浮动胶囊，对话流内不再重复插入「本回合改动」折叠条。
    window.ComposerDockUI?.addTurnChange(currentSession, { stat: evt.stat || "", diff: evt.diff || "" });
    if (!TurnChecksUI.has(evt.user_mid) && evt.verification) {
      chatEl.appendChild(blocksRenderer.renderBlock({
        kind: "checks",
        verification: evt.verification,
      }));
      scrollBottom();
    }
  } else if (t === "turn_end") {
    window.DualBoard?.finalizeLive();
    // 回合结束（服务端已落盘）：驱动排队队列推进的唯一信号——原来靠 POST
    // 收尾推进，现在 POST 立即返回，队列只能跟着回合生命周期走
    if (evt.user_mid) { historyMids.add(evt.user_mid); historyCompletedMids.add(evt.user_mid); }
    // 本 tab 自己发消息时画的气泡当时还没有 mid（服务端此刻才落定）：回填锚点，
    // 否则这条用户消息在导航条里永远缺席（其他标签页/刷新路径在 turn_start 已带上）
    if (evt.user_mid) tagLastUntaggedUser(evt.user_mid);
    refreshUserIndex();  // 本轮提问此刻才落库：导航条补上这一条
    // 公共半边（计时器 / 流式态 / nonce / 队列推进）走与异常收尾【同一份】
    // 动作清单（queue_state.endRound），两边各写一份正是"排队卡死"的根因。
    applyRoundEndActions(endRound(refreshTurnState(), "normal"));
    // 本会话就在前台跑完：用户亲眼看到了结果，立即标记已读——否则服务端刚置的
    // 未读标记会让它在任务列表上亮起绿/红点（"你不在时才提醒"的语义下不该亮）。
    markSessionSeen(currentSession);
    if (roundErrored) {
      roundErrored = false;  // 出错通知已随 error 事件发过，不重复
    } else {
      notifyDesktop("回合完成", "本任务的回答已结束");
    }
  } else if (t === "history_truncated") {
    // 某个标签页回退编辑删掉了一段历史：重拉时间线。本 tab 自己的回退在
    // send() 流程里已重拉过，事件重放到达时 3 秒内跳过，避免二次重拉竞态。
    if (Date.now() - lastTruncateAt > 3000 && !streaming && currentSession) {
      const keep = currentSession;
      currentSession = null;
      switchSession(keep);
    }
  } else if (t === "history_renumbered") {
    // 服务端 ord 间隔耗尽兜底：整会话重编号过，before_ord 游标指向的旧序号
    // 在新序号空间里落在哪完全随机——继续翻页会漏条目或重复。重拉整个时间线
    // （绕过 switchSession 的同 id 早退）。罕见事件，整页重建的开销可接受。
    toast("历史序号已重排，正在刷新时间线");
    const keep = currentSession;
    currentSession = null;
    switchSession(keep);
  } else if (t === "doc_created") {
    // agent 生成了一份文档：刷新列表、展开右侧面板并打开新文档
    onDocCreated(evt.name);
  } else if (t === "browser_state") {
    onBrowserState(evt);
  } else if (t === "browser_shot") {
    // Old replay events must not recreate the retired screenshot gallery.
    void refreshBrowserState();
  } else if (t === "session_title") {
    // 首轮结束后服务端用 AI 总结出了更好的任务名（后台线程，可能在本回合
    // turn_end 之后几十秒才到）。就地更新列表那一行，不必等 8 秒轮询——
    // 但只在本页还没手动改过这个名字时更新，避免覆盖用户刚起的名字。
    if (evt.session_id) onSessionTitle(evt.session_id, evt.title);
  } else if (t === "session_deleted") {
    // 其他标签页删掉了这个任务：收摊回到新建态
    closeEvents();
    discardSessionQueue(currentSession);
    renderQueueBar();
    currentSession = null;
    resetStreamState();
    chatEl.innerHTML = "";
    welcome();
    railItems = [];
    rebuildRail();  // 会话已清空：导航条收起
    closeDocsPanel();  // 会话没了，文档抽屉一并收起
    loadSessions();
    toast("该任务已在其他窗口被删除", "error");
  } else if (t === "api_retry") {
    // API 请求瞬态失败正在退避重试：收起状态下摘要行直接可见（对标 ZCode
    // 的 apiRetry 徽标）——"正在重试(2/3)"，等待不再像卡死。重试结束后的
    // 下一轮 round/tool_call 会改写 tracePhase，无需专门复位。
    ensureTrace();
    tracePhase = `API 请求重试中（第 ${evt.attempt}/${evt.max_attempts} 次，${evt.wait}s 后）`;
    traceTick();
  } else if (t === "error") {
    flushStreamBuffers();  // 已生成的部分内容留在气泡里，再显示错误
    retireLiveBubble();
    if (traceEl) {
      traceEl.open = false;  // 出错同样收起过程；点开可排查卡在哪一步
      resetPinMeters();      // 同 done：收起后钉底基线作废
      autoThinkOpen = false;  // 【方案A】同 done：自动展开标记随收尾清掉
      traceEl.classList.remove("running");  // 摘标记：渲染器计时器据此自停（同 done 分支）
      traceEl.querySelector("summary").textContent =
        `已工作 ${fmtElapsed((Date.now() - traceStart()) / 1000)} · 出错`;
    }
    const eb = bubble("assistant error", evt.message);
    // 结构化错误（errorAttribution.retryable 语义）：余额/限流/网络类错误
    // 渲染"重试"按钮——充值后一键重发，不再要用户翻出上一条消息重打一遍。
    if (evt.retryable && lastSent && lastSent.text) {
      const btn = document.createElement("button");
      btn.className = "retry-btn";
      btn.textContent = "重试上一条";
      btn.addEventListener("click", () => {
        btn.disabled = true;
        btn.textContent = "已重发";
        retryLast();
      });
      eb.appendChild(document.createElement("div"));
      eb.lastChild.appendChild(btn);
    }
    roundErrored = true;
    notifyDesktop("回合出错", summarize(evt.message, 80));
    // 生成中状态不在这里复位：turn_end 紧随 error 事件到达，由它统一收尾
  } else if (t === "intent_status") {
    if (evt.session_id && evt.session_id === currentSession) {
      window.IntentGuardUI?.setSession(currentSession);
    }
    window.IntentGuardUI?.onEvent(evt);
    if (evt.running === false) {
      window.EvolutionUI?.refresh(false);
    }
  } else {
    // 认不出的类型：不静默吞掉。后端加了新事件而前端没跟上时，此前是
    // 完全无声（不报错、不打日志、界面上什么都不发生）——排查时只能靠猜。
    // 这里留一条线索：控制台可见但不弹窗、不影响渲染。caught_up/resync 在
    // onSSEEvent 里已被提前分流，不会走到这儿。
    console.debug("[event] 未处理的事件类型:", t, evt);
  }
}

// 重试上一条：与 send() 同一条路径（重画用户气泡 + performSend）。排队中
// 则进队列；不手动清输入框——输入框在出错时早已是空的。
function retryLast() {
  if (!lastSent || workspacePending || lastSent.owner !== who || lastSent.sessionId !== currentSession) return;
  if (streaming) { queueMessage(lastSent.text, lastSent.payloadAtts, lastSent.skills || [], lastSent.references || []); return; }
  userBubble(lastSent.text, lastSent.outAtts, null, lastSent.skills || [], lastSent.references || []);
  performSend({ text: lastSent.text, payloadAtts: lastSent.payloadAtts, skills: lastSent.skills || [], references: lastSent.references || [] });
}

// 生成期间「发送」变身「停止」：点它请求服务端掐断当前生成。
// 按钮复位不在点击处——等 SSE 流送来 done/error 后，在 send() 的 finally 里。
function syncMidTurnButtons() {
  const steerBtn = $("send-steer");
  const queueBtn = $("send-queue");
  if (!steerBtn || !queueBtn) return;
  const hasText = !!(inputEl && inputEl.value.trim().length > 0);
  const show = !!(streaming && hasText && !currentSessionArchived);
  steerBtn.classList.toggle("hidden", !show);
  queueBtn.classList.toggle("hidden", !show);
  if (!show) return;
  const def = window.ConversationInputsUI?.defaultMode?.() || "queue";
  steerBtn.innerHTML = def === "steer" ? '⚡ 插话 <span class="mid-kbd">↵</span>' : '⚡ 插话 <span class="mid-kbd">⌥↵</span>';
  queueBtn.innerHTML = def === "steer" ? '↑ 排队 <span class="mid-kbd">⌥↵</span>' : '↑ 排队 <span class="mid-kbd">↵</span>';
}
window.syncMidTurnButtons = syncMidTurnButtons;

function setStreaming(on) {
  streaming = on;
  // 进入流式时把「最近事件时刻」重置为现在：否则上一回合结束到本回合开始之间的
  // 空闲时间会立刻被算成本回合的静默，一进流式就误报「仍在等待」。
  if (on) noteEventActivity();
  syncStallTimer();   // 流式期间每秒刷新状态条；结束时停，避免空闲空转
  window.ConversationInputsUI?.sync(on);
  const btn = $("send");
  // 生成中保持可点（此时点 = 停止）；但归档会话例外——只读态不允许被流式
  // 状态变化解锁（真实 bug：归档任务里点停止/回合结束，发送按钮被这里重新点亮）
  btn.disabled = !on && (currentSessionArchived || chatLoading || workspacePending);
  document.querySelector(".composer").dataset.streaming = String(on);
  btn.textContent = on ? "■ 停止" : "发送";
  if (!on && inputEl) inputEl.placeholder = "输入问题或任务，Enter 发送（Shift+Enter 换行）";
  syncMidTurnButtons();
  btn.classList.toggle("stop", on);
  // placeholder 不能无条件重置：归档会话锁定时显示"已归档（只读）"提示，
  // 之前回合结束/手动停止走这里会把提示覆盖回普通文案，用户误以为还能发
  inputEl.placeholder = currentSessionArchived
    ? "该任务已归档（只读），恢复后可继续对话"
    : on
      ? "继续输入以排队后续修改"
      : "输入问题或任务，Enter 发送（Shift+Enter 换行）";
  applyPlaceholder?.(); refreshConversationHeader();
  // 任务清单跟随任务状态：生成中自动展开常驻（清单随 todo_update 实时刷新）。
  if (on) {
    todoAutoOpened = true;
    const left = sessionTodos.filter((t) => t.status !== "done").length;
    // 只在「还有未完成项」时自动展开：清单已全部完成的，后续回合不再打扰
    // （用户反馈：完成后每发一条消息都重新弹出是骚扰；想看就点 chip 手动打开）
    if (left > 0 && sessionTodos.length && $("todo-pop").classList.contains("hidden")
        && !$("todo-pop").dataset.userClosed && !$("todo-pop").classList.contains("hosted")) {
      positionTodoPop();
      $("todo-pop").classList.remove("hidden");
    }
  }
  // 浮窗状态条跟随运行状态刷新（"运行中…" ↔ 静止不显示）
  if (sessionTodos.length) renderTodoPop();
}

// 离开当前会话视图（切换任务/新建任务/登出）时复位流式渲染状态。
// 这些都是全局单例，而回合结束信号（turn_end）只从事件流到达——旧会话的流
// 已随 closeEvents 断开，不复位的话 streaming 永远为 true：新会话里发消息
// 会被静默排队且永不派发，停止按钮也把停止请求发给错误的会话。
// 回合真身不丢：切回旧会话时由历史分页 + 补发定性（finishBoot）重建。
function resetStreamState() {
  executionPhase = "";
  window.TurnChecksUI?.reset();
  closeMessageSkill();
  connectionState = "idle";
  chatLoading = false;
  document.querySelector(".composer").dataset.loading = "false";
  chatEl.setAttribute("aria-busy", "false");
  activeTurnMid = null;
  ConversationInputsUI.sync(false);  // 视图离开：不再指向任何回合 → 发消息=下一条
  clearInterval(metaTimer);
  todoAutoOpened = false;              // 新会话/新视图重新允许"任务中自动展开"
  todoDoneAnnounced = false;           // 完成展示边沿随会话一起作废
  clearTimeout(todoDoneTimer);
  $("todo-pop").classList.remove("stay-open");
  // 注意：不能 delete userClosed！这是用户"手动关掉、别再自动弹"的意愿，
  // 切会话清掉它的话，SSE 补发 todo_update（此时 caught_up 置 streaming=true）
  // 会重新满足自动展开条件 → 每次切进有清单的会话浮窗都自己弹开（真实 bug）。
  // 意愿周期 = 一个回合：新回合发送时在 send() 里重置。
  if (!$("todo-pop").classList.contains("hosted")) $("todo-pop").classList.add("hidden");
  clearTimeout(ownTurnGraceTimer); ownTurnGraceTimer = null;
  setStreaming(false);
  myNonce = null;
  liveBubble = null; metaEl = null;
  thinkBox = null; thinkSeg = null; noteBox = null; curRoundNo = 0; roundNeedHead = true;
  procBox = null;  // 过程监视窗引用随会话作废（窗子元素挂在旧 traceEl 上）
  editBox = null;  // 修改区同理：它挂在同一个旧 traceEl 上，不清会串进下个会话
  traceEl = null;
  traceCurrent = ""; traceLast = ""; traceLastAt = 0; tracePhase = "";
  liveTracker?.reset();  // 工具步数记账随会话复位，防止切会话后新任务继承旧的 "N 步"
  liveMsgs = new Map(); pendingCalls = [];
  permissionCards = new Map();
  streamBuffer.discard();
  curMid = null; usageNow = null;
  qStart = 0;  // 计时起点随会话一起作废：否则切回来的新回合会接着上一个会话的时间数
  resetStatBar();  // 统计数字随会话作废（随后由回放/refreshCtx 回填）
  // 回退编辑态随会话一起作废：换任务后 banner 还挂着会把新消息发进错误的语境
  editTarget = null;
  const eb = $("edit-banner");
  if (eb) eb.classList.add("hidden");
}

// ---------- 桌面通知（边沿触发） ----------
// 语义沿用 ZCode useTaskNotifications：事实以事件流为准，只在【状态变化边沿】
// 且页面不在前台时发系统通知——切去干别的，长任务跑完/出错/等确认不用回来刷。
// 默认关（🔔 手动开，一次性授权）；Notification 不可用（老浏览器/拒绝授权）
// 时静默退化为无通知，绝不打扰。
const NOTIFY_KEY = "notify_desktop";
let notifyOn = localStorage.getItem(NOTIFY_KEY) === "1";

function renderBell() {
  const chip = $("bell-chip");
  chip.innerHTML = (typeof Icons !== "undefined" && Icons.svg) ? Icons.svg(notifyOn ? "bell" : "bell-off") : (notifyOn ? "🔔" : "🔕");
  chip.title = notifyOn ? "桌面通知：开（仅页面在后台时提醒）" : "桌面通知：关";
}

function toggleNotify() {
  notifyOn = !notifyOn;
  localStorage.setItem(NOTIFY_KEY, notifyOn ? "1" : "0");
  if (notifyOn && "Notification" in window && Notification.permission === "default") {
    Notification.requestPermission();
  }
  renderBell();
  toast(notifyOn ? "桌面通知已开启（仅页面在后台时提醒）" : "桌面通知已关闭");
}

function notifyDesktop(title, body) {
  if (!notifyOn || document.visibilityState === "visible") return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    new Notification(title, { body: body || "", tag: "turn-" + (currentSession || "new") });
  } catch { /* 构造失败不致命 */ }
}

// 刚刚发出回合的时刻。发送按钮是"发送/停止"双角色，靠 streaming 分流
// （见 bind("send")），而 performSend 一进来就同步 setStreaming(true)——
// 于是首帧还没画完、按钮看着仍是"发送"时，双击的第二次点击已经落进
// stopGeneration，把刚发出的回合立刻掐掉（真实踩过：双击发送 → 消息发出去
// 又被自己停掉，表现为"发了但没回答"）。
// 这里给"刚发出"一个极短的冷却窗：窗内的点击视作同一次发送的抖动，忽略。
// 取 300ms：短于人有意识双击停止所需的时间，又长于任何真实双击的间隔。
let lastSendAt = 0;
const SEND_DEBOUNCE_MS = 300;

function sendOnCooldown() {
  return Date.now() - lastSendAt < SEND_DEBOUNCE_MS;
}

async function stopGeneration() {
  // 刚发出就来的"停止"多半是双击抖动，不是用户真想停。真正的停止发生在
  // 回合跑起来之后（几百 ms 起步），所以这个窗口不会挡住正常操作。
  //
  // 但被吞掉的点击不能完全无反馈：万一用户真是"刚发出就想撤回"（比如发错
  // 会话、发错内容），按钮停在"发送/停止"外观毫无变化，用户会以为点空了、
  // 反复点。这里给一句轻提示，让他知道这次点击被识别了、只是刚发出去还
  // 来不及停，并提示再点一次即可（下一击已在窗口外）。
  if (sendOnCooldown()) {
    toast("刚发出，稍等一下再点停止", "info");
    return;
  }
  // 按钮文案说清"在等什么"：模型请求/权限等待/轮间检查点都在毫秒级退出，
  // 还停不下来通常是有个工具在跑（npm install、长测试、浏览器导航）。
  // 从正在跑的工具行里取名字，用户就知道停止不是没生效，而是在等它收尾。
  // 正在跑的工具：liveTracker 的记账是权威（补发/刷新后 DOM 不一定有对应行）
  const st = liveTracker.state();
  const running = st ? [...st.items].reverse().find(
    (it) => it.kind === "tool" && it.status === "running") : null;
  const toolName = running ? (running.name || "") : "";
  $("send").textContent = toolName ? `停止中（等待 ${toolName}）…` : "停止中…";
  try {
    await api("/api/chat/stop", { method: "POST", body: JSON.stringify({ session_id: currentSession }) });
  } catch (e) {
    // 停止指令没送到（比如服务刚重启）：不必处理，断流后 finally 会复位按钮
  }
}

// ---------- 发送与排队 ----------
// 生成期间再发消息：默认【排队】（当前回答完成后自动接着发），
// 队列条挂在输入框上方（不进会话流），每条可「⬆ 立即」（停止当前生成、
// 马上执行这一条）/「✏ 编辑」/「🗑 删除」。
let pendingQueue = [];  // {text, payloadAtts, sessionId, immediate}
let lastSent = null;    // 本 tab 最近一次成功发出的 {text, payloadAtts, outAtts}：出错重试用
let roundErrored = false;  // 本回合是否发过 error 事件：turn_end 的通知去重

// 回合状态机（queue_state.js，纯函数 + 单测）。浏览器里它挂在全局
// CodingAgentQueueState 上（UMD，同 blocks.js / render_blocks.js 的写法）；
// Node 单测走 require。这里显式取一次并解构，避免每处都写长前缀。
const { createTurnState, decideSend, nextDispatch, endRound } = window.CodingAgentQueueState;
const turnState = createTurnState();

function refreshTurnState() {
  turnState.streaming = streaming;
  turnState.pendingQueue = pendingQueue;
  turnState.nonce = myNonce;
  return turnState;
}

// ---------------------------------------------------------------------------
// 旧版队列按任务导入；新记录按用户和 nonce 单独保存在 IndexedDB。
const QUEUE_KEY = (sid) => `pending_queue_${sid}`;
function outgoingItem(text, payloadAtts, skills) {
  return {text, payloadAtts, skills, owner: who, sessionId: currentSession,
    expectedWorkspace: currentSession ? confirmedWorkspace : undefined,
    chosenPath: currentSession ? undefined : pendingProjectPath,
    nonce: crypto.randomUUID?.() || Date.now().toString(16) + Math.random().toString(16).slice(2),
    created: Date.now(), state: "queued", references: ConversationInputsUI.selection(),
    ...ConversationInputsUI.delivery()};
}

async function discardSessionQueue(sid) {
  const owner = who;
  pendingQueue = pendingQueue.filter(it => it.sessionId !== sid);
  try {
    for (const item of await Outbox.list(owner)) {
      if (item.sessionId === sid) await Outbox.remove(item);
    }
  } catch (e) { toast("无法清理待发消息：" + e.message); }
}

async function restoreQueue(sid) {
  const owner = who, view = sessionViewVersion;
  const key = sid && QUEUE_KEY(sid);
  try {
    if (key && localStorage.getItem(key)) {
      const legacy = JSON.parse(localStorage.getItem(key));
      for (const [index, entry] of legacy.entries()) {
        await Outbox.put({...entry, owner, sessionId: sid, nonce: "legacy-" + sid + "-" + index,
          state: "queued", created: index});
      }
      localStorage.removeItem(key);
    }
    const records = await Outbox.list(owner);
    if (owner !== who || view !== sessionViewVersion || sid !== currentSession) return;
    for (const entry of records.sort((a,b) => a.created - b.created)) {
      if (entry.sessionId !== sid || inFlight.has(entry.nonce) ||
          pendingQueue.some(item => item.nonce === entry.nonce)) continue;
      if (entry.state === "sending") entry.state = "uncertain";
      if (entry.state === "uncertain") {
        let receipt;
        try { receipt = await api(entry.delivery === "steer" ? `/api/sessions/${encodeURIComponent(sid)}/inputs?nonce=${encodeURIComponent(entry.nonce)}` : "/api/submissions?nonce=" + encodeURIComponent(entry.nonce)); }
        catch { /* Keep the original request available while offline. */ }
        if (owner !== who || view !== sessionViewVersion || sid !== currentSession) return;
        if (receipt?.accepted) {
          if (sid) { await Outbox.remove(entry); continue; }
          entry.receivedSession = receipt.session_id;
        }
      }
      if (owner !== who || view !== sessionViewVersion || sid !== currentSession) return;
      pendingQueue.push(entry);
    }
    renderQueueBar();
    void ServerQueueUI.refresh();
  } catch (e) { toast("无法读取本地待发消息：" + e.message); }
}

// /compact：手动触发上下文压缩。压缩成功后服务端会推 compacted 事件——
// 分隔卡片、容量徽章、提示 toast 都由那条事件的既有处理完成，这里只在
// "没压成"时给原因（压成了再 toast 会和事件处理里的重复）。
async function runManualCompact() {
  if (!currentSession) { toast("先选择一个任务再执行 /compact", "error"); return; }
  if (streaming) { toast("回合进行中，等回答结束再压缩"); return; }
  try {
    const r = await api(`/api/sessions/${currentSession}/compact`,
                        { method: "POST", body: "{}" });
    if (!r.compacted) toast(r.reason || "没有需要压缩的内容");
  } catch (e) {
    toast("/compact 失败：" + e.message, "error");
  }
}



let savingMessage = false;
const inFlight = new Map();

async function send(overrideMode = null) {
  if (savingMessage) return;
  if (!currentSession && streaming) { toast("正在创建任务，可以先写下一条"); return; }
  if (workspacePending) { toast("请先确认工作目录"); return; }
  if (chatLoading) { toast("对话正在加载，请稍后发送", "info"); return; }
  if (currentSessionArchived) return;  // 归档任务只读：兜底拦截（正常情况下输入框已禁用）
  const text = inputEl.value.trim();
  if (!text && !attachments.length) return;
  const delivery = ConversationInputsUI.delivery(overrideMode);
  const asSupplement = delivery.delivery === "steer" && !editTarget
    && delivery.targetMid === activeTurnMid;
  if (text === "/compact") {  // 斜杠命令：手动压缩，不作为消息发送
    inputEl.value = "";
    runManualCompact();
    return;
  }
  if (attachments.some(a => a.pending && !a.uploaded)) {  // 大附件还在分块上传：等完成
    toast("附件还在上传中，请等进度走完再发送");
    return;
  }
  if (attachments.some(a => a.reading)) {  // 小附件还在读文件：等下一拍
    toast("附件还在读取中，请稍候一秒再发送");
    return;
  }
  // 已分块上传的大附件：只带 name（不带 data），服务端已落盘；
  // 文件夹引用：只带 path，agent 直接读本机目录；
  // 小附件：沿用内联 data，由服务端落盘。
  if (editTarget && pendingQueue.length) { toast("有排队消息待处理，请先清理再发送回退编辑"); return; }
  if (window.SkillUI && !SkillUI.readyToSend()) return;
  const selectedSkills = window.SkillUI ? SkillUI.selection() : [];
  const payloadAtts = attachments.map(a => a.kind === "folder"
    ? { kind: a.kind, name: a.name, path: a.path, data: "" }
    : a.uploaded
      ? { kind: a.kind, name: a.name, mime: a.mime, data: "" }
      : { kind: a.kind, name: a.name, mime: a.mime, data: a.data });
  const outAtts = attachments.map(a => ({ kind: a.kind, name: a.name, path: a.path, preview: a.preview }));
  const item = outgoingItem(text, payloadAtts, selectedSkills);
  item.delivery = delivery.delivery;
  item.targetMid = delivery.targetMid;
  if (item.delivery === "steer" && !asSupplement) {  // 带附件/回退编辑：退回普通的下一条
    item.delivery = "queue";
    item.targetMid = null;
  }
  if (!editTarget) {
    const view = sessionViewVersion;
    savingMessage = true;
    try { await Outbox.put(item); }
    catch (err) { toast("无法保存待发消息，草稿已保留：" + err.message); return; }
    finally { savingMessage = false; }
    if (view !== sessionViewVersion) {
      // Navigation already saved the original draft. Cancel staging before dispatch.
      await Outbox.remove(item);
      return;
    }
    if (inputEl.value.trim() !== text || attachments.length !== payloadAtts.length) {
      await Outbox.remove(item);
      toast("草稿有变更，请确认后再发送");
      return;
    }
  }
  inputEl.value = "";
  syncMidTurnButtons();
  if (window.SkillUI && item.delivery !== "steer") SkillUI.afterSend();
  ConversationInputsUI.clear();
  attachments = [];              // 附件必须先清再存草稿：saveDraft 会把托盘快照
  renderAttachTray();            // 写回会话槽，若带着刚发出的附件存，它们会留在
                                 // __new__ 槽里，之后开任何新会话都会被恢复出来
  drafts_api?.cancelPendingSave();   // 已发出：取消待写的防抖存盘（方法在 drafts.js，防抖句柄在它的闭包里）
  saveDraft?.(currentSession);     // 并立即清掉该会话草稿（此刻输入框/托盘已空 → 删除）

  if (item.delivery === "steer") {
    toast("✓ 插话已追加，等待当前工具完成后注入");
    pendingQueue.push(item); renderQueueBar(); dispatchNextQueued();
    return;
  }
  if (streaming) toast("✓ 已加入待执行队列，本轮结束后自动执行");

  if (editTarget) {
    // 回退编辑的发送：先截断（服务端删该轮及其后），重拉时间线，再走常规发送。
    // 队列里有积压时拒绝——那些消息的语境随回退一起失效，自动清掉太越权。
    const target = editTarget;
    editTarget = null;
    $("edit-banner").classList.add("hidden");
    const sid0 = currentSession;
    (async () => {
      try {
        await api(`/api/sessions/${sid0}/truncate`,
                  { method: "POST", body: JSON.stringify({ mid: target.mid }) });
        lastTruncateAt = Date.now();
        currentSession = null;        // 绕过 switchSession 的同 id 早退：全量重拉
        await switchSession(sid0);    // 被回退的段从时间线消失 + 重开事件流
        userBubble(text, outAtts, null, selectedSkills);    // 新的一轮：自己画气泡（turn_start 是自己的 nonce，不重复画）
        performSend({ text, payloadAtts, skills: selectedSkills, sessionId: sid0 });
      } catch (err) {
        toast("回退失败：" + err.message);
        inputEl.value = text;         // 字还给用户，别丢
      }
    })();
    return;
  }
  // 该直接发还是该排队：判据交给 queue_state.decideSend（纯函数，有单测）。
  //
  // 关键点（真实 bug）：判据必须是【该会话队列是否为空】，不是"此刻是否在
  // 流式输出"。断线/重启后 streaming 已被复位成 false，但队列里可能还压着
  // 消息；只判 streaming 会让新消息【插队】到积压消息前面，而积压消息永远
  // 卡住。这条规则的单测见 queue_state.test.mjs 的 decideSend 用例组。
  if (decideSend(refreshTurnState(), currentSession).action === "queue") {
    if (currentSession) { pendingQueue.push(item); renderQueueBar(); dispatchNextQueued(); return; }
    // 排队：只显示输入框上方的队列条，正式气泡等派发执行时再渲染（否则会出现两条重复消息）
    pendingQueue.push(item);
    renderQueueBar();
    // 队列里有货但当前没在跑（上面的断线场景）：立刻推一次，别等下一个 turn_end
    // ——那个信号可能永远不会再来，队列会一直干等。
    dispatchNextQueued();
    return;
  }
  userBubble(text, outAtts, null, selectedSkills, item.references);
  performSend(item);
  pendingProjectPath = null;
}

async function queueMessage(text, payloadAtts, skills = [], references = []) {
  const item = outgoingItem(text, payloadAtts, skills);
  item.references = references;
  item.delivery = "queue";
  item.targetMid = null;
  try { await Outbox.put(item); }
  catch (e) { toast("无法保存待发消息：" + e.message); return; }
  if (item.owner !== who) return;
  pendingQueue.push(item);
  renderQueueBar();
  dispatchNextQueued();
}

async function acceptQueued(item) {
  if (inFlight.has(item.nonce)) return;
  inFlight.set(item.nonce, item);
  const owner = who;
  try {
    item.state = "sending";
    renderQueueBar();
    await Outbox.put(item);
    let accepted = false;
    if (item.checkReceipt) {
      const receipt = await api(item.delivery === "steer" ? `/api/sessions/${encodeURIComponent(item.sessionId)}/inputs?nonce=${encodeURIComponent(item.nonce)}` : "/api/submissions?nonce=" + encodeURIComponent(item.nonce));
      accepted = receipt.accepted;
    }
    if (!accepted) {
      if (item.delivery !== "steer") await ServerQueueUI.ensureAvailable(item.sessionId);
      await api(`/api/sessions/${encodeURIComponent(item.sessionId)}/${item.delivery === "steer" ? "inputs" : "messages"}`, {method:"POST", body:JSON.stringify({
        message:item.text, nonce:item.nonce, attachments:item.payloadAtts,
        skills:item.delivery === "steer" ? undefined : item.skills || [],
        user_mid:item.delivery === "steer" ? item.targetMid : undefined,
        references:item.references?.length ? item.references : undefined, expected_workspace:item.expectedWorkspace
      })});
    }
    await Outbox.remove(item);
    if (owner !== who) return;
    pendingQueue = pendingQueue.filter(entry => entry.nonce !== item.nonce);
    renderQueueBar(); void ServerQueueUI.refresh(); void ConversationInputsUI.refresh();
  } catch(error) {
    if (item.confirmed) {
      await Outbox.remove(item).catch(() => {});
      if (owner === who) { pendingQueue = pendingQueue.filter(entry => entry.nonce !== item.nonce); renderQueueBar(); }
      return;
    }
    item.state = error.status >= 400 && error.status < 500 ? "failed" : "uncertain";
    item.error = error.message;
    await Outbox.put(item).catch(() => {});
    if (owner === who && !pendingQueue.some(entry => entry.nonce === item.nonce)) pendingQueue.push(item);
    if (owner === who) { renderQueueBar(); toast("排队未确认：" + error.message); }
  } finally {
    inFlight.delete(item.nonce);
    if (owner === who) queueMicrotask(dispatchNextQueued);
  }
}

// 排队消息条：渲染在输入框上方（composer 内），不进会话消息流——正式气泡
// 等派发执行时再画。每次全量重画：增删/切会话后状态简单可靠，也免去卡片
// DOM 跟随会话流被清空后留下悬空引用的问题。只画属于当前会话的条目，
// 其他会话的排队消息保持静默（派发时同样有 sessionId 守卫）。
function renderQueueBar() {
  void ServerQueueUI.refresh();
  const bar = $("queue-bar");
  if (!bar) return;
  bar.innerHTML = "";
  const visible = pendingQueue.filter(it => it.sessionId === currentSession);
  bar.classList.toggle("hidden", !visible.length);
  for (const item of visible) {
    const row = document.createElement("div");
    row.className = "queue-item";
    row.title = item.text || "（仅附件）";  // 单行省略后的全文提示
    const handle = document.createElement("span");
    handle.className = "q-drag";
    handle.innerHTML = ico("grip-vertical");
    row.appendChild(handle);
    const t = document.createElement("div");
    t.className = "q-text";
    t.textContent = (item.skills?.length ? "技能 " + item.skills.map(s => s.name || s.id).join("、") + " · " : "") + (item.text || "（仅附件）");
    if (item.delivery === "steer") t.textContent = "补充当前任务 · " + t.textContent;
    if (item.expectedWorkspace !== undefined && item.expectedWorkspace !== confirmedWorkspace) {
      t.textContent = "项目已变更，切回原项目或编辑后发送 · " + t.textContent;
      row.title = item.expectedWorkspace;
    }
    if (item.state === "failed" || item.state === "uncertain") {
      t.textContent = (item.state === "uncertain" ? "待确认" : "发送失败") + " · " + t.textContent;
      row.title = item.error || row.title;
    }
    row.appendChild(t);
    for (const a of item.payloadAtts) {
      if (a.kind !== "image") continue;
      const im = document.createElement("img");
      im.className = "q-thumb";
      im.src = `data:${a.mime};base64,${a.data}`;
      row.appendChild(im);
    }
    const actions = document.createElement("div");
    actions.className = "queue-actions";
    const mk = (label, title, fn, cls) => {
      const b = document.createElement("button");
      b.textContent = label;
      if (title) b.title = title;
      b.className = "q-btn" + (cls ? " " + cls : "");
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
      actions.appendChild(b);
    };
    if (item.state === "sending") {
      t.textContent = "正在提交排队 · " + (item.text || "（仅附件）");
      row.appendChild(actions); bar.appendChild(row); continue;
    }
    if (item.receivedSession) {
      t.textContent = "已接收 · " + (item.text || "附件");
      mk("查看任务", "打开已创建的任务", async () => {
        await Outbox.remove(item);
        pendingQueue = pendingQueue.filter(entry => entry !== item);
        await switchSession(item.receivedSession);
      });
      row.appendChild(actions);
      bar.appendChild(row);
      continue;
    }
    if (item.state === "failed" || item.state === "uncertain") {
      mk("重试", "用原消息标识核对并重试", () => {
        if (item.expectedWorkspace !== undefined && item.expectedWorkspace !== confirmedWorkspace && item.state !== "uncertain") {
          toast("请切回原项目或编辑消息"); return;
        }
        item.checkReceipt = item.state === "uncertain";
        item.state = "queued";
        dispatchNextQueued();
        renderQueueBar();
      });
    } else mk("立即", "优先执行这一条", async () => {
      item.immediate = true;
      const i = pendingQueue.indexOf(item);
      item.created = Math.min(...pendingQueue.map(entry => entry.created)) - 1;
      if (i > 0) { pendingQueue.splice(i, 1); pendingQueue.unshift(item); }
      await Outbox.put(item);
      renderQueueBar();
      if (streaming) stopGeneration();
      else dispatchNextQueued();
    }, "q-immediate");
    mk(item.delivery === "steer" ? "作为下一项编辑" : "编辑", item.delivery === "steer" ? "保留原文，改为下一项任务" : "编辑", async () => {
      if (inputEl.value || attachments.length) { toast("请先处理输入框里的草稿"); return; }
      if (item.state === "uncertain") { toast("请先重试以确认原消息是否已接收"); return; }
      pendingQueue.splice(pendingQueue.indexOf(item), 1);
      renderQueueBar();
      inputEl.value = item.text;
      ConversationInputsUI.fromItem(item);
      if (window.SkillUI) SkillUI.setSelection(item.skills || []);
      for (const a of item.payloadAtts) {
        attachments.push({ kind: a.kind, name: a.name, mime: a.mime, data: a.data, path: a.path,
                           uploaded: a.kind !== "folder" && !a.data && !!a.name,
                           preview: a.kind === "image" ? `data:${a.mime};base64,${a.data}` : "" });
      }
      renderAttachTray();
      if (!currentSession) { pendingProjectPath = item.chosenPath || null; loadWorkspace(); }
      saveDraft?.(currentSession);
      await Outbox.remove(item);
      inputEl.focus();
      dispatchNextQueued();
    });
    mk("删除", "删除这条排队消息", async () => {
      await Outbox.remove(item);
      const index = pendingQueue.indexOf(item);
      if (index >= 0) pendingQueue.splice(index, 1);
      renderQueueBar();
      dispatchNextQueued();
    });
    row.appendChild(actions);
    bar.appendChild(row);
  }
}

function dispatchNextQueued() {
  if (workspacePending || chatLoading || currentSessionArchived || bootBuffer !== null) return;
  if (currentSession) {
    const item = pendingQueue.find(it => it.sessionId === currentSession);
    if (item && item.state === "queued" && !inFlight.has(item.nonce) && (item.checkReceipt || item.expectedWorkspace === undefined || item.expectedWorkspace === confirmedWorkspace)) void acceptQueued(item);
    return;
  }
  // 派发判据交给 queue_state.nextDispatch（纯函数，有单测）：没在生成、
  // 队首恰好属于当前会话才发。队首属于别的会话时【不跳过】——跳过会破坏
  // FIFO，也会把消息渲染进错误的对话视图（见该函数注释与单测）。
  const state = refreshTurnState();
  const d = nextDispatch({...state, pendingQueue: pendingQueue.filter(it => it.sessionId === currentSession)}, currentSession);
  if (!d.ready) return;
  const item = d.item;
  if (item.state && item.state !== "queued") return;
  if (!item.checkReceipt && item.expectedWorkspace !== undefined && item.expectedWorkspace !== confirmedWorkspace) return;
  pendingQueue.splice(pendingQueue.indexOf(item), 1);
  renderQueueBar();   // 队列条上的卡片退场，换成正式的已发送气泡
  const outAtts = item.payloadAtts.map(a => ({
    kind: a.kind, name: a.name,
    preview: a.kind === "image" ? `data:${a.mime};base64,${a.data}` : "",
  }));
  userBubble(item.text, outAtts, null, item.skills || []);  // buildUserBubble 内部走 msgImage：可点放大
  performSend(item);
}

async function performSend(item) {
  if (!item.owner) item = {...outgoingItem(item.text, item.payloadAtts, item.skills || []), ...item};
  inFlight.set(item.nonce, item);
  lastSent = {...item, outAtts: item.payloadAtts.map(a => ({...a,
    preview: a.kind === "image" ? `data:${a.mime};base64,${a.data}` : ""}))};
  const sendViewVersion = sessionViewVersion, sendSession = currentSession, sendToken = authToken;
  const isSendView = () => sessionViewVersion === sendViewVersion && currentSession === sendSession && authToken === sendToken;
  // 命令接口：POST 立即返回，过程事件走常驻事件流。「生成中」状态在这里
  // 乐观置位（防连点双发——turn_start 事件到达前有一小段窗口），回合的真
  // 正结束由事件流的 turn_end 驱动（那里统一复位并推进队列）。
  // 新回合 = 新的意愿周期：用户上一回合的手动关闭意愿到此为止，重新允许自动弹。
  delete $("todo-pop").dataset.userClosed;
  // 新回合重置"全部完成已展示"边沿：本回合若又跑出新清单并做完，允许再展示一次
  todoDoneAnnounced = false;
  clearTimeout(todoDoneTimer);
  setStreaming(true);
  lastSendAt = Date.now();   // 起冷却窗：挡住紧随其后的抖动点击变成"停止"
  // 【即时反馈】回合真起点此刻还不知道（turn_start 要等 POST 返回 + 事件流送达，
  // 后端还要先抢到会话锁——上一回合收尾/冷启动时这里能空白好几秒，用户以为
  // "没反应"）。这里先乐观地画一张占位过程卡："正在思考…" + 本地计时起跳，
  // 让用户点了发送立刻有视觉回执。turn_start 到达后走 ensureTrace() 原地接管
  // 这张卡（找到 traceEl 直接复用，不会出现两张卡），秒数基准也会校正成服务端
  // 的真实起点。失败回滚时 resetStreamState() 会清掉它。
  // A new optimistic turn must not reopen or append into the previous turn's card.
  activeTurnMid = null;
  if (traceEl && !traceEl.classList.contains("running")) {
    traceEl = null; procBox = null; editBox = null; noteBox = null;
    thinkBox = null; thinkSeg = null; liveBubble = null; metaEl = null;
    liveMsgs = new Map(); liveTracker.reset(); qStart = 0;
  }
  qStart = qStart || Date.now();
  if (!traceEl) {
    tracePhase = "正在思考…";  // 占位阶段文案：turn_start 到达后会校正为"正在理解问题…"
    ensureTrace();
    // 占位卡默认展开：此刻还没有任何内容，展开让用户看到"正在思考…"的明确回执。
    // 【方案A v2】placeholderOpen 标记"这次展开是为了即时反馈"：首个思考流到达
    // 后由 traceOpenForThinking() 无缝转入"工作期展开"（不再闪收），此后思考/
    // 工具/中间正文段全程保持展开，done/出错收尾才统一收起。用户手动点过折叠
    // 条则一切自动让位。
    traceEl.open = true;
    placeholderOpen = true;
  }
  traceTick();
  // 回令：服务端会在 turn_start 里原样带回，本 tab 据此不重复画自己的气泡。
  myNonce = item.nonce;
  const target = item.sessionId ?? currentSession;
  // 绑定目录只发生在【创建任务】的那次请求（创建即绑定，原子）：选目录挂起
  // 流程带 chosenPath；项目组头「＋」新建的带 pendingProjectPath。
  // 关键防线：已有会话的追问【绝不】带 workspace——pendingProjectPath 可能在
  // "新任务预选了项目但没发消息、又切进已有会话"时残留，追问带上它会被后端
  // 以"已存在的任务不支持随消息改绑目录"拒绝，消息发不出去（真实踩过的坑）。
  const creating = !target;
  const bindPath = creating
    ? (item.chosenPath || null)
    : null;
  pendingProjectPath = null;
  const body = JSON.stringify({
    message: item.text,
    nonce: item.nonce,
    attachments: item.payloadAtts,
    skills: item.skills || [],
    references:item.references?.length ? item.references : undefined,
    // 创建即绑定项目（原子——回合启动前落库）
    workspace: (creating && bindPath) || undefined,
    expected_workspace: creating ? undefined : (item.expectedWorkspace ?? confirmedWorkspace),
    ...(window.CliEngines ? window.CliEngines.getSubmitParams() : {}),
  });
  try {
    item.state = "sending";
    await Outbox.put(item);
    const data = await api(target ? `/api/sessions/${encodeURIComponent(target)}/messages` : "/api/sessions",
      {method: "POST", body});
    if (!data.session_id) throw new Error("未收到任务回执");
    await Outbox.remove(item);
    if (data.replayed && isSendView()) {
      if (data.interrupted) toast("服务重启时执行中断，请检查项目后再决定是否重新执行");
      await switchSession(data.session_id, true);
      return;
    }
    if (!target) {
      if (!isSendView()) { if (authToken === sendToken) loadSessions(); return; }
      currentSession = data.session_id;
      rememberSession(currentSession);   // 新会话实体化：刷新后回到这个任务
      if (lastSent?.nonce === item.nonce) lastSent.sessionId = currentSession;
      if (window.SkillUI) SkillUI.adoptSession(currentSession);
      if (window.CliEngines) CliEngines.adoptSession(currentSession);
      localStorage.removeItem(`draft_${DRAFT_NEW}`);  // 新任务已实体化：清掉 __new__ 草稿位
      openEvents(currentSession);  // 立刻接事件流：turn_start 可能已在缓冲里等着补发
      loadWorkspace();             // 新任务按用户默认解析了自己的工作区，工具栏对齐
      loadAttachments();           // 新任务的附件计数（刚发送的附件此时已落盘）
      // 新任务时在下拉里选过权限模式：建会话后写入（按工作区记忆）
      if (permMode !== "confirm") {
        api(`/api/sessions/${encodeURIComponent(currentSession)}/perm_mode`,
          { method: "POST", body: JSON.stringify({ mode: permMode }) }).catch(() => {});
      }
    }
    if (sessionViewVersion !== sendViewVersion || authToken !== sendToken) return;
    // 附件落盘发生在后端组装消息时，这里补刷一次计数（新建/追问都适用）
    if (item.payloadAtts && item.payloadAtts.some(a => a.kind !== "image")) loadAttachments();
  } catch (e) {
    if (item.confirmed) {
      await Outbox.remove(item).catch(() => {});
      return;
    }
    item.state = e.status >= 400 && e.status < 500 ? "failed" : "uncertain";
    item.error = e.message;
    await Outbox.put(item).catch(() => {});
    if (who === item.owner && !pendingQueue.some(entry => entry.nonce === item.nonce)) pendingQueue.unshift(item);
    if (isSendView() && myNonce === item.nonce && !activeTurnMid) {
      traceEl?.remove();
      const optimistic = [...chatEl.querySelectorAll('[data-role="user"]')].at(-1);
      if (optimistic && !optimistic.dataset.mid) (optimistic.closest(".msg-group") || optimistic).remove();
      resetStreamState();
      toast(item.error);
    }
    renderQueueBar();
  } finally {
    inFlight.delete(item.nonce);
  }
}

// A skill snapshot never expands a message or changes scrollTop.
bind("message-skill-close", "click", () => closeMessageSkill(true));
bind("message-skill-retry", "click", () => messageSkillRetry?.());
bind("message-skill-copy", "click", async () => {
  const request = messageSkillRequest;
  const copied = await (copyText ? copyText(messageSkillBody) : false);
  if (request === messageSkillRequest) $("message-skill-status").textContent = copied ? "已复制指令" : "复制失败，请选择文字后复制";
});
$("message-skill-popover").addEventListener("toggle", e => {
  if (e.newState === "closed" && !$("message-skill-popover").matches(":popover-open")) closeMessageSkill();
});
chatEl.addEventListener("scroll", () => { if (messageSkillTrigger) closeMessageSkill(); }, {passive:true});
window.addEventListener("resize", positionMessageSkill);

// ---------- 事件绑定 ----------
// bind 带防崩保护：某个元素缺失（比如浏览器缓存了旧页面）只报一条 console 错误，
// 不再中断后面的绑定——否则一个 null 就能让所有按钮集体失灵。
function bind(id, event, fn) {
  const el = $(id);
  if (!el) {
    console.error(`[app.js] 页面上没有 #${id}，很可能是缓存了旧页面，请强制刷新（Cmd+Shift+R）`);
    return;
  }
  el.addEventListener(event, fn);
}

// 输入法（IME）组合态标记：中文拼音/日文假名等未上屏时，Enter 应交给输入法
// 选定候选词，绝不能触发发送。Safari 某些版本在 keydown 里 isComposing 不可靠，
// 所以额外用 compositionstart/end 维护一个标记兜底。
let imeComposing = false;
bind("input", "compositionstart", () => { imeComposing = true; });
bind("input", "compositionend", () => { imeComposing = false; });
bind("input", "input", () => { syncMidTurnButtons(); });
bind("input", "keydown", (e) => {
  // e.isComposing 是标准属性；keyCode 229 是组合态下部分浏览器的兜底信号
  if (e.isComposing || imeComposing || e.keyCode === 229) return;
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    const override = (streaming && e.altKey) ? window.ConversationInputsUI?.altMode?.() : null;
    send(override);
  }
});
bind("send-steer", "click", () => send("steer"));
bind("send-queue", "click", () => send("queue"));
bind("todo-chip", "click", toggleTodoPop);
bind("todo-close", "click", () => {
  $("todo-pop").classList.add("hidden");
  $("todo-pop").classList.remove("stay-open");
  // 记录"用户手动关闭"：streaming 期间不再自动弹开（解除常驻）
  $("todo-pop").dataset.userClosed = "1";
});
// 注意：todo-pop 的"stay-open 常驻 + 点空白豁免"已按用户要求移除——
// 现在与 ctx/git/attach 等浮窗同一逻辑：点击浮窗外任意位置即关闭（全局 click 处理）。
bind("attach-btn", "click", () => $("file-input").click());
bind("file-input", "change", onFilesChosen);
bind("folder-btn", "click", () => openFolderPicker());
bind("input", "paste", onPaste);
bindDragAndDrop(document.querySelector(".composer"));
bind("send", "click", () => (streaming ? stopGeneration() : send()));
bind("new-task", "click", () => newTask());  // 顶栏"新任务"：不预绑项目（组头「＋」才带项目）
bind("model-chip", "click", toggleModelPop);
bind("manage-models", "click", openProvModal);
bind("prov-add", "click", addProv);
bind("prov-usage", "click", showUsageView);
bind("usage-range", "change", loadUsage);
bind("prov-close", "click", () => $("prov-modal").classList.add("hidden"));
bind("p-save", "click", saveProv);
bind("p-test", "click", testProv);
bind("p-delete", "click", deleteProv);
bind("ws-pick", "click", openPicker);
bind("docs-chip", "click", toggleDocsPanel);
// 记忆面板已收进右侧栏标签（SidePane.toggleHosted("memory")），工具栏不再重复放入口
bind("memory-close", "click", closeMemoryPanel);
bind("mp-new", "click", () => openMemoryEditor(null));
bind("mp-save", "click", saveMemoryEntry);
bind("mp-cancel", "click", hideMemoryEditor);
for (const t of document.querySelectorAll(".mp-tab")) {
  t.onclick = () => {
    if (t.dataset.layer === "project" && !MemoryView.projectLayerAvailable(currentSession)) {
      // 仍允许切换以看到提示文案，只是列表会是"没有工作区"
    }
    switchMemoryLayer(t.dataset.layer);
  };
}
// 编辑器里 Ctrl/Cmd+Enter 保存（编辑长正文时不必去够按钮）
$("mp-content").addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); saveMemoryEntry(); }
});
bind("attach-chip", "click", toggleAttachPop);
bind("attach-close", "click", () => $("attach-pop").classList.add("hidden"));
bind("docs-close", "click", closeDocsPanel);
bind("docs-toggle", "click", toggleDocsList);
bind("docs-copy", "click", copyCurrentDoc);
bind("docs-download", "click", downloadCurrentDoc);
// 浏览器栏：chip 点开/收起，✕ 关闭。与文档栏共用 --docs-w，二者互斥。
bind("bell-chip", "click", toggleNotify);
bind("edit-cancel", "click", cancelEdit);
renderBell();
bind("back-bottom", "click", () => {
  stickBottom = true;
  snapping = true;
  updateBackBottom();
  chatEl.scrollTo({ top: chatEl.scrollHeight, behavior: "smooth" });
});
bind("browser-chip", "click", toggleBrowserPanel);
bind("browser-close", "click", closeBrowserPanel);
bind("m-cancel", "click", closePicker);
bind("m-close", "click", closePicker);
// 点遮罩空白处关闭（只在点到遮罩本身时，点弹窗内部不关）
bind("modal", "click", (e) => { if (e.target === $("modal")) closePicker(); });
// Esc 关闭：弹窗或任一浮动菜单打开时响应，避免影响输入框等其他键盘行为
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("modal").classList.contains("hidden")) { closePicker(); return; }
  for (const id of ["user-pop", "model-pop", "git-branch-pop", "git-pop", "attach-pop", "perm-pop", "ctx-pop", "archive-pop"]) {
    const el = $(id);
    if (el && !el.classList.contains("hidden") && !el.classList.contains("hosted")) {
      el.classList.add("hidden");
      if (id === "git-pop") {
        $("git-branch-pop")?.classList.add("hidden");
        $("git-chip")?.classList.remove("is-active");
      }
      if (id === "attach-pop") {
        $("attach-chip")?.classList.remove("is-active");
      }
    }
  }
});
// 「不绑定项目」：清掉预绑的项目（chip 回到"选择项目"），新任务将落进"其他"组；
// 之后再想绑定，点工具栏项目 chip 选一次即可
bind("m-skip", "click", () => {
  closePicker();
  if (currentSession) return;
  setWsLabel("");
  window.SkillUI?.startProject(null);
  pendingProjectPath = null;
  wsCustom = false;
  renderWsChip();
});
bind("m-crumbs", "click", (e) => { const b = e.target.closest(".m-crumb"); if (b && b.dataset.path) void navTo(b.dataset.path); });
bind("m-up", "click", () => mParent && navTo(mParent));
bind("m-home", "click", () => navTo(mHome || undefined));
bind("m-choose", "click", chooseWorkspace);
// harness 状态条：点段弹对应详情卡（互斥，点另一段切走）
bind("stat-seg-ctx", "click", () => showCtxPop($("stat-seg-ctx")));
bind("perm-chip", "click", togglePermPop);
bind("user-btn", "click", toggleUserPop);
// 外观：浅色 / 深色 / 跟随系统（theme.js 负责持久化与 html[data-theme]，这里只同步选中态）
function renderThemeOptions() {
  const mode = window.Theme ? Theme.get() : "system";
  for (const btn of document.querySelectorAll(".up-theme-opt")) {
    const on = btn.dataset.themeMode === mode;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-checked", String(on));
  }
}
for (const btn of document.querySelectorAll(".up-theme-opt")) {
  btn.addEventListener("click", () => { if (window.Theme) Theme.set(btn.dataset.themeMode); renderThemeOptions(); });
}
renderThemeOptions();
bind("pop-logout", "click", logoutNow);
bind("up-manage", "click", () => {
  $("user-pop").classList.add("hidden");
  openProvModal();
});
bind("login-submit", "click", submitLogin);
bind("login-mode", "click", () => setLoginMode(loginMode === "login" ? "register" : "login"));
// IME 组合态下 Enter 归输入法选词，不做跳转/提交
bind("login-user", "keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter") $("login-pass").focus();
});
bind("login-pass", "keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter") submitLogin();
});
// ---------- 左下角用户设置面板 ----------
let lastCfg = null;  // loadConfig 缓存，供设置面板展示模型信息

function toggleUserPop() {
  const pop = $("user-pop");
  if (!pop.classList.contains("hidden")) { pop.classList.add("hidden"); return; }
  $("pop-name").textContent = who || "—";
  $("pop-avatar").textContent = (who || "牛").slice(0, 1);
  if (lastCfg) {
    if ($("up-model")) $("up-model").textContent = lastCfg.model || "—";
    if ($("up-provider")) $("up-provider").textContent = lastCfg.provider_name || "—";
    if ($("up-window")) $("up-window").textContent = fmtWan(lastCfg.context_window) + " tokens";
  }
  const rect = $("user-btn").getBoundingClientRect();
  pop.style.left = "10px";
  pop.style.bottom = (innerHeight - rect.top + 8) + "px";
  pop.classList.remove("hidden");
}

// 侧栏搜索过滤展开/收起 + 账户弹层「命令面板」入口
$("task-filter-toggle")?.addEventListener("click", () => {
  const wrap = $("task-filter-wrap");
  const inp = $("task-filter");
  if (!wrap || !inp) return;
  const willOpen = wrap.classList.contains("hidden");
  wrap.classList.toggle("hidden", !willOpen);
  $("task-filter-toggle").setAttribute("aria-expanded", String(willOpen));
  $("task-filter-toggle").classList.toggle("active", willOpen);
  if (willOpen) { inp.focus(); }
  else if (inp.value) { inp.value = ""; inp.dispatchEvent(new Event("input", { bubbles: true })); }
});
$("up-cmd")?.addEventListener("click", () => {
  $("user-pop")?.classList.add("hidden");
  $("cmd-palette-btn")?.click();
});

async function logoutNow() {
  try { await api("/api/auth/logout", { method: "POST" }); } catch { /* 掉线也继续本地登出 */ }
  $("user-pop").classList.add("hidden");
  showLogin();
}
document.addEventListener("click", (e) => {
  // 归档的行内「确认」按钮：点其他任何地方即取消（按钮消失）。
  // 确认按钮与所在行的点击各自 stopPropagation，不会走到这里。
  sessionList?.clearArchiveConfirm();   // 点了别处：收起行内归档确认
  // 点弹窗外空白处关闭浮动层
  for (const [pop, btn] of [["ctx-pop", "stat-seg-ctx"], ["stat-pop", "stat-seg-run"], ["tok-pop", "stat-seg-tok"], ["model-pop", "model-chip"], ["user-pop", "user-btn"], ["git-pop", "git-chip"], ["attach-pop", "attach-chip"], ["perm-pop", "perm-chip"], ["todo-pop", "todo-chip"]]) {
    const el = $(pop);
    if (!el || el.classList.contains("hosted")) continue;   // 已收编进侧栏：不随点外部关闭
    // git 的分支二级面板挂在外层（不在 git-pop 内）：点它不算点空白，否则
    // git 浮窗被关掉而分支面板还留着（真实踩过的坑）
    const inner = pop === "git-pop" ? e.target.closest?.("#git-branch-pop") : null;
    if (!el.classList.contains("hidden") && !el.contains(e.target) && !inner
        && !e.target.closest?.("#" + btn)) {
      el.classList.add("hidden");
      if (id === "git-pop") {
        $("git-branch-pop")?.classList.add("hidden");
        $("git-chip")?.classList.remove("is-active");
      }
      if (id === "attach-pop") {
        $("attach-chip")?.classList.remove("is-active");
      }
      if (pop === "ctx-pop") {
        // 环形徽章点空白关闭 = 解除钉住（否则 hover 移出逻辑以为还钉着）
        ctxPinned = false;
        $("ctx-chip")?.classList.remove("pinned");
      }
      if (pop === "todo-pop") {
        // todo 浮窗与其它浮窗同一逻辑：点空白即收起；等同 ✕ 手动关闭——
        // 本回合不再自动弹开（否则 streaming 中下一个 todo_update 又把它弹回来）
        el.classList.remove("stay-open");
        el.dataset.userClosed = "1";
      }
    }
  }
});

function addProv() {
  editingProvId = null;  // null = 新供应商，保存时后端生成 id
  showProvEditor();  // 若当前在用量页：先切回编辑器视图，否则表单填了也看不见
  renderProvList();
  $("p-name").value = "";
  $("p-url").value = "";
  $("p-format").value = "openai";
  $("p-win").value = 128000;
  $("p-key").value = "";
  $("p-key").placeholder = "输入 API Key";
  $("p-enabled").checked = true;
  $("p-test-result").textContent = "";
  $("p-delete").style.display = "none";
  editorModels = [{ name: "", context_window: 262144, enabled: true }];
  renderModelRows();
  $("p-name").focus();
}

// ---------- Git 提交记录浮窗 ----------
// 数据源是后端 /api/git/*（只读，不过权限闸门）；工作区由 session_id 决定，
// 所以浮窗看到的始终是"当前任务真正在操作的目录"。
// 交互：列表 ↔ 详情两级，同一个浮窗内切换（返回按钮回到列表）。
let gitWho = "all";        // 筛选：all | me | other
let gitOffset = 0;         // 已加载条数（向上翻页游标）
const GIT_PAGE = 30;
let gitLoading = false;

function gitQs(extra = {}) {
  const qs = new URLSearchParams();
  if (currentSession) qs.set("session_id", currentSession);
  for (const [k, v] of Object.entries(extra)) qs.set(k, v);
  return qs.toString();
}

// 浮窗 / 分支按钮背后的目录名（取路径末段），未绑定时为空串。
// 注意 wsCustom 只代表"当前视图是否已绑定项目"：新任务态选了项目但还没
// 发出首条消息时，会话尚未创建，后端仍会答 no_workspace——文案靠下面的
// pendingProjectPath 区分"还没建任务"和"真的没绑项目"。
function gitWsName() {
  if (!wsCustom) return "";
  const path = $("ws-pick") ? $("ws-pick").title : "";
  return (path || "").replace(/\/+$/, "").split("/").pop() || "";
}

// 未绑定项目时给可操作的引导（而不是干巴巴一句"没有绑定"）：新任务已预选
// 项目 → 让用户先把消息发出去；否则 → 提示点工具栏选目录。
function gitPickHint() {
  if (!wsCustom) return pendingProjectPath
    ? "项目已选好，发送第一条消息后即可查看提交记录"
    : "这个任务还没有绑定项目文件夹：点输入框下方工具栏的「工作区」选一个目录，再点这里就能看提交记录";
  return "";
}

// 浮窗在任务尚未创建时打开（工具栏预选了项目还没发消息）：此时没有
// session_id，后端无从解析工作区，列表注定是空的——直接显示引导。
function renderGitNoSession() {
  const pop = $("git-pop");
  if (pop) {
    pop.classList.add("is-empty");
    pop.style.height = "";
    positionGitPop();
  }
  $("git-body").innerHTML =
    `<div class="git-empty">${esc(gitPickHint() || "任务还没有创建，发送第一条消息后再查看提交记录")}</div>`;
}

// 把分支名写进右上角触发按钮。传空串 = 不是仓库/未绑定项目，按钮退回
// 只显示 "Git"，并去掉 warn 之外的状态。
let gitDirtyCount = 0;
function setGitDirtyState(dirty) {
  gitDirtyCount = Number(dirty) || 0;
  const dot = $("git-chip-dirty");
  if (dot) {
    dot.classList.toggle("hidden", gitDirtyCount <= 0);
    dot.title = gitDirtyCount > 0 ? `${gitDirtyCount} 处未提交改动` : "";
  }
  const dirtyEl = $("git-dirty");
  if (dirtyEl) {
    dirtyEl.textContent = gitDirtyCount > 0 ? `${gitDirtyCount} 处未提交改动 ›` : "";
    dirtyEl.classList.toggle("has-dirty", gitDirtyCount > 0);
  }
}

function setGitChipBranch(branch) {
  const el = $("git-chip-branch");
  if (!el) return;
  // 标签只写"目录名 @ 分支"：此前只写分支名，多个项目都在 main 上时根本
  // 看不出这个按钮说的是哪个仓库；长目录名在 CSS 里截断（.git-chip-branch）。
  const wsName = branch ? gitWsName() : "";
  el.textContent = branch ? (wsName ? `${wsName} @ ${branch}` : branch) : "Git";
  el.title = branch
    ? `当前项目文件夹：${$("ws-pick").title}（分支 ${branch}，点击查看提交记录）`
    : "查看当前项目文件夹的 Git 提交记录";
}

// 后台轻量刷新按钮上的分支名：不需要打开浮窗也能看到"我在哪个分支"。
// 只在已绑定项目时发请求；失败静默（不是仓库属正常状态，不该弹错）。
async function refreshGitChip() {
  const generation = workspaceGeneration, view = sessionViewVersion, project = pendingProjectPath;
  const isCurrent = () => generation === workspaceGeneration && view === sessionViewVersion && project === pendingProjectPath;
  if (!currentSession) {
    // 新任务态：会话未创建。预选了项目（组头「＋」/chip）时也立刻显示该项目
    // 的分支名——后端支持 workspace 直传（仅预览，不用等首条消息建会话）。
    const qs = new URLSearchParams();
    if (pendingProjectPath) qs.set("workspace", pendingProjectPath);
    if (!qs.toString()) {
      setGitChipBranch("");
      setGitDirtyState(0);
      $("git-chip").classList.remove("warn");
      return;
    }
    try {
      const d = await api("/api/git/summary?" + qs.toString());
      if (!isCurrent()) return;
      setGitChipBranch(d.ok ? d.branch : "");
      setGitDirtyState(d.ok ? d.dirty : 0);
      $("git-chip").classList.toggle("warn", !d.ok);
    } catch (e) {
      if (!isCurrent()) return;
      setGitChipBranch("");
      setGitDirtyState(0);
    }
    return;
  }
  try {
    const d = await api("/api/git/summary?" + gitQs());
    if (!isCurrent()) return;
    setGitChipBranch(d.ok ? d.branch : "");
    setGitDirtyState(d.ok ? d.dirty : 0);
    $("git-chip").classList.toggle("warn", !d.ok);
  } catch (e) {
    if (!isCurrent()) return;
    setGitChipBranch("");
    setGitDirtyState(0);
  }
}

function toggleGitPop() {
  const pop = $("git-pop");
  const chip = $("git-chip");
  if (!pop.classList.contains("hidden")) {
    pop.classList.add("hidden");
    $("git-branch-pop").classList.add("hidden");
    if (chip) chip.classList.remove("is-active");
    return;
  }
  $("attach-pop")?.classList.add("hidden");
  $("attach-chip")?.classList.remove("is-active");
  pop.classList.remove("is-detail", "is-empty");
  restoreGitSize();
  pop.classList.remove("hidden");
  positionGitPop();
  if (chip) chip.classList.add("is-active");
  gitWho = "all";
  syncGitFilter();
  gitOffset = 0;
  if (!currentSession) { renderGitNoSession(); return; }
  loadGitList(true);
}

// 通用顶栏浮窗智能锚定：紧贴触发按钮正下方，严格限定在主区范围内（不压左侧边栏、不压顶栏底线）
function positionAnchoredPop(pop, btn, defaultW) {
  if (!pop || !btn) return;
  if (pop.classList.contains("hosted")) return;
  const rect = btn.getBoundingClientRect();
  const mainEl = document.querySelector("main.main");
  const minLeft = mainEl ? Math.max(12, Math.round(mainEl.getBoundingClientRect().left) + 12) : 12;
  const maxW = Math.max(320, innerWidth - minLeft - 16);
  const curW = parseInt(pop.style.width, 10) || defaultW;
  const w = Math.min(curW, maxW);
  pop.style.width = w + "px";
  let left = Math.round(rect.left + rect.width / 2 - w / 2);
  left = Math.max(minLeft, Math.min(innerWidth - w - 16, left));
  pop.style.left = left + "px";
  pop.style.top = Math.round(rect.bottom + 8) + "px";
}

function positionGitPop() {
  const pop = $("git-pop"), btn = $("git-chip");
  if (!pop || !btn) return;
  const savedW = parseInt(localStorage.getItem(GIT_W_KEY) || "", 10);
  const fallbackW = pop.classList.contains("is-empty") ? 400
    : pop.classList.contains("is-detail") ? 660 : 540;
  const targetW = (!pop.classList.contains("is-empty") && Number.isFinite(savedW))
    ? clampGitW(savedW) : fallbackW;
  pop.style.width = targetW + "px";
  positionAnchoredPop(pop, btn, targetW);
}

function syncGitFilter() {
  for (const b of document.querySelectorAll(".git-fbtn")) {
    b.classList.toggle("active", b.dataset.who === gitWho);
  }
}

async function loadGitList(reset = false) {
  if (gitLoading) return;
  gitLoading = true;
  const body = $("git-body");
  if (reset) body.innerHTML = '<div class="git-loading">加载中…</div>';
  try {
    const qs = gitQs({ limit: GIT_PAGE, offset: gitOffset, author: gitWho });
    const data = await api("/api/git/log?" + qs);
    renderGitList(data, reset);
  } catch (e) {
    // 追加失败时不能把已有内容清空：只提示，保留用户已看到的列表
    if (reset) body.innerHTML = `<div class="git-empty">加载失败：${esc(e.message)}</div>`;
    else toast("加载更多失败：" + e.message);
  } finally {
    gitLoading = false;
  }
}

function renderGitList(data, reset) {
  const pop = $("git-pop");
  const body = $("git-body");
  const branchBtn = $("git-branch");
  const wasDetail = pop ? pop.classList.contains("is-detail") : false;
  if (pop) pop.classList.remove("is-detail");
  if (wasDetail) positionGitPop();
  branchBtn.textContent = (data.branch || "") + " ▾";
  branchBtn.classList.toggle("hidden", !data.ok || !data.branch);
  $("git-chip").classList.toggle("warn", !data.ok);
  const scope = $("git-scope");
  const wsPath = $("ws-pick") ? $("ws-pick").title : "";
  scope.innerHTML = data.ok && wsPath ? icoText("folder", wsPath) : "";
  scope.title = data.ok ? wsPath : "";
  setGitChipBranch(data.ok ? data.branch : "");
  const id = data.identity || {};
  $("git-identity").textContent = id.email ? `身份：${id.name || id.email}` : "";
  setGitDirtyState(data.dirty);

  if (!data.ok) {
    if (pop) {
      pop.classList.add("is-empty");
      pop.style.height = "";
      positionGitPop();
    }
    const hint = data.reason === "no_workspace" ? gitPickHint() : "";
    body.innerHTML = `<div class="git-empty">${esc(hint || data.error || "无法读取 Git 信息")}</div>`;
    return;
  }
  if (pop) {
    const wasEmpty = pop.classList.contains("is-empty");
    pop.classList.remove("is-empty");
    if (wasEmpty) { restoreGitSize(); positionGitPop(); }
  }
  const commits = data.commits || [];
  if (reset) body.innerHTML = "";
  if (!commits.length) {
    const tip = gitWho === "me" ? "没有你提交的记录"
              : gitWho === "other" ? "没有他人提交的记录"
              : "这个仓库还没有提交";
    body.innerHTML = `<div class="git-empty">${tip}</div>`;
    return;
  }
  const oldMore = body.querySelector(".git-more");
  if (oldMore) oldMore.remove();
  const frag = document.createDocumentFragment();
  for (const c of commits) frag.appendChild(gitRow(c));
  body.appendChild(frag);
  gitOffset += commits.length;
  if (commits.length >= GIT_PAGE) {
    const more = document.createElement("button");
    more.className = "git-more";
    more.textContent = "加载更多…";
    more.onclick = (e) => { e.stopPropagation(); loadGitList(false); };
    body.appendChild(more);
  }
}

function gitRow(c) {
  const row = document.createElement("button");
  row.className = "git-row";
  row.type = "button";

  const main = document.createElement("div");
  main.className = "git-row-main";

  // 第一行（主信息）：提交说明，一眼扫完
  const subj = document.createElement("div");
  subj.className = "git-row-subj";
  subj.textContent = c.subject || "(无提交信息)";

  // 第二行（元信息）：可复制短 Hash 徽章 · 作者 · 我 · +N -M · 相对时间
  const meta = document.createElement("div");
  meta.className = "git-row-l1";
  const hash = document.createElement("span");
  hash.className = "git-row-hash";
  hash.textContent = c.short;
  hash.title = "点击复制短 Hash";
  hash.onclick = (e) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(c.short || c.hash || "").catch(() => {});
    const orig = hash.textContent;
    hash.textContent = "已复制";
    setTimeout(() => { hash.textContent = orig; }, 900);
  };
  const author = document.createElement("span");
  author.className = "git-row-author";
  author.textContent = c.author;
  meta.append(hash, author);
  if (c.mine) {
    const mine = document.createElement("span");
    mine.className = "git-mine";
    mine.textContent = "我";
    meta.appendChild(mine);
  }
  if (c.added || c.removed) {
    const stat = document.createElement("span");
    stat.className = "git-row-stat";
    stat.innerHTML = `<span class="add">+${c.added}</span> <span class="del">−${c.removed}</span>`;
    meta.appendChild(stat);
  }
  const date = document.createElement("span");
  date.className = "git-row-date";
  date.textContent = gitTimeAgo(c.date);
  meta.appendChild(date);

  main.append(subj, meta);

  const chev = document.createElement("span");
  chev.className = "git-row-chev";
  chev.setAttribute("aria-hidden", "true");
  chev.textContent = "›";

  row.append(main, chev);
  row.onclick = (e) => { e.stopPropagation(); openGitDetail(c.hash); };
  return row;
}

async function openGitDetail(hash) {
  const pop = $("git-pop");
  const body = $("git-body");
  if (pop) {
    pop.classList.add("is-detail");
    positionGitPop();
  }
  body.innerHTML = '<div class="git-loading">加载提交详情…</div>';
  let data;
  try {
    data = await api("/api/git/show?" + gitQs({ hash }));
  } catch (e) {
    body.innerHTML = `<div class="git-empty">加载失败：${esc(e.message)}</div>`;
    return;
  }
  body.innerHTML = "";
  body.appendChild(gitDetailHead(data));
  if (data.subject) {
    const title = document.createElement("div");
    title.className = "git-detail-subj";
    title.textContent = data.subject;
    body.appendChild(title);
  }
  if (data.body) {
    const b = document.createElement("div");
    b.className = "git-detail-body";
    b.textContent = data.body;
    body.appendChild(b);
  }
  // merge 提交：git 默认不产出 patch，这里给出说明而不是留一片空白
  if (data.is_merge && !(data.files || []).length) {
    const n = document.createElement("div");
    n.className = "git-merge-note";
    n.textContent = `这是合并提交（${(data.parents || []).length} 个父提交）。git 无法自动选一侧对比，本次合并带来的改动请查看被合入的那条提交。`;
    body.appendChild(n);
  }
  for (const f of data.files || []) body.appendChild(gitFileBlock(f));
  if (data.files_truncated) {
    const m = document.createElement("div");
    m.className = "git-more-note";
    m.textContent = `（共 ${data.file_count} 个文件，仅显示前 ${(data.files || []).length} 个）`;
    body.appendChild(m);
  }
  body.scrollTop = 0;
}

function gitDetailHead(data) {
  const head = document.createElement("div");
  head.className = "git-detail-head";
  const back = document.createElement("button");
  back.className = "git-back";
  back.textContent = "← 返回";
  back.onclick = (e) => { e.stopPropagation(); gitOffset = 0; loadGitList(true); };
  const meta = document.createElement("span");
  meta.className = "git-detail-meta";
  meta.textContent = `${data.short} · ${data.author} · ${gitTimeAgo(data.date)}`;
  head.append(back, meta);
  return head;
}

// 单个文件的 diff 块：复用 .diff / .diff-line 样式，并从 hunk 头解析旧/新行号
function gitFileBlock(f) {
  const box = document.createElement("div");
  box.className = "git-file";
  const head = document.createElement("div");
  head.className = "git-file-head";
  if (f.status) {
    const badge = document.createElement("span");
    badge.className = "git-file-status";
    badge.textContent = f.status === "??" ? "U" : f.status.trim()[0] || "M";
    head.appendChild(badge);
  }
  const p = document.createElement("span");
  p.className = "path";
  p.textContent = f.path;
  const st = document.createElement("span");
  st.className = "stat";
  st.innerHTML = `<span class="add">+${f.added || 0}</span> <span class="del">−${f.removed || 0}</span>`;
  head.append(p, st);
  box.appendChild(head);

  const diff = document.createElement("div");
  diff.className = "diff";
  for (const h of f.hunks || []) {
    const hh = document.createElement("div");
    hh.className = "git-hunk-head";
    hh.textContent = h.header;
    diff.appendChild(hh);
    const m = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(h.header || "");
    let oldLn = m ? parseInt(m[1], 10) : null;
    let newLn = m ? parseInt(m[2], 10) : null;
    for (const ln of h.lines || []) {
      const row = document.createElement("div");
      row.className = "diff-line " + ln.t;
      const oSpan = document.createElement("span");
      oSpan.className = "diff-ln";
      const nSpan = document.createElement("span");
      nSpan.className = "diff-ln";
      if (oldLn !== null && newLn !== null) {
        if (ln.t === "del") { oSpan.textContent = String(oldLn++); }
        else if (ln.t === "add") { nSpan.textContent = String(newLn++); }
        else { oSpan.textContent = String(oldLn++); nSpan.textContent = String(newLn++); }
      }
      const mark = document.createElement("span");
      mark.className = "diff-sign";
      mark.textContent = ln.t === "add" ? "+" : ln.t === "del" ? "−" : " ";
      const txt = document.createElement("span");
      txt.className = "diff-text";
      txt.textContent = ln.text || " ";
      row.append(oSpan, nSpan, mark, txt);
      diff.appendChild(row);
    }
  }
  if (f.truncated) {
    const t = document.createElement("div");
    t.className = "git-more-note";
    t.textContent = "（该文件改动过大，仅显示前部分）";
    diff.appendChild(t);
  }
  box.appendChild(diff);
  return box;
}

// 解析 unified diff 文本为 hunk 数组（供工作区未提交改动查看器复用 gitFileBlock）
function parseUnifiedDiff(diffText) {
  const hunks = [];
  let cur = null;
  for (const raw of String(diffText || "").split("\n")) {
    if (raw.startsWith("@@ ")) {
      cur = { header: raw, lines: [] };
      hunks.push(cur);
    } else if (cur) {
      if (raw.startsWith("+") && !raw.startsWith("+++")) cur.lines.push({ t: "add", text: raw.slice(1) });
      else if (raw.startsWith("-") && !raw.startsWith("---")) cur.lines.push({ t: "del", text: raw.slice(1) });
      else if (raw.startsWith(" ")) cur.lines.push({ t: "ctx", text: raw.slice(1) });
    }
  }
  return hunks;
}

// 点击「N 处未提交改动」：切到工作区未提交变更详情视图（复用 /api/git/working + /api/git/file_diff）
async function openGitWorking() {
  const pop = $("git-pop");
  const body = $("git-body");
  if (!pop || !body) return;
  pop.classList.add("is-detail");
  positionGitPop();
  body.innerHTML = '<div class="git-loading">加载未提交改动…</div>';
  let data;
  try {
    data = await api("/api/git/working?" + gitQs());
  } catch (e) {
    body.innerHTML = `<div class="git-empty">加载失败：${esc(e.message)}</div>`;
    return;
  }
  body.innerHTML = "";
  const files = (data && data.files) || [];
  const totalAdd = files.reduce((s, f) => s + (f.added || 0), 0);
  const totalDel = files.reduce((s, f) => s + (f.removed || 0), 0);

  const head = document.createElement("div");
  head.className = "git-detail-head";
  const back = document.createElement("button");
  back.className = "git-back";
  back.type = "button";
  back.textContent = "← 返回";
  back.onclick = (e) => { e.stopPropagation(); gitOffset = 0; loadGitList(true); };
  const meta = document.createElement("span");
  meta.className = "git-detail-meta";
  meta.textContent = `工作区未提交改动 · ${files.length} 个文件`;
  const stat = document.createElement("span");
  stat.className = "git-row-stat";
  stat.style.marginLeft = "auto";
  if (totalAdd || totalDel) stat.innerHTML = `<span class="add">+${totalAdd}</span> <span class="del">−${totalDel}</span>`;
  head.append(back, meta, stat);
  body.appendChild(head);

  if (!files.length) {
    body.innerHTML += '<div class="git-empty">工作区干净，没有未提交改动</div>';
    return;
  }

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const card = document.createElement("div");
    card.className = "git-file";
    const fh = document.createElement("button");
    fh.type = "button";
    fh.className = "git-file-head git-working-toggle";
    const stTag = f.status === "??" ? "U" : (f.status || "M").trim()[0] || "M";
    fh.innerHTML = `<span class="git-file-status">${esc(stTag)}</span><span class="path">${esc(f.path)}</span><span class="stat"><span class="add">+${f.added || 0}</span> <span class="del">−${f.removed || 0}</span></span>`;
    const slot = document.createElement("div");
    slot.className = "git-working-slot";
    let loaded = false;
    async function toggleFileDiff(e) {
      if (e) e.stopPropagation();
      if (loaded) {
        slot.classList.toggle("hidden");
        return;
      }
      loaded = true;
      slot.innerHTML = '<div class="git-loading">加载差异…</div>';
      try {
        const res = await api("/api/git/file_diff?" + gitQs({ path: f.path }));
        if (res.binary) {
          slot.innerHTML = '<div class="git-more-note">（二进制文件，无法展示文本差异）</div>';
          return;
        }
        const hunks = parseUnifiedDiff(res.diff);
        if (!hunks.length) {
          slot.innerHTML = '<div class="git-more-note">（无行级文本差异）</div>';
          return;
        }
        const rendered = gitFileBlock({ path: f.path, added: f.added, removed: f.removed, hunks, truncated: res.truncated });
        slot.innerHTML = "";
        slot.appendChild(rendered.querySelector(".diff"));
      } catch (err) {
        loaded = false;
        slot.innerHTML = `<div class="git-more-note">加载失败：${esc(err.message)}</div>`;
      }
    }
    fh.onclick = toggleFileDiff;
    card.append(fh, slot);
    body.appendChild(card);
    if (i === 0) toggleFileDiff(); // 默认展开第一个文件，所见即所得
  }
  body.scrollTop = 0;
}

// 提交时间的相对表达：今天显示时刻，昨天/更早显示天数（git 给的是 ISO 串）
function gitTimeAgo(iso) {
  if (!iso) return "";
  const t = new Date(iso);
  if (isNaN(t)) return iso;
  const diff = (Date.now() - t.getTime()) / 1000;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return Math.floor(diff / 60) + " 分钟前";
  if (diff < 86400) return Math.floor(diff / 3600) + " 小时前";
  if (diff < 86400 * 7) return Math.floor(diff / 86400) + " 天前";
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
}

// 纯文本转义：提交信息/文件名都是仓库里的外部内容，一律走 textContent 或
// 转义后再拼——绝不把未转义字符串塞进 innerHTML。
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// 触发按钮与筛选按钮的事件绑定
$("git-chip").addEventListener("click", toggleGitPop);
$("git-close").addEventListener("click", () => {
  $("git-pop").classList.add("hidden");
  $("git-branch-pop").classList.add("hidden");
  $("git-chip")?.classList.remove("is-active");
});
$("git-refresh")?.addEventListener("click", (e) => {
  e.stopPropagation();
  if (!currentSession) { renderGitNoSession(); return; }
  gitOffset = 0;
  loadGitList(true);
});
$("git-dirty")?.addEventListener("click", (e) => {
  e.stopPropagation();
  if (gitDirtyCount > 0) openGitWorking();
});
for (const b of document.querySelectorAll(".git-fbtn")) {
  b.addEventListener("click", () => {
    gitWho = b.dataset.who;
    syncGitFilter();
    gitOffset = 0;
    loadGitList(true);
  });
}
window.addEventListener("resize", () => {
  if (!$("git-pop").classList.contains("hidden")) positionGitPop();
  if (!$("attach-pop").classList.contains("hidden")) positionAttachPop();
  if (!$("todo-pop").classList.contains("hidden")) positionTodoPop();
});

let _cachedBranches = [];
function renderFilteredBranches(q) {
  const list = $("git-branch-list");
  if (!list) return;
  const kw = (q || "").trim().toLowerCase();
  const items = kw ? _cachedBranches.filter(b => b.name.toLowerCase().includes(kw)) : _cachedBranches;
  list.innerHTML = "";
  if (!items.length) {
    list.innerHTML = '<div class="git-empty">无匹配分支</div>';
    return;
  }
  for (const b of items) list.appendChild(branchItem(b));
}
$("git-branch-search")?.addEventListener("input", (e) => renderFilteredBranches(e.target.value));
$("git-branch-search")?.addEventListener("click", (e) => e.stopPropagation());

// ---------- 分支切换 ----------
// 点浮窗头部的分支名弹出小面板；选中即调 /api/git/checkout 真实切分支。
// checkout 是本功能唯一的 git 写操作（会改工作区文件），因此：
//   * 分支名后端会做本地分支白名单校验，这里不做任何拼接；
//   * 有未提交改动时 git 会拒绝，错误原话直接 toast 给用户，不静默处理。
function toggleBranchPop() {
  const pop = $("git-branch-pop");
  if (!pop.classList.contains("hidden")) { pop.classList.add("hidden"); return; }
  positionBranchPop();
  pop.classList.remove("hidden");
  const tip = $("git-branch-dirty-tip");
  if (tip) {
    tip.classList.toggle("hidden", gitDirtyCount <= 0);
    if (gitDirtyCount > 0) tip.textContent = `⚠ 当前有 ${gitDirtyCount} 处未提交改动，切分支可能冲突`;
  }
  const inp = $("git-branch-search");
  if (inp) { inp.value = ""; setTimeout(() => inp.focus(), 0); }
  loadBranches();
}

function positionBranchPop() {
  const pop = $("git-branch-pop"), btn = $("git-branch");
  const rect = btn.getBoundingClientRect();
  placePopLeft(pop, rect);
  pop.style.top = (rect.bottom + 6) + "px";
}

async function loadBranches() {
  const list = $("git-branch-list");
  list.innerHTML = '<div class="git-loading">加载中…</div>';
  try {
    const data = await api("/api/git/branches?" + gitQs());
    if (!data.ok) {
      _cachedBranches = [];
      list.innerHTML = `<div class="git-empty">${esc(data.error || "无法读取分支")}</div>`;
      return;
    }
    _cachedBranches = data.branches || [];
    renderFilteredBranches($("git-branch-search")?.value || "");
  } catch (e) {
    list.innerHTML = `<div class="git-empty">加载失败：${esc(e.message)}</div>`;
  }
}

function branchItem(b) {
  const el = document.createElement("button");
  el.className = "gbp-item" + (b.current ? " current" : "");
  el.textContent = b.name;
  if (b.current) {
    const tick = document.createElement("span");
    tick.className = "tick";
    tick.innerHTML = ico("check");
    el.appendChild(tick);
  }
  // 当前分支不可点（切自己无意义）；其余点击即切换。
  // stopPropagation：分支面板在 git-pop 之外，不拦的话这次点击会被
  // document 的"点浮层外关闭"处理器认作点了外部，把 git-pop 一起关掉。
  el.onclick = b.current ? null : (e) => { e.stopPropagation(); doCheckout(b.name, el); };
  return el;
}

async function doCheckout(branch, el) {
  el.classList.add("busy");
  try {
    const r = await api("/api/git/checkout", {
      method: "POST",
      body: JSON.stringify({ session_id: currentSession, branch }),
    });
    if (!r.ok) {
      // git 拒绝（未提交改动冲突等）：把原话给用户看
      toast("切换失败：" + (r.error || "未知原因"), "error");
      el.classList.remove("busy");
      return;
    }
    $("git-branch-pop").classList.add("hidden");
    toast(`已切换到分支 ${branch}`);
    // 分支变了：提交列表与分支徽章都要重拉
    gitOffset = 0;
    loadGitList(true);
  } catch (e) {
    toast("切换失败：" + e.message, "error");
    el.classList.remove("busy");
  }
}

// 点分支面板外任意处关闭（与其它浮层一致）
document.addEventListener("click", (e) => {
  const pop = $("git-branch-pop");
  if (pop.classList.contains("hidden")) return;
  if (!pop.contains(e.target) && !e.target.closest?.("#git-branch")) {
    pop.classList.add("hidden");
  }
});
$("git-branch").addEventListener("click", (e) => { e.stopPropagation(); toggleBranchPop(); });

// 点附件目录浮层外任意处关闭：目录浮层挂在 body 上（不受 attach-pop 裁剪），
// 与其他浮层同一套「点空白收起」约定；点 ☰ 按钮自身由 stopPropagation 排除。
document.addEventListener("click", (e) => {
  const pop = $("attach-toc-pop");
  if (!pop || pop.classList.contains("hidden")) return;
  if (!pop.contains(e.target) && !e.target.closest?.(".attach-toc-btn")) {
    closeAttachToc();
  }
});

// ---------- 启动 ----------
function boot() {  // 登录成功（或刷新后 token 仍有效）后的页面初始化；切用户时先清现场
  wireExtractedModules();   // 幂等兜底：防 /api/auth/me 比 DOMContentLoaded 先返回导致 sessionList 为 null
  closePicker();
  currentSession = null;
  setComposerArchived(false);
  chatEl.innerHTML = "";
  historyCompletedMids = new Set();
  historyMids = new Set();  // 上一个用户/任务的去重基准作废
  railItems = [];
  rebuildRail();            // 现场已清：导航条收起
  $("login-page").classList.add("hidden");   // 离开登录页
  $("layout").classList.remove("hidden");    // 进入对话页
  if (window.SkillUI) pendingProjectPath = SkillUI.resumeProject();
  setWho(who);
  welcome();
  loadConfig();
  loadWorkspace();
  // 列表拉回来后，若用户还没自己切换或新建任务，且上次打开的会话仍在，就切回它；
  // 不在（已删/归档出列）则留在新任务。
  const bootVer = sessionViewVersion;
  loadSessions().then(() => {
    if (currentSession || sessionViewVersion !== bootVer) return;
    const sid = localStorage.getItem(LAST_SESSION_KEY);
    if (sid && sessionList?.cache.some(s => String(s.id) === sid)) switchSession(sid);
  });
  loadArchiveCount();   // 登录后才查归档计数，避免未登录首屏触发 401
  restoreQueue(null);
  sessionList?.startPolling();  // 列表状态徽标的低频刷新（见 session_list.js）
  restoreDocsWidth();       // 恢复上次的文档栏宽度
  restoreDocsListState();   // 恢复文档列表的折叠态
  bindDocsResizer();        // 文档栏左缘的拖拽把手
  initSidebar();            // 侧栏收起/展开 + 收起后左缘悬浮唤出
  restoreSidebarWidth();    // 恢复上次的侧栏宽度
  bindSideResizer();        // 侧栏右缘的拖拽条
  bindAttachResizer();      // 附件浮窗四角拖拽缩放
  bindAttachListControls(); // 附件浮窗：列表宽度拖拽 + 列表收起/展开
  bindGitResizer();         // Git 浮窗四角拖拽缩放
  bindTodoResizer();        // 任务清单浮窗四角拖拽缩放
  if (window.ExperimentsUI) window.ExperimentsUI.route();
}

(async () => {
  if (!authToken) return showLogin();
  try {
    await api("/api/auth/me");   // 校验本地 token 是否仍有效
  } catch {
    return;   // 失效：api() 已把登录层弹出来
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => boot(), { once: true });
  } else {
    boot();
  }
})();
refreshCtx();

// ---------- 左侧会话栏：收起/展开 + 收起后的悬浮唤出 ----------
// 展开态：正常占位（flex 一列），点标题栏的 ⇤ 收起。
// 收起态：宽度收 0 让出空间，并在左边缘留一条热区；鼠标滑到最左侧
//         → 会话栏以悬浮层滑入（浮在主区之上，不挤压对话区），
//         鼠标移出（热区或悬浮层）→ 自动滑走。
const SIDE_COLLAPSED_KEY = "sidebarCollapsed";
const SIDE_LEAVE_DELAY = 260;   // 鼠标移出后延迟收起：给"滑向悬浮层"留出过渡时间

// 任务列表的两条拖动通道，都在列表层统一接线（行是每次重画新建的，挂在行上的
function sidebarEl() { return document.querySelector(".sidebar"); }

function initSidebar() {
  const side = sidebarEl();
  const btn = $("side-collapse");
  const hover = $("side-hover");
  const mask = $("side-mask");
  const nav = $("nav-toggle");
  if (!side || !btn || !hover) return;
  sessionList?.initDrag();
  sessionList?.initFilter();

  const setCollapsed = (collapsed) => {
    side.classList.toggle("collapsed", collapsed);
    // 收起态才让悬浮层生效；展开态清掉 floating/peek，回到普通占位布局
    if (!collapsed) side.classList.remove("floating", "peek");
    else side.classList.add("floating");
    hover.classList.toggle("hidden", !collapsed);
    // 图标随状态翻转（icons.js 已挂全局；拿不到时退回旧字符）
    btn.innerHTML = (typeof Icons !== "undefined" && Icons.svg)
      ? Icons.svg(collapsed ? "panel-left-open" : "panel-left-close", 16) : (collapsed ? "⇥" : "⇤");
    btn.title = collapsed ? "展开侧栏" : "收起侧栏";
    localStorage.setItem(SIDE_COLLAPSED_KEY, collapsed ? "1" : "0");
  };

  const isCollapsed = () => side.classList.contains("collapsed");
  const peek = () => { if (isCollapsed()) side.classList.add("peek"); };
  const unpeek = () => side.classList.remove("peek");

  // ---------- 手机端：侧栏改成左滑抽屉 ----------
  // 手机的交互与桌面不是一套：触屏没有 hover（桌面那套"左缘热区唤出"会失效，
  // 而且 hover 在触屏上是"点了才粘住"），所以手机上走独立分支——
  // ☰ 打开 / 点遮罩或选中任务后收起，不复用桌面的收起态。
  const openDrawer = () => {
    side.classList.add("drawer-open");
    if (mask) mask.classList.remove("hidden");
  };
  const closeDrawer = () => {
    side.classList.remove("drawer-open");
    if (mask) mask.classList.add("hidden");
  };
  const isDrawerOpen = () => side.classList.contains("drawer-open");

  // 模式切换（旋转屏幕 / 缩放窗口）时重排本侧交互：两套状态互不残留，
  // 桌面切回桌面时回到用户上次保存的收起态。
  const applyMode = () => {
    closeDrawer();
    if (isMobileMode()) {
      side.classList.remove("collapsed", "floating", "peek");
      hover.classList.add("hidden");
      btn.innerHTML = ico("x");
      btn.title = "关闭任务列表";
    } else {
      setCollapsed(localStorage.getItem(SIDE_COLLAPSED_KEY) === "1");
    }
  };

  btn.addEventListener("click", () => {
    if (isMobileMode()) return closeDrawer();
    setCollapsed(!isCollapsed());
  });
  if (nav) nav.addEventListener("click", () => (isDrawerOpen() ? closeDrawer() : openDrawer()));
  if (mask) mask.addEventListener("click", closeDrawer);

  // 鼠标进入左缘热区 → 弹出（触屏不会触发 mouseenter，无需在 JS 里分支）
  hover.addEventListener("mouseenter", peek);
  // 鼠标进入悬浮层 → 保持展开（取消可能已排队的收起）
  let leaveTimer = null;
  const cancelLeave = () => { if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; } };
  const scheduleLeave = () => {
    cancelLeave();
    leaveTimer = setTimeout(() => { unpeek(); leaveTimer = null; }, SIDE_LEAVE_DELAY);
  };
  hover.addEventListener("mouseleave", scheduleLeave);
  side.addEventListener("mouseenter", cancelLeave);
  side.addEventListener("mouseleave", () => { if (isCollapsed()) scheduleLeave(); });
  // 在侧栏里点了某条任务/新任务后立刻收起，别挡住对话（桌面=收起悬浮层，手机=关抽屉）
  side.addEventListener("click", (e) => {
    const hit = e.target.closest(".task") || e.target.closest("#new-task");
    if (isMobileMode()) { if (hit) closeDrawer(); return; }
    if (!isCollapsed()) return;
    if (hit) unpeek();
  });
  // Esc 收起悬浮层 / 关抽屉
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (isDrawerOpen()) return closeDrawer();
    if (isCollapsed()) unpeek();
  });

  applyMode();
  document.addEventListener("modechange", applyMode);
}

// ---------- 侧栏宽度拖拽 ----------
// 布局是 sidebar + main 并列：在 sidebar 右缘加一条 4px resizer，拖动改
// :root 上的 --side-w 变量。180~480px 夹紧；窄屏媒体查询里 resizer 被隐藏，
// 事件不会触发，无需额外判断。
const SIDE_W_KEY = "sideWidth";
const SIDE_W_MIN = 180, SIDE_W_MAX = 480;

function clampSideW(w) {
  return Math.max(SIDE_W_MIN, Math.min(SIDE_W_MAX, w));
}

function restoreSidebarWidth() {
  const saved = parseInt(localStorage.getItem(SIDE_W_KEY) || "", 10);
  if (Number.isFinite(saved)) {
    document.documentElement.style.setProperty("--side-w", clampSideW(saved) + "px");
  }
}

function bindSideResizer() {
  const handle = $("side-resizer");
  if (!handle) return;
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = document.querySelector(".sidebar").getBoundingClientRect().width;
    document.body.classList.add("side-resizing");  // CSS 里借此禁用 width 过渡：拖动要 1:1 跟手
    const onMove = (ev) => {
      const w = clampSideW(startW + (ev.clientX - startX)); // 向右拖 → 变宽
      document.documentElement.style.setProperty("--side-w", w + "px");
    };
    const onUp = () => {
      document.body.classList.remove("side-resizing");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      const cur = clampSideW(document.querySelector(".sidebar").getBoundingClientRect().width);
      localStorage.setItem(SIDE_W_KEY, String(cur));
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// ---------- 会话任务清单（右上角 📋 入口 + 浮窗） ----------
// 数据源两路：实时 = todo_update 事件；回放 = GET /api/sessions/<id>/todos。
// 全部完成不自动消失：徽标变 ✅，用户点开仍能看到完成状态；手动关闭只收起浮窗。
// 注意：这几个状态变量声明在文件前部（见「会话任务清单状态」块）。它们被
// resetStreamState()/setStreaming() 等早于此处的函数读写——声明留在本段会
// 造成 TDZ（首屏 showLogin → resetStreamState 即在 let 初始化前写入变量）。

function setSessionTodos(todos) {
  sessionTodos = Array.isArray(todos) ? todos : [];
  renderTodoChip();
  renderTodoPop();
  // ZCode 模式：任务清单统一由输入框上方双胶囊停靠条展示，不再自动弹开旧侧栏/顶栏浮窗
  window.ComposerDockUI?.setTodos(currentSession, sessionTodos);
  return;
  // streaming 期间清单数据到达（todo_update 常晚于 turn_start）：若浮窗还没
  // 弹开且不是用户手动关掉的，主动展开——满足"任务过程中展开常驻"。
  const pop = $("todo-pop");
  if (pop && streaming && sessionTodos.length && pop.classList.contains("hidden")
      && !pop.dataset.userClosed && !pop.classList.contains("hosted")) {
    // 全部完成 → 不自动弹（只亮 ✅ 徽标，想看用户自己点开）
    const left = sessionTodos.filter((t) => t.status !== "done").length;
    if (left > 0) {
      positionTodoPop();
      pop.classList.remove("hidden");
    }
  }
  // 「最后一项完成」的边沿：生成过程中恰好全部做完 → 弹出展示一次"全部完成"，
  // 4 秒后自动收起。之后本回合的任何事件都不再触发（todoDoneAnnounced 挡住）。
  const allDone = streaming && sessionTodos.length > 0 && !pop.dataset.userClosed
    && !pop?.classList.contains("hosted")
    && sessionTodos.every((t) => t.status === "done");
  if (allDone && !todoDoneAnnounced) {
    todoDoneAnnounced = true;
    positionTodoPop();
    pop.classList.remove("hidden");
    clearTimeout(todoDoneTimer);
    todoDoneTimer = setTimeout(() => {
      const p = $("todo-pop");
      if (p && !p.classList.contains("hosted")) p.classList.add("hidden");
    }, 4000);
  }
}

function renderTodoChip() {
  const chip = $("todo-chip"), badge = $("todo-badge");
  if (!chip || !badge) return;
  if (window.ComposerDockUI || !sessionTodos.length) { // 交由输入框上方双胶囊展示，顶栏不再重复占格
    chip.classList.add("hidden");
    return;
  }
  const left = sessionTodos.filter((t) => t.status !== "done").length;
  chip.classList.remove("hidden");
  chip.classList.toggle("all-done", left === 0);
  badge.innerHTML = left === 0 ? ico("check", 11) : esc(String(left));
  chip.title = left === 0 ? "任务清单：全部完成" : `任务清单：还剩 ${left} 项未完成`;
}

function renderTodoPop() {
  const body = $("todo-pop-body"), foot = $("todo-pop-foot"), title = $("todo-pop-title");
  if (!body) return;
  const pop = $("todo-pop");
  // 旋转动画的总开关挂在浮窗根节点：只有回合生成中（.running）圈圈才转，
  // 回合停止后 in_progress 项保留高亮但静止——数据里的标记不清，视觉不撒谎
  if (pop) pop.classList.toggle("running", !!streaming && sessionTodos.length > 0);
  if (!sessionTodos.length) {
    body.innerHTML = "";
    if (foot) foot.hidden = true;
    return;
  }
  const total = sessionTodos.length;
  const done = sessionTodos.filter((t) => t.status === "done").length;
  if (title) {
    title.textContent = done === total ? "任务清单 · 全部完成" : "任务清单";
  }
  body.innerHTML = "";
  // 条目图标由 CSS 按 status 类绘制（待办空心圈 / 进行中圈 / 完成绿勾），
  // 圈是否旋转由根节点 .running 决定
  for (const t of sessionTodos) {
    const row = document.createElement("div");
    row.className = "todo-row " + (t.status || "pending");
    const ico = document.createElement("span");
    ico.className = "todo-ico";
    row.appendChild(ico);
    row.appendChild(document.createTextNode(t.content || ""));
    body.appendChild(row);
  }
  if (!foot) return;
  foot.hidden = false;
  foot.innerHTML = "";
  // 第一行：进度条 + 计数（单独占行，不再与"进行中"文案互抢宽度）
  const top = document.createElement("div");
  top.className = "todo-foot-top";
  const bar = document.createElement("div");
  bar.className = "todo-progress";
  const fill = document.createElement("i");
  fill.className = "todo-progress-fill";
  fill.style.width = Math.round((done / total) * 100) + "%";
  bar.appendChild(fill);
  const num = document.createElement("span");
  num.className = "todo-progress-num mono";
  num.textContent = `${done}/${total}`;
  top.appendChild(bar);
  top.appendChild(num);
  foot.appendChild(top);
  // 第二行：当前状态——生成中：进行中任务（转圈）/ 尚未标进行中（"运行中…"）；
  // 停止后：进行中项改"待继续"静止显示；全部完成：🎉；其余不显示
  const doing = sessionTodos.find((t) => t.status === "in_progress");
  let state = document.createElement("div");
  if (doing) {
    state.className = "todo-foot-state doing";
    const ico = document.createElement("span");
    ico.className = "todo-foot-spin";
    const txt = document.createElement("span");
    txt.className = "todo-foot-doing-text";
    txt.textContent = streaming ? `进行中：${doing.content}` : `待继续：${doing.content}`;
    txt.title = doing.content;
    state.appendChild(ico);
    state.appendChild(txt);
    if (!streaming) state.className += " paused";
  } else if (done === total) {
    state.className = "todo-foot-state alldone";
    state.textContent = "全部完成";
  } else if (streaming) {
    state.className = "todo-foot-state running";
    const ico = document.createElement("span");
    ico.className = "todo-foot-spin";
    state.appendChild(ico);
    state.appendChild(document.createTextNode("运行中…"));
  } else {
    // 回合已结束但清单还有剩余项：明确交代"还有 N 项未完成"，而不是留白让
    // 用户对着徽章上的数字猜（2026-10-08 反馈：会话结束了徽章还挂着 1）。
    // 常见成因：agent 把备忘/清理项写成了 pending 且回合已收尾。清单条目本身
    // 没有点击交互（勿写"点条目勾掉"这种不存在的操作），出路是让 agent 继续
    // 或更新清单。
    state.className = "todo-foot-state paused";
    state.textContent = `还有 ${total - done} 项未完成`;
    state.title = "上一回合结束时清单未全部完成；让我继续处理，或要求我更新/清空清单";
  }
  if (state) foot.appendChild(state);
}

async function loadTodos() {
  if (!currentSession) { setSessionTodos([]); return; }
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(currentSession)}/todos`);
    setSessionTodos(data.todos || []);
  } catch (e) { /* 清单是次要信息，拉取失败不打扰用户 */ }
}

function positionTodoPop() {
  const pop = $("todo-pop"), btn = $("todo-chip");
  if (!pop || !btn) return;
  if (pop.classList.contains("hosted")) return;
  const rect = btn.getBoundingClientRect();
  const w = Math.min(380, innerWidth - 32);
  pop.style.width = w + "px";
  pop.style.left = Math.max(16, Math.min(rect.left, innerWidth - w - 16)) + "px";
  pop.style.top = (rect.bottom + 8) + "px";
}

function toggleTodoPop() {
  if (window.SidePane && SidePane.hostedKind("todo-pop")) return void SidePane.toggleHosted("todo");
  const pop = $("todo-pop");
  if (!pop) return;
  if (!pop.classList.contains("hidden")) {
    pop.classList.add("hidden");
    pop.classList.remove("stay-open");
    pop.dataset.userClosed = "1";        // 手动收起 = 本回合不再自动弹开
    return;
  }
  $("git-pop").classList.add("hidden");   // 与 git 浮窗互斥，不叠层
  $("attach-pop").classList.add("hidden");
  positionTodoPop();
  pop.classList.remove("hidden");
  renderTodoPop();
}

// ---------- 会话附件浮窗 ----------
// 用户视角的查看器：只看【已经上传并落盘】的文件类附件（data/attachments 或
// 工作区 .coding-agent/attachments）。与工具栏 📎 的区别是语义，不是位置：
//   📎 + attach-tray = 上传动作与待发队列（本地 → 会话，发送后清空）；
//   本浮窗          = 会话里已有什么（只读，不能上传/删除/编辑）。
// 图片附件不落盘（走 base64 直接进消息），因此不在本浮窗内——这里只列文件类。
let attachItems = [];        // 当前会话的附件列表缓存 [{name, bytes, mtime}]
let attachActive = "";       // 当前打开的文件名（列表高亮用）

async function loadAttachments() {
  const countEl = $("attach-count");
  if (!currentSession) {
    attachItems = [];
    if (countEl) countEl.textContent = "0"; countEl.hidden = true;
    return;
  }
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(currentSession)}/attachments`);
    attachItems = data.attachments || [];
    if (countEl) countEl.hidden = false; countEl.textContent = String(attachItems.length);
  } catch (e) { /* 计数是次要信息，失败不打扰用户 */ }
}

// ---------- 附件浮窗：列表宽度拖拽 + 列表收起 ----------
// 列表 ↔ 正文之间是 1px 分隔线（拖拽热区就是这条线本身，好拖但视觉是一条细线），
// 拖动改 .attach-pop 上的 --attach-list-w 变量；头部箭头按钮整列收起/展开
// （箭头方向由 .list-collapsed 下的 CSS 旋转），两者状态都持久化。
const ATTACH_LIST_W_KEY = "attachListW", ATTACH_COLLAPSED_KEY = "attachListCollapsed";
const ATTACH_LIST_W_MIN = 140, ATTACH_LIST_W_MAX = 480;

function bindAttachListControls() {
  const pop = $("attach-pop"), split = $("attach-split");
  const toggle = $("attach-list-toggle");
  if (!pop || !split || !toggle) return;

  if (localStorage.getItem(ATTACH_COLLAPSED_KEY) === "1") {
    pop.classList.add("list-collapsed");
    toggle.title = "展开文件列表";
  }

  toggle.addEventListener("click", () => {
    const collapsed = pop.classList.toggle("list-collapsed");
    toggle.title = collapsed ? "展开文件列表" : "收起文件列表";
    localStorage.setItem(ATTACH_COLLAPSED_KEY, collapsed ? "1" : "0");
  });

  split.addEventListener("mousedown", (e) => {
    e.preventDefault();
    if (pop.classList.contains("list-collapsed")) return;
    const startX = e.clientX;
    const startW = $("attach-list").getBoundingClientRect().width;
    document.body.classList.add("attach-splitting");
    const onMove = (ev) => {
      const w = Math.max(ATTACH_LIST_W_MIN,
        Math.min(ATTACH_LIST_W_MAX, startW + (ev.clientX - startX)));
      pop.style.setProperty("--attach-list-w", w + "px");
    };
    const onUp = () => {
      document.body.classList.remove("attach-splitting");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      const cur = $("attach-list").getBoundingClientRect().width;
      localStorage.setItem(ATTACH_LIST_W_KEY, String(Math.round(cur)));
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });

  const savedW = parseInt(localStorage.getItem(ATTACH_LIST_W_KEY) || "", 10);
  if (Number.isFinite(savedW)) {
    pop.style.setProperty("--attach-list-w",
      Math.max(ATTACH_LIST_W_MIN, Math.min(ATTACH_LIST_W_MAX, savedW)) + "px");
  }
}

// ---------- Git 浮窗大小拖拽 ----------
const GIT_W_KEY = "gitPopW", GIT_H_KEY = "gitPopH";
const GIT_W_MIN = 420, GIT_H_MIN = 280;

function clampGitW(w) { return Math.max(GIT_W_MIN, Math.min(innerWidth - 32, w)); }
function clampGitH(h) { return Math.max(GIT_H_MIN, Math.min(innerHeight - 80, h)); }

function restoreGitSize() {
  const pop = $("git-pop");
  if (!pop || pop.classList.contains("is-empty")) return;
  const w = parseInt(localStorage.getItem(GIT_W_KEY) || "", 10);
  const h = parseInt(localStorage.getItem(GIT_H_KEY) || "", 10);
  if (Number.isFinite(w)) pop.style.width = clampGitW(w) + "px";
  if (Number.isFinite(h)) pop.style.height = clampGitH(h) + "px";
}

function bindGitResizer() {
  const pop = $("git-pop");
  if (!pop) return;
  bindEdgeResize(pop, {
    clampW: clampGitW, clampH: clampGitH,
    onEnd: (w, h) => {
      localStorage.setItem(GIT_W_KEY, String(w));
      localStorage.setItem(GIT_H_KEY, String(h));
    },
    onReset: () => {
      localStorage.removeItem(GIT_W_KEY);
      localStorage.removeItem(GIT_H_KEY);
      pop.style.height = "";
      positionGitPop();
    },
  });
}

const TODO_W_KEY = "todoPopW", TODO_H_KEY = "todoPopH";
function clampTodoW(w) { return Math.max(300, Math.min(innerWidth - 32, w)); }
function clampTodoH(h) { return Math.max(200, Math.min(innerHeight - 80, h)); }
function bindTodoResizer() {
  const pop = $("todo-pop");
  if (!pop) return;
  bindEdgeResize(pop, {
    clampW: clampTodoW, clampH: clampTodoH,
    onEnd: (w, h) => {
      localStorage.setItem(TODO_W_KEY, String(w));
      localStorage.setItem(TODO_H_KEY, String(h));
    },
    onReset: () => {
      localStorage.removeItem(TODO_W_KEY);
      localStorage.removeItem(TODO_H_KEY);
      pop.style.width = "";
      pop.style.height = "";
      positionTodoPop();
    },
  });
}

// 切会话/新任务时复位：收起浮窗并清空内容（对齐 resetDocsPanel 的做法）
function resetAttachPop() {
  const pop = $("attach-pop");
  if (pop) pop.classList.add("hidden");
  const list = $("attach-list");
  if (list) list.innerHTML = "";
  const view = $("attach-view");
  if (view) view.innerHTML = "";
  attachItems = [];
  attachActive = "";
  const countEl = $("attach-count");
  if (countEl) countEl.textContent = "0"; countEl.hidden = true;
}

function toggleAttachPop() {
  const pop = $("attach-pop");
  const chip = $("attach-chip");
  if (!pop) return;
  if (!pop.classList.contains("hidden")) {
    pop.classList.add("hidden");
    if (chip) chip.classList.remove("is-active");
    return;
  }
  $("git-pop")?.classList.add("hidden");
  $("git-branch-pop")?.classList.add("hidden");
  $("git-chip")?.classList.remove("is-active");
  pop.classList.remove("hidden");
  renderAttachList();
  positionAttachPop();
  if (chip) chip.classList.add("is-active");
}

const ATTACH_W_KEY = "attachPopW", ATTACH_H_KEY = "attachPopH";
const ATTACH_W_MIN = 380, ATTACH_H_MIN = 260;

function clampAttachW(w) { return Math.max(ATTACH_W_MIN, Math.min(innerWidth - 32, w)); }
function clampAttachH(h) { return Math.max(ATTACH_H_MIN, Math.min(innerHeight - 80, h)); }

function positionAttachPop() {
  const pop = $("attach-pop"), btn = $("attach-chip");
  if (!pop || !btn) return;
  if (pop.classList.contains("hosted")) return;
  const isEmpty = pop.classList.contains("is-empty");
  const savedW = parseInt(localStorage.getItem(ATTACH_W_KEY) || "", 10);
  const savedH = parseInt(localStorage.getItem(ATTACH_H_KEY) || "", 10);
  const w = isEmpty ? 380 : (Number.isFinite(savedW) ? clampAttachW(savedW) : Math.min(620, innerWidth - 32));
  pop.style.width = w + "px";
  if (isEmpty) pop.style.height = "";
  else if (Number.isFinite(savedH)) pop.style.height = clampAttachH(savedH) + "px";
  positionAnchoredPop(pop, btn, w);
}

let _popResizeHud = null;
let _popResizeHudTimer = null;
function showPopResizeHud(text) {
  if (!_popResizeHud) {
    _popResizeHud = document.createElement("div");
    _popResizeHud.className = "pop-resize-hud mono";
    document.body.appendChild(_popResizeHud);
  }
  _popResizeHud.textContent = text;
  _popResizeHud.classList.add("show");
  clearTimeout(_popResizeHudTimer);
  _popResizeHudTimer = setTimeout(() => _popResizeHud.classList.remove("show"), 750);
}

// 通用四角 + 边缘拖拽缩放（支持左下角 + 右下角斜向拉伸，带视觉角标 + 实时尺寸 HUD，双击角标恢复默认尺寸）
function bindEdgeResize(pop, opts) {
  const { clampW, clampH, onEnd, onReset } = opts;

  const cornerBR = document.createElement("div");
  cornerBR.className = "pop-edge pop-edge-corner-br";
  cornerBR.title = "拖动右下角调整大小（双击恢复默认）";
  pop.appendChild(cornerBR);
  cornerBR.addEventListener("mousedown", (e) => startDrag(e, "br"));

  const cornerBL = document.createElement("div");
  cornerBL.className = "pop-edge pop-edge-corner-bl";
  cornerBL.title = "拖动左下角调整大小（双击恢复默认）";
  pop.appendChild(cornerBL);
  cornerBL.addEventListener("mousedown", (e) => startDrag(e, "bl"));

  if (onReset) {
    const resetHandler = (e) => {
      e.stopPropagation();
      onReset();
      showPopResizeHud("已恢复默认尺寸");
    };
    cornerBR.addEventListener("dblclick", resetHandler);
    cornerBL.addEventListener("dblclick", resetHandler);
  }

  for (const [cls, dir] of [["w", "wl"], ["wr", "wr"], ["h", "h"]]) {
    const zone = document.createElement("div");
    zone.className = `pop-edge pop-edge-${cls}`;
    pop.appendChild(zone);
    zone.addEventListener("mousedown", (e) => startDrag(e, dir));
  }

  function startDrag(e, dir) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX, startY = e.clientY;
    const rect = pop.getBoundingClientRect();
    document.body.classList.add("pop-resizing");
    const onMove = (ev) => {
      if (dir === "wl" || dir === "bl") {
        const w = clampW(rect.width + (startX - ev.clientX));
        const maxLeftW = Math.max(200, rect.right - 12);
        const finalW = Math.min(w, maxLeftW);
        pop.style.width = finalW + "px";
        pop.style.left = Math.max(12, rect.right - finalW) + "px";
      }
      if (dir === "wr" || dir === "br") {
        const maxRightW = Math.max(200, innerWidth - rect.left - 12);
        const w = Math.min(clampW(rect.width + (ev.clientX - startX)), maxRightW);
        pop.style.width = w + "px";
      }
      if (dir === "h" || dir === "bl" || dir === "br") {
        const maxH = Math.max(180, innerHeight - rect.top - 12);
        const h = Math.min(clampH(rect.height + (ev.clientY - startY)), maxH);
        pop.style.height = h + "px";
      }
      const cur = pop.getBoundingClientRect();
      showPopResizeHud(`${Math.round(cur.width)} × ${Math.round(cur.height)}`);
    };
    const onUp = () => {
      document.body.classList.remove("pop-resizing");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      const r = pop.getBoundingClientRect();
      onEnd(Math.round(r.width), Math.round(r.height));
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }
}

function bindAttachResizer() {
  const pop = $("attach-pop");
  if (!pop) return;
  bindEdgeResize(pop, {
    clampW: clampAttachW, clampH: clampAttachH,
    onEnd: (w, h) => {
      localStorage.setItem(ATTACH_W_KEY, String(w));
      localStorage.setItem(ATTACH_H_KEY, String(h));
    },
    onReset: () => {
      localStorage.removeItem(ATTACH_W_KEY);
      localStorage.removeItem(ATTACH_H_KEY);
      pop.style.height = "";
      positionAttachPop();
    },
  });
}

function renderAttachList() {
  const pop = $("attach-pop");
  const list = $("attach-list");
  const view = $("attach-view");
  if (!list) return;
  list.innerHTML = "";
  if (pop) pop.classList.toggle("is-empty", attachItems.length === 0);
  $("attach-scope").textContent = attachItems.length
    ? `${attachItems.length} 项附件` + (attachItems.some(a => a.bytes > 0) ? ` · ${fmtBytes(attachItems.reduce((s, a) => s + (a.bytes || 0), 0))}` : "")
    : "";
  if (!currentSession) {
    view.innerHTML = '<div class="attach-empty">任务还没有创建，发送第一条消息后再查看附件</div>';
    return;
  }
  if (!attachItems.length) {
    view.innerHTML = '<div class="attach-empty">本会话还没有上传过文件或文件夹附件。'
      + '图片附件直接随消息发送，不会出现在这里。</div>';
    return;
  }
  for (const it of attachItems) {
    const li = document.createElement("li");
    li.className = "attach-item";
    const key = it.kind === "folder" ? ("folder:" + it.path) : it.name;
    li.dataset.name = key;
    if (attachActive === key) li.classList.add("active");
    const name = document.createElement("span");
    name.className = "attach-name";
    if (it.kind === "folder") {
      name.innerHTML = icoText("folder", it.name);
      name.title = it.path;
      const meta = document.createElement("span");
      meta.className = "attach-meta";
      const segs = (it.path || "").split(/[\\/]/).filter(Boolean);
      const parentSeg = segs.length >= 2 ? segs[segs.length - 2] : "";
      meta.textContent = parentSeg ? `文件夹 · ${parentSeg}` : "文件夹";
      li.append(name, meta);
      li.addEventListener("click", () => openFolderAttachment(it.path));
      list.appendChild(li);
      continue;
    }
    name.textContent = it.name;
    name.title = it.name;
    const meta = document.createElement("span");
    meta.className = "attach-meta";
    meta.textContent = `${fmtBytes(it.bytes)} · ${fmtDocTime(it.mtime)}`;
    li.append(name, meta);
    li.addEventListener("click", () => openAttachment(it.name));
    // Markdown 附件才有目录可看：hover 时在文件名右侧露出 ☰ 入口
    if (/\.md$/i.test(it.name || "")) {
      const tocBtn = document.createElement("span");
      tocBtn.className = "attach-toc-btn";
      tocBtn.innerHTML = ico("list-tree");
      tocBtn.title = "查看文档目录";
      tocBtn.addEventListener("click", (e) => {
        e.stopPropagation();  // 别触发 li 的「打开这份附件」
        if (attachActive !== it.name) openAttachment(it.name).then(() => toggleAttachToc(it.name));
        else toggleAttachToc(it.name);
      });
      li.appendChild(tocBtn);
    }
    li.appendChild(makeDeleteBtn("attach-del-btn", it.name, deleteAttachment));
    list.appendChild(li);
  }
  if (attachActive) {
    if (attachActive.startsWith("folder:")) openFolderAttachment(attachActive.slice(7));
    else openAttachment(attachActive);
  }
}

const folderTreeState = new Map(); // folderPath -> { expanded: Set<string>, scrollTop: number, lastFile: string }

function getFolderState(folderPath) {
  let st = folderTreeState.get(folderPath);
  if (!st) {
    st = { expanded: new Set(), scrollTop: 0, lastFile: "", initialized: false };
    folderTreeState.set(folderPath, st);
  }
  return st;
}

function folderFileKindClass(name) {
  const ext = (String(name || "").split(".").pop() || "").toLowerCase();
  if (ext === "md" || ext === "markdown") return "fk-md";
  if (["py", "js", "mjs", "ts", "tsx", "jsx", "sh", "bash", "go", "rs", "java", "c", "cpp"].includes(ext)) return "fk-code";
  if (["json", "yaml", "yml", "toml", "env", "ini", "sql"].includes(ext)) return "fk-data";
  return "fk-text";
}

async function openFolderAttachment(folderPath, relFile = "") {
  if (!currentSession || !folderPath) return;
  attachActive = "folder:" + folderPath;
  for (const li of document.querySelectorAll("#attach-list .attach-item")) {
    li.classList.toggle("active", li.dataset.name === attachActive);
  }
  const view = $("attach-view");
  if (!view) return;
  const st = getFolderState(folderPath);
  if (relFile) {
    st.scrollTop = view.scrollTop || 0;
    st.lastFile = relFile;
  }
  view.innerHTML = '<div class="attach-empty">加载中…</div>';
  try {
    const q = `folder=${encodeURIComponent(folderPath)}` + (relFile ? `&file=${encodeURIComponent(relFile)}` : "");
    const data = await api(`/api/sessions/${encodeURIComponent(currentSession)}/attachments?${q}`);
    if (data.kind === "folder_file") {
      const wrap = document.createElement("div");
      wrap.className = "ft-preview";
      const head = document.createElement("div");
      head.className = "ft-preview-head";
      const back = document.createElement("button");
      back.type = "button";
      back.className = "ft-back-btn";
      back.innerHTML = `${ico("chevron-left", 14)}<span>返回</span>`;
      back.onclick = (e) => { e.stopPropagation(); openFolderAttachment(folderPath); };

      const crumbs = document.createElement("div");
      crumbs.className = "ft-crumbs";
      crumbs.title = data.file;
      const parts = String(data.file || "").split("/").filter(Boolean);
      crumbs.innerHTML = parts.map((p, i) =>
        i === parts.length - 1
          ? `<strong>${esc(p)}</strong>`
          : `<span>${esc(p)}</span><em class="ft-sep">/</em>`
      ).join("");

      const right = document.createElement("div");
      right.className = "ft-preview-acts";
      const sz = document.createElement("span");
      sz.className = "ft-size-pill";
      sz.textContent = fmtBytes(data.bytes);
      right.append(sz);

      const isMd = /\.(md|markdown)$/i.test(data.file || "") && !data.binary;
      let rawMode = false;
      const body = document.createElement("div");
      body.className = "ft-preview-body";

      const renderBody = () => {
        body.innerHTML = "";
        if (data.binary) {
          body.innerHTML = '<div class="attach-empty">二进制文件，不支持纯文本预览。</div>';
          return;
        }
        if (isMd && !rawMode && typeof renderMarkdown === "function") {
          const mdBox = document.createElement("div");
          mdBox.className = "ft-md md";
          mdBox.appendChild(renderMarkdown(data.content || "（空文件）"));
          body.appendChild(mdBox);
        } else {
          const pre = document.createElement("pre");
          pre.className = "ft-code";
          pre.textContent = (data.content || "") + (data.truncated ? "\n\n…（文件超过 100KB，已截断预览）" : "");
          body.appendChild(pre);
        }
      };

      if (isMd) {
        const modeBtn = document.createElement("button");
        modeBtn.type = "button";
        modeBtn.className = "ft-mini-btn";
        modeBtn.textContent = "源码";
        modeBtn.onclick = (e) => {
          e.stopPropagation();
          rawMode = !rawMode;
          modeBtn.textContent = rawMode ? "渲染" : "源码";
          renderBody();
        };
        right.append(modeBtn);
      }
      if (!data.binary) {
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "ft-mini-btn";
        copyBtn.textContent = "复制";
        copyBtn.onclick = async (e) => {
          e.stopPropagation();
          const ok = await copyText(data.content || "");
          toast(ok ? "已复制文件内容" : "复制失败");
        };
        right.append(copyBtn);
      }

      head.append(back, crumbs, right);
      renderBody();
      wrap.append(head, body);
      view.innerHTML = "";
      view.appendChild(wrap);
      view.scrollTop = 0;
      return;
    }

    const wrap = document.createElement("div");
    wrap.className = "ft-wrap";
    const pathBar = document.createElement("div");
    pathBar.className = "ft-bar";
    const pathText = document.createElement("span");
    pathText.className = "ft-path";
    pathText.title = data.path;
    pathText.innerHTML = `${ico("folder-open", 14)}<span>${esc(data.path)}</span><em class="ft-count">${(data.files || []).length} 个文件${data.truncated ? "+" : ""}</em>`;
    pathBar.appendChild(pathText);

    if (!(data.files || []).length) {
      wrap.append(pathBar);
      const empty = document.createElement("div");
      empty.className = "attach-empty";
      empty.textContent = "该文件夹内没有可展示的文件";
      wrap.appendChild(empty);
      view.innerHTML = "";
      view.appendChild(wrap);
      return;
    }

    // 构建层级目录树
    const rootNode = { path: "", dirs: new Map(), files: [] };
    const allDirPaths = [];
    for (const f of data.files) {
      const parts = String(f.rel || "").split("/").filter(Boolean);
      let cur = rootNode;
      let acc = "";
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]}` : parts[i];
        if (!cur.dirs.has(parts[i])) {
          cur.dirs.set(parts[i], { path: acc, dirs: new Map(), files: [] });
          allDirPaths.push(acc);
        }
        cur = cur.dirs.get(parts[i]);
      }
      cur.files.push({ name: parts[parts.length - 1] || f.rel, rel: f.rel, bytes: f.bytes });
    }

    // 首次打开时，若顶层目录不多（<=2）默认展开第一层；之后始终尊重用户已展开状态
    if (!st.initialized) {
      st.initialized = true;
      if (rootNode.dirs.size <= 2) {
        for (const d of rootNode.dirs.values()) st.expanded.add(d.path);
      }
    }

    if (allDirPaths.length) {
      const toggleAll = document.createElement("button");
      toggleAll.type = "button";
      toggleAll.className = "ft-mini-btn";
      const allOpen = allDirPaths.every(p => st.expanded.has(p));
      toggleAll.textContent = allOpen ? "全部收起" : "全部展开";
      toggleAll.onclick = (e) => {
        e.stopPropagation();
        if (allDirPaths.every(p => st.expanded.has(p))) st.expanded.clear();
        else allDirPaths.forEach(p => st.expanded.add(p));
        openFolderAttachment(folderPath);
      };
      pathBar.appendChild(toggleAll);
    }
    wrap.appendChild(pathBar);

    const countFiles = (n) => n.files.length + [...n.dirs.values()].reduce((s, d) => s + countFiles(d), 0);
    const renderTree = (node, depth = 0) => {
      const ul = document.createElement("div");
      ul.className = depth ? "ft-children" : "ft-tree";
      for (const [dName, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const isOpen = st.expanded.has(child.path);
        const branch = document.createElement("div");
        branch.className = "ft-branch" + (isOpen ? " open" : "");

        const row = document.createElement("button");
        row.type = "button";
        row.className = "ft-row ft-dir";
        row.innerHTML =
          `<span class="ft-caret">▸</span>` +
          `<span class="ft-ico fk-dir">${ico(isOpen ? "folder-open" : "folder", 14)}</span>` +
          `<span class="ft-name">${esc(dName)}</span>` +
          `<span class="ft-meta">${countFiles(child)}</span>`;

        const childrenBox = renderTree(child, depth + 1);
        childrenBox.hidden = !isOpen;
        row.onclick = (e) => {
          e.stopPropagation();
          const next = !st.expanded.has(child.path);
          if (next) st.expanded.add(child.path);
          else st.expanded.delete(child.path);
          branch.classList.toggle("open", next);
          childrenBox.hidden = !next;
          const icoEl = row.querySelector(".ft-ico");
          if (icoEl) icoEl.innerHTML = ico(next ? "folder-open" : "folder", 14);
        };
        branch.append(row, childrenBox);
        ul.appendChild(branch);
      }
      for (const f of node.files.sort((a, b) => a.name.localeCompare(b.name))) {
        const row = document.createElement("button");
        row.type = "button";
        const kindCls = folderFileKindClass(f.name);
        const icoName = kindCls === "fk-code" ? "file-code" : "file-text";
        row.className = "ft-row ft-file" + (st.lastFile === f.rel ? " active" : "");
        row.innerHTML =
          `<span class="ft-caret-pad"></span>` +
          `<span class="ft-ico ${kindCls}">${ico(icoName, 14)}</span>` +
          `<span class="ft-name">${esc(f.name)}</span>` +
          `<span class="ft-meta">${fmtBytes(f.bytes)}</span>`;
        row.onclick = (e) => { e.stopPropagation(); openFolderAttachment(folderPath, f.rel); };
        ul.appendChild(row);
      }
      return ul;
    };

    wrap.appendChild(renderTree(rootNode, 0));
    view.innerHTML = "";
    view.appendChild(wrap);
    if (st.scrollTop) view.scrollTop = st.scrollTop;
  } catch (e) {
    view.innerHTML = `<div class="attach-empty">无法查看文件夹：${esc(e.message || String(e))}</div>`;
  }
}

// 删除按钮（附件浮窗/文档面板共用）：二次确认交互——
// 第一次点进入确认态（变红显示"确认?"），再点才真删；2.5 秒不点自动退回。
// 之所以不用 confirm() 对话框：原生弹窗样式突兀，且行内确认让"删的是哪个
// 文件"看得见，不会弹窗文案与目标对不上号。
function makeDeleteBtn(cls, name, delFn) {
  const btn = document.createElement("span");
  btn.className = cls;
  btn.innerHTML = ico("trash-2");
  btn.title = "删除";
  let timer = null;
  const disarm = () => {
    btn.classList.remove("confirm");
    btn.innerHTML = ico("trash-2");
    if (timer) { clearTimeout(timer); timer = null; }
  };
  btn.addEventListener("click", async (e) => {
    e.stopPropagation();  // 别触发列表项的「打开这份文件」
    if (!btn.classList.contains("confirm")) {
      btn.classList.add("confirm");
      btn.textContent = "确认?";
      timer = setTimeout(disarm, 2500);  // 犹豫即放弃
      return;
    }
    disarm();
    try {
      await delFn(name);
      toast(`已删除《${name}》`);
    } catch (err) {
      toast("删除失败：" + err.message, "error");
    }
  });
  btn.addEventListener("mouseleave", () => {
    // 鼠标移走后保留确认态一小会儿，期间点回来仍生效；超时自动退回
    if (btn.classList.contains("confirm") && !timer) timer = setTimeout(disarm, 2500);
  });
  return btn;
}

// 删除一份会话附件：调 DELETE 接口 → 刷新列表与计数 → 若正预览着它就清空右侧。
async function deleteAttachment(name) {
  await api(`/api/sessions/${encodeURIComponent(currentSession)}/attachments?name=${encodeURIComponent(name)}`,
    { method: "DELETE" });
  attachItems = attachItems.filter((a) => a.name !== name);
  const countEl = $("attach-count");
  if (countEl) countEl.hidden = false; countEl.textContent = String(attachItems.length);
  if (attachActive === name) {
    attachActive = null;
    $("attach-view").innerHTML = '<div class="attach-empty">附件已删除。</div>';
  }
  renderAttachList();
}

// 打开一份附件：文本按原文渲染（等宽 <pre>，不解析 Markdown——看日志与代码
// 就该是原样）；压缩包列成员清单；二进制明确说"不能在这儿看"。
// ---------- 附件 Markdown 目录（TOC）----------
// 列表项 hover 露出 ☰ → 点击弹出目录浮层：从当前预览的渲染结果里收集
// md-h1~h3 标题，点击条目滚动正文到对应标题。随文件切换重建/关闭。
let attachToc = [];  // [{id, lvl, text}]

function buildAttachToc(box) {
  attachToc = [];
  box.querySelectorAll(".md-h1, .md-h2, .md-h3").forEach((el, idx) => {
    const id = `att-toc-${idx}`;
    el.id = id;
    attachToc.push({ id, lvl: +el.tagName[1], text: el.textContent });
  });
  closeAttachToc();  // 换文件后旧目录浮层立即作废
}

function toggleAttachToc(name) {
  const pop = $("attach-toc-pop");
  if (!pop) return;
  if (!pop.classList.contains("hidden") && pop.dataset.name === name) {
    closeAttachToc();
    return;
  }
  pop.dataset.name = name;
  const list = pop.querySelector(".attach-toc-list");
  list.innerHTML = "";
  if (!attachToc.length) {
    list.innerHTML = '<div class="attach-toc-empty">这篇文档没有可导航的标题</div>';
  } else {
    for (const t of attachToc) {
      const row = document.createElement("div");
      row.className = "attach-toc-row";
      row.style.paddingLeft = (8 + (t.lvl - 1) * 14) + "px";
      row.textContent = t.text;
      row.addEventListener("click", (e) => {
        // stopPropagation 必须加：目录浮层挂在 body 上，点击会冒泡到 document
        // 的「点空白关浮窗」监听器——它看到目标不在 attach-pop 内，会把整个
        // 附件浮窗连带关掉（表现就是"点了目录浮窗没了、正文也没跳"）。
        e.stopPropagation();
        const box = $("attach-view").querySelector(".docs-view");
        const el = box && box.querySelector("#" + CSS.escape(t.id));
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
          el.classList.remove("toc-flash");
          void el.offsetWidth;  // 重启动画
          el.classList.add("toc-flash");
        }
        closeAttachToc();
      });
      list.appendChild(row);
    }
  }
  // 贴在列表项右侧：锚点是触发按钮所在 li
  const li = document.querySelector(`.attach-item[data-name="${CSS.escape(name)}"]`);
  if (li) {
    const r = li.getBoundingClientRect();
    const pr = $("attach-pop").getBoundingClientRect();
    pop.style.left = Math.min(r.right + 8, pr.right - 220) + "px";
    pop.style.top = Math.min(r.top, pr.bottom - 60) + "px";
  }
  pop.classList.remove("hidden");
}

function closeAttachToc() {
  const pop = $("attach-toc-pop");
  if (pop) pop.classList.add("hidden");
}

async function openAttachment(name) {
  if (!currentSession) return;
  const view = $("attach-view");
  if (!view) return;
  attachActive = name;
  document.querySelectorAll(".attach-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.name === name);
  });
  view.innerHTML = '<div class="attach-empty">加载中…</div>';
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(currentSession)}`
      + `/attachments?name=${encodeURIComponent(name)}`);
    view.innerHTML = "";
    if (data.kind === "archive") {
      view.appendChild(renderArchiveInfo(data));
    } else if (data.kind === "binary") {
      const d = document.createElement("div");
      d.className = "attach-empty";
      d.textContent = `《${data.name}》是二进制文件，无法在页面上预览。`
        + "附件已落盘，可用本地编辑器打开。";
      view.appendChild(d);
    } else if (/\.md$/i.test(data.name || "")) {
      // Markdown 文件：与文档面板同款渲染（renderMarkdown），不再裸显 # 记号。
      // 注意 truncated 只在超 2000 行时出现——渲染路径以完整内容为准，超长仍走纯文本。
      const head = document.createElement("div");
      head.className = "attach-file-head";
      head.textContent = `${data.name}　Markdown 渲染`;
      const box = document.createElement("div");
      box.className = "docs-view";  // 直接复用文档面板的排版样式（标题/列表/行距）
      box.style.padding = "4px 0";
      box.appendChild(renderMarkdown(data.content || "（空文件）"));
      view.append(head, box);
      buildAttachToc(box);  // 从渲染结果收集标题，目录入口随文件切换重建
    } else {
      // 纯文本预览：压缩 3 行及以上的连续空行为 1 个空行（常见于导出文档，
      // 原文段间 2~3 空行在等宽字体下显得非常松散）。只改显示，不动原文件。
      const head = document.createElement("div");
      head.className = "attach-file-head";
      head.textContent = `${data.name}　第 ${data.offset + 1}~${data.offset + data.lines} 行`
        + `（共 ${data.total_lines} 行）`;
      const pre = document.createElement("pre");
      pre.className = "attach-text mono";
      pre.textContent = (data.content || "（空文件）").replace(/\n{3,}/g, "\n\n");
      view.append(head, pre);
      if (data.truncated) {
        const more = document.createElement("div");
        more.className = "attach-more";
        more.textContent = "…内容过长，仅显示前 2000 行。完整文件请用本地编辑器打开。";
        view.appendChild(more);
      }
    }
  } catch (e) {
    view.innerHTML = `<div class="attach-empty">打开失败：${esc(e.message)}</div>`;
  }
}

// 压缩包：只列成员清单（与 agent 的 read_attachment 看到的一致）
function renderArchiveInfo(data) {
  const wrap = document.createElement("div");
  const head = document.createElement("div");
  head.className = "attach-file-head";
  head.textContent = `${data.name}　压缩包（${data.archive_kind || "未知格式"}），`
    + `含 ${data.file_count} 个成员`;
  wrap.appendChild(head);
  const ul = document.createElement("ul");
  ul.className = "attach-members";
  for (const m of (data.members || []).slice(0, 200)) {
    const li = document.createElement("li");
    li.textContent = m.note ? `${m.name}　${m.note}` : m.name;
    ul.appendChild(li);
  }
  wrap.appendChild(ul);
  if (data.file_count > 200) {
    const more = document.createElement("div");
    more.className = "attach-more";
    more.textContent = `…还有 ${data.file_count - 200} 个成员`;
    wrap.appendChild(more);
  }
  return wrap;
}

// ---------- 右侧文档栏 ----------
// 展示本会话 agent 生成的 Markdown 文档：列表 + 渲染。入口是工具栏的
// 📄 文档 chip；生成完成（doc_created 事件）时自动展开并打开新文档。
// 面板与主区【并列】（不是浮层），宽度由 CSS 变量 --docs-w 驱动，
// 展开/收起/拖拽都只改这个变量，主区 flex:1 自动跟着压缩或变宽。
function docsPanelEl() { return $("docs-panel"); }

// 文档栏宽度的取值区间与持久化：全局记忆（不按会话），下次打开保持。
const DOCS_W_MIN = 360;
const DOCS_W_MAX_RATIO = 0.88;   // 最宽不超过视口的 88%
const DOCS_W_KEY = "docsWidth";
const DOCS_LIST_KEY = "docsListCollapsed";

function docsMaxWidth() { return Math.round(window.innerWidth * DOCS_W_MAX_RATIO); }

function clampDocsWidth(w) {
  return Math.max(DOCS_W_MIN, Math.min(docsMaxWidth(), Math.round(w)));
}

// 把宽度写进 CSS 变量（面板与主区随之变化）
function applyDocsWidth(w) {
  const px = clampDocsWidth(w);
  document.documentElement.style.setProperty("--docs-w", px + "px");
  return px;
}

function restoreDocsWidth() {
  const saved = parseInt(localStorage.getItem(DOCS_W_KEY) || "", 10);
  applyDocsWidth(Number.isFinite(saved) ? saved : 620);
}

// 文档列表折叠态：只切换面板上的 class，CSS 负责宽度过渡
function restoreDocsListState() {
  const p = docsPanelEl();
  if (!p) return;
  const collapsed = localStorage.getItem(DOCS_LIST_KEY) === "1";
  p.classList.toggle("list-collapsed", collapsed);
  syncDocsToggleBtn(collapsed);   // 图标/title 与恢复的折叠态保持一致
}

// 让标题栏折叠按钮的图标与提示跟随折叠态
function syncDocsToggleBtn(collapsed) {
  const btn = $("docs-toggle");
  if (!btn) return;
  btn.textContent = collapsed ? "⇥" : "⇤";
  btn.title = collapsed ? "展开文档列表" : "收起文档列表";
}

function toggleDocsList() {
  const p = docsPanelEl();
  if (!p) return;
  const collapsed = p.classList.toggle("list-collapsed");
  localStorage.setItem(DOCS_LIST_KEY, collapsed ? "1" : "0");
  syncDocsToggleBtn(collapsed);
}

// 拖拽把手：按下后跟手改宽度，松开结束。拖拽期间禁用过渡（见 CSS）。
// 文档栏与浏览器栏共用 --docs-w（互斥显示），两侧各有一个 resizer，
// 拖哪个效果一致——所以逻辑收敛到一个通用绑定，按把手→面板配对。
function bindPanelResizer(handleId, panelId) {
  const handle = $(handleId);
  const p = $(panelId);
  if (!handle || !p) return;
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = p.getBoundingClientRect().width;
    document.body.classList.add("docs-resizing");
    const onMove = (ev) => {
      // 向左拖（clientX 变小）→ 变宽，所以用 startX - ev.clientX
      applyDocsWidth(startW + (startX - ev.clientX));
    };
    const onUp = () => {
      document.body.classList.remove("docs-resizing");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      const cur = clampDocsWidth(p.getBoundingClientRect().width);
      localStorage.setItem(DOCS_W_KEY, String(cur));
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
  // 视口变窄时把过宽的面板收进合法区间
  window.addEventListener("resize", () => {
    const cur = parseInt(getComputedStyle(document.documentElement)
      .getPropertyValue("--docs-w"), 10);
    if (Number.isFinite(cur)) applyDocsWidth(cur);
  });
}

function bindDocsResizer() {
  bindPanelResizer("docs-resizer", "docs-panel");
  bindPanelResizer("browser-resizer", "browser-panel");   // 浏览器栏拖拽（共用宽度记忆）
}

function toggleDocsPanel() {
  if (window.SidePane?.toggleHosted("docs")) { loadDocsList(); return; }
  const p = docsPanelEl();
  if (!p) return;
  if (p.classList.contains("hidden")) {
    p.classList.remove("hidden");
    closeBrowserPanel();  // 与浏览器栏互斥（共用 --docs-w）
    loadDocsList();
  } else {
    p.classList.add("hidden");
  }
}

function closeDocsPanel() {
  if (window.SidePane?.closeHosted("docs")) return;
  const p = docsPanelEl();
  if (p) p.classList.add("hidden");
}

// 切会话/新建任务时把文档栏彻底复位：清空列表与内容区并收起面板。
// 为什么必须显式收起：loadDocsList 在新会话无文档时会清空内容区，
// 但不会把面板藏起来——若上一个会话正开着文档栏，切过来就会看到
// 一个「已展开却是空白」的文档栏（像凭空弹出一个空 tab）。
function resetDocsPanel() {
  const p = docsPanelEl();
  if (p) {
    // 文档已收编进侧栏：清空内容但保持标签页可见；独立面板才收起
    if (window.SidePane?.hasTab("docs")) p.classList.toggle("hidden", !window.SidePane.isActive("docs"));
    else p.classList.add("hidden");
  }
  const list = $("docs-list");
  if (list) list.innerHTML = "";
  const view = $("docs-view");
  if (view) view.innerHTML = "";
  const countEl = $("docs-count");
  if (countEl) countEl.textContent = "0"; countEl.hidden = true;
  currentDoc = null;
  syncDocActions();
}

// 拉取当前会话文档列表，刷新列表与计数。会话为空（新任务态）时清空。
async function loadDocsList() {
  const list = $("docs-list");
  const countEl = $("docs-count");
  if (!list) return;
  if (!currentSession) {
    list.innerHTML = "";
    if (countEl) countEl.textContent = "0"; countEl.hidden = true;
    renderDocsEmpty("本会话还没有文档，试试让 agent 生成一份。");
    return;
  }
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(currentSession)}/docs`);
    const docs = data.docs || [];
    if (countEl) countEl.hidden = false; countEl.textContent = String(docs.length);
    list.innerHTML = "";
    $("docs-panel")?.classList.remove("docs-empty-state");
    if (!docs.length) {
      renderDocsEmpty("本会话还没有文档，试试让 agent 生成一份。");
      return;
    }
    for (const d of docs) {
      const li = document.createElement("li");
      li.className = "docs-item";
      li.dataset.name = d.name;
      const name = document.createElement("span");
      name.textContent = d.name;
      const meta = document.createElement("span");
      meta.className = "docs-meta";
      meta.textContent = `${fmtBytes(d.bytes)} · ${fmtDocTime(d.mtime)}`;
      li.append(name, meta);
      li.addEventListener("click", () => openDoc(d.name));
      li.appendChild(makeDeleteBtn("docs-del-btn", d.name, deleteDoc));
      list.appendChild(li);
    }
    // 打开文档面板时若有文档且当前未选中（或已不存在），自动打开第一篇，避免右侧 2/3 大片空白
    if (docs.length && (!currentDoc || !docs.some(d => d.name === currentDoc))) {
      void openDoc(docs[0].name);
    }
  } catch (e) {
    renderDocsEmpty("文档列表加载失败：" + e.message);
  }
}

// 删除一份会话文档：调 DELETE 接口 → 刷新列表；删的是右侧正展示的那份就清空视图。
// openDoc 会给列表项打 .active 且 data-name 即文件名，据此判断"开的是不是它"。
async function deleteDoc(name) {
  await api(`/api/sessions/${encodeURIComponent(currentSession)}/docs?name=${encodeURIComponent(name)}`,
    { method: "DELETE" });
  // 先判断再刷新：loadDocsList 会重建列表，被删项在新列表里已不存在
  const wasOpen = document.querySelector(`.docs-item[data-name="${CSS.escape(name)}"].active`);
  await loadDocsList();
  if (wasOpen) $("docs-view").innerHTML = '<div class="docs-empty">文档已删除。</div>';
}

function renderDocsEmpty(msg) {
  const view = $("docs-view");
  const list = $("docs-list");
  // 空态占满阅读区并隐藏目录列：否则提示会被挤在 176px 的目录栏里，右边留一大片空白。
  const panel = $("docs-panel");
  if (panel) panel.classList.add("docs-empty-state");
  if (list) list.innerHTML = "";
  if (view) {
    view.innerHTML = "";
    const d = document.createElement("div");
    d.className = "docs-empty";
    d.textContent = msg;
    view.appendChild(d);
  }
}

function fmtDocTime(t) {
  if (!t) return "";
  const d = new Date(t * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 当前打开的文档原文（供头部「复制 / 下载」使用）。切换文档或清空面板时重置。
let currentDoc = null;

// 头部两个动作按钮的可用态：没有打开文档时置灰。
function syncDocActions() {
  const on = !!(currentDoc && currentDoc.content);
  for (const id of ["docs-copy", "docs-download"]) {
    const b = $(id);
    if (b) b.disabled = !on;
  }
}

// 📋 复制当前文档：同时写 Markdown 原文（粘贴到聊天框/编辑器）与文件本体
// （DownloadURL → Chrome/Edge 下可粘贴到 Finder/资源管理器变成 .md 文件；
//  Safari/Firefox 不支持该类型，会退化为纯文本，属预期降级）。
async function copyCurrentDoc() {
  const doc = currentDoc;
  if (!doc || !doc.content) return;
  const btn = $("docs-copy");
  let ok = false;
  const blobUrl = URL.createObjectURL(new Blob([doc.content], { type: "text/markdown" }));
  try {
    if (navigator.clipboard && window.ClipboardItem) {
      const item = new ClipboardItem({
        "text/plain": new Blob([doc.content], { type: "text/plain" }),
        "text/markdown": new Blob([doc.content], { type: "text/markdown" }),
        "text/html": new Blob(
          [`<a href="${blobUrl}">${doc.name}</a>`], { type: "text/html" }),
      });
      await navigator.clipboard.write([item]);
      ok = true;
    } else {
      ok = copyText ? await copyText(doc.content) : false;
    }
  } catch (e) {
    ok = copyText ? await copyText(doc.content) : false;
  }
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  if (btn) {
    btn.innerHTML = ico(ok ? "check" : "x");
    setTimeout(() => { btn.innerHTML = ico("copy"); }, 1200);
  }
  toast(ok ? "已复制：可粘贴为文件，或粘贴为文本" : "复制失败：浏览器拒绝了剪贴板访问",
    ok ? "success" : "error");
}

// ⬇ 下载当前文档：浏览器存成本地 .md 文件（不动后端）。
function downloadCurrentDoc() {
  const doc = currentDoc;
  if (!doc || !doc.content) return;
  const url = URL.createObjectURL(new Blob([doc.content], { type: "text/markdown" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = doc.name || "document.md";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// 打开一份文档：拉原文 → 渲染到右侧视图，并高亮列表项。
async function openDoc(name) {
  if (!currentSession) return;
  const view = $("docs-view");
  if (!view) return;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(currentSession)}`
      + `/docs?name=${encodeURIComponent(name)}`);
    view.replaceChildren(renderMarkdown(data.content || ""));
    currentDoc = { name: data.name || name, content: data.content || "" };
    syncDocActions();
  } catch (e) {
    currentDoc = null;
    syncDocActions();
    const err = document.createElement("div");
    err.className = "docs-empty";
    err.textContent = "文档打开失败：" + e.message;
    view.replaceChildren(err);
  }
  document.querySelectorAll(".docs-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.name === name);
  });
}

// doc_created 事件：刷新列表、展开面板、打开新文档。
function onDocCreated(name) {
  if (window.SidePane?.hasTab("docs")) window.SidePane.open("docs");
  else window.SidePane?.toggleHosted("docs");
  loadDocsList().then(() => { if (name) openDoc(name); });
  if (name) toast(`已生成文档《${name}》`);
}

// ---------- 🌐 浏览器栏：agent 内置浏览器的实时截图流 ----------
// 与文档栏同一时刻只开一个：browser_shot 到达时收起文档栏（反之亦然）。
// 截图本体走 /api/sessions/<sid>/browser/shot 接口按需拉取，事件里只带 URL。

function browserPanelEl() { return $("browser-panel"); }

let _lastBrowserWasOpen = false;
function onBrowserState(state) {
  const wasOpen = _lastBrowserWasOpen;
  _lastBrowserWasOpen = !!(state && state.open);
  renderBrowserState(state);
  // Agent 请求人工接管（登录/滑块）或首次启动沙箱浏览器时，自动打开右侧浏览器标签方便实时观看与协同
  if (state && state.open && (state.takeover_reason || !wasOpen)) {
    if (window.SidePane?.hasTab("browser")) window.SidePane.open("browser");
    else if (window.SidePane?.toggleHosted) {
      const p = browserPanelEl();
      if (!p || p.classList.contains("hidden")) window.SidePane.toggleHosted("browser");
    }
    if (state.takeover_reason) toast("浏览器等待人工接管：" + state.takeover_reason);
  }
}

// 用户主动开关浏览器面板（唯一入口）。打开时与文档栏互斥，沿用原有约定。
function toggleBrowserPanel() {
  if (window.SidePane?.toggleHosted("browser")) { void refreshBrowserState(); return; }
  const panel=browserPanelEl();
  if(!panel)return;
  if(panel.classList.contains("hidden")) {
    panel.classList.remove("hidden");
    void refreshBrowserState();
  } else {
    panel.classList.add("hidden");
  }
}
function renderBrowserState(state) {
  window.BrowserView?.onState(state);
  // 手动入口：agent 有浏览器在跑才显示且可点；也可随时从右侧栏「+」新建浏览器标签
  const chip=$("browser-chip");
  if(chip) { chip.hidden = !state?.open; chip.disabled = !state?.open || currentSessionArchived; }
}
async function refreshBrowserState() {
  const sid=currentSession,view=sessionViewVersion,token=authToken;
  if(!sid || !token)return;
  try {
    const state=await api(`/api/sessions/${encodeURIComponent(sid)}/browser`);
    if(sid!==currentSession || view!==sessionViewVersion || token!==authToken)return;
    renderBrowserState(state);
  } catch(error) { /* 静默降级，由 BrowserView WebSocket 接管状态提示 */ }
}
// 面板关闭时低频探一次，点亮底部 chip；面板打开时由 BrowserView WebSocket 实时推帧。
let browserIdleTicks=0;
setInterval(()=>{
  if(document.hidden)return;
  if(!browserPanelEl()?.classList.contains("hidden")) return;
  if(++browserIdleTicks>=10){ browserIdleTicks=0; void refreshBrowserState(); }
},3000);
function closeBrowserPanel() {if (window.SidePane?.closeHosted("browser")) return; browserPanelEl()?.classList.add("hidden");}
function resetBrowserPanel() {
  if (!window.SidePane?.hasTab("browser")) closeBrowserPanel();
  window.BrowserView?.onSessionChange();
}

// ---------------------------------------------------------------------------
// 归档区：任务栏"🗄 归档"入口 → 浮窗列出已归档任务，提供 恢复 / 删除（二次确认弹窗）
// ---------------------------------------------------------------------------

async function loadArchiveCount() {
  try {
    const list = await api("/api/sessions?archived=1");
    const n = Array.isArray(list) ? list.length : 0;
    const badge = $("archive-count");
    badge.textContent = n;
    badge.hidden = n === 0;
  } catch (e) { /* 后端未就绪不打扰 */ }
}

// 归档区的组折叠态：与主列表 collapsedGroups 分开存，互不干扰
const archCollapsedGroups = new Set();

// --- 归档区批量模式：勾选多行后一键恢复 / 删除 ---
let archBatchMode = false;
let archBatchSel = new Set();   // 勾选的会话 id；全选/组头全选都写这里
let archListIds = [];           // 最近一次渲染的归档列表 id 顺序（全选用）
// 关浮窗/退出管理态时清空，避免下次打开残留上次的勾选
function exitArchBatch() {
  archBatchMode = false;
  archBatchSel.clear();
  $("archive-batch-bar").classList.add("hidden");
  $("archive-batch").textContent = "管理";
}

async function renderArchiveList() {
  const ul = $("archive-list");
  // 先取数据、在内存里把新列表构建完，再一次性替换 DOM：
  // 避免先清空再等接口导致浮窗内容闪空白
  let list = [];
  try { list = await api("/api/sessions?archived=1"); } catch (e) { return; }
  // 批量态下清掉已不在列表里的 id（恢复/删除成功后勾选残留会导致计数虚高）
  if (archBatchMode) {
    const alive = new Set(list.map(s => s.id));
    for (const id of [...archBatchSel]) if (!alive.has(id)) archBatchSel.delete(id);
  }
  archListIds = list.map(s => s.id);  // 「全选」直接用这份数据，不去 DOM 里抠
  const fresh = document.createDocumentFragment();
  if (!Array.isArray(list) || !list.length) {
    const li = document.createElement("li");
    li.className = "archive-empty";
    li.textContent = "（暂无归档任务）";
    fresh.appendChild(li);
    ul.replaceChildren(fresh);
    return;
  }
  // 与主列表同款的项目分组：workspace 目录名为组名，空 workspace 进"其他"垫底。
  // 归档组头不放「＋」（归档区里新建任务语义不通），其余（折叠/排序/退化平铺）照搬。
  const groups = new Map();
  for (const s of list) {
    const name = s.workspace ? (s.workspace.replace(/\/+$/, "").split("/").pop() || "项目") : null;
    const key = name || "__other__";
    if (!groups.has(key)) groups.set(key, { label: name || "其他", items: [] });
    groups.get(key).items.push(s);
  }
  const keys = [...groups.keys()].filter(k => k !== "__other__").sort(
    (a, b) => groups.get(a).label.localeCompare(groups.get(b).label, "zh"));
  if (groups.has("__other__")) keys.push("__other__");
  // 唯一的组是"其他"时不显示组头（退化平铺）；组头显示与否决定能否折叠隐藏条目
  const onlyOneGroup = keys.length === 1;
  for (const key of keys) {
    const g = groups.get(key);
    const showHead = !(onlyOneGroup && key === "__other__");
    if (showHead) {
      const head = document.createElement("li");
      head.className = "group-head";
      const collapsed = archCollapsedGroups.has(key);
      const text = document.createElement("span");
      text.className = "gh-label";
      text.innerHTML = ico(collapsed ? "chevron-right" : "chevron-down") +
        ico(key === "__other__" ? "messages-square" : "folder") +
        "<span>" + esc(`${g.label}（${g.items.length}）`) + "</span>";
      text.addEventListener("click", (e) => {
        // 阻止冒泡到 document 的"点浮窗外关闭"监听：重建后 e.target 已脱离
        // 浮窗树，会被误判为外部点击而关掉浮窗
        e.stopPropagation();
        collapsed ? archCollapsedGroups.delete(key) : archCollapsedGroups.add(key);
        renderArchiveList();
      });
      head.appendChild(text);
      // 批量态：组头右侧加「全选」——只勾本组（跨组混选时用户容易误删别的项目）
      if (archBatchMode && !collapsed) {
        const all = document.createElement("button");
        const allSel = g.items.every(s => archBatchSel.has(s.id));
        all.className = "ab-btn";
        all.textContent = allSel ? "取消全选" : "全选";
        all.addEventListener("click", (e) => {
          e.stopPropagation();
          for (const s of g.items) allSel ? archBatchSel.delete(s.id) : archBatchSel.add(s.id);
          renderArchiveList();
        });
        head.appendChild(all);
      }
      fresh.appendChild(head);
    }
    if (showHead && archCollapsedGroups.has(key)) continue;
    for (const s of g.items) fresh.appendChild(archiveRow(s));
  }
  ul.replaceChildren(fresh);  // 一次替换，无中间空白帧
  // 批量态：操作条常驻浮窗底部，计数随勾选联动
  if (archBatchMode) {
    $("archive-batch-bar").classList.remove("hidden");
    $("archive-batch-count").textContent = `已选 ${archBatchSel.size}`;
    $("archive-batch-all").textContent =
      archBatchSel.size && archBatchSel.size === list.length ? "取消全选" : "全选";
  }
}

function archiveRow(s) {
  const li = document.createElement("li");
  li.className = "archive-item";
  li.title = s.title || "";
  // 批量态：行首勾选框替换单行的恢复/删除按钮；行点击=切换勾选（不再切会话）
  if (archBatchMode) {
    li.classList.add("batch");
    if (archBatchSel.has(s.id)) li.classList.add("selected");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "arch-check";
    check.checked = archBatchSel.has(s.id);
    check.addEventListener("click", (e) => e.stopPropagation());  // 勾选框自己处理，避免行点击二次触发
    check.addEventListener("change", () => {
      check.checked ? archBatchSel.add(s.id) : archBatchSel.delete(s.id);
      renderArchiveList();
    });
    li.appendChild(check);
    li.addEventListener("click", () => {
      check.checked ? archBatchSel.delete(s.id) : archBatchSel.add(s.id);
      renderArchiveList();
    });
  }
  const title = document.createElement("div");
  title.className = "t-title";
  title.textContent = s.title || "新任务";
  const un = document.createElement("button");
  un.className = "arch-btn";
  un.innerHTML = ico("undo-2", 13) + "恢复";
  un.title = "恢复到任务列表";
  un.addEventListener("click", async (e) => {
    e.stopPropagation();
    try {
      await api(`/api/sessions/${encodeURIComponent(s.id)}/unarchive`, { method: "POST" });
      toast("已恢复到任务列表");
      // 恢复的是当前正打开的归档任务：输入框随之解锁
      if (currentSession === s.id) setComposerArchived(false);
      await renderArchiveList();
      loadSessions();
      loadArchiveCount();
    } catch (err) { toast("恢复失败：" + err.message); }
  });
  const del = document.createElement("button");
  del.className = "arch-btn del";
  del.innerHTML = ico("trash-2");
  del.title = "删除任务（不可恢复）";
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    openArchiveDelete(s.id, s.title);
  });
  li.append(title, un, del);
  // 点击任务行 = 切到该会话查看内容（方案 A）。批量态下行点击已被上面的
  // 勾选逻辑接管（return 前各自注册），这里再挂会叠加触发，必须跳过。
  if (!archBatchMode) {
    li.addEventListener("click", () => {
      toggleArchivePop();  // 先收起归档浮窗，再切会话
      switchSession(s.id);
    });
  }
  return li;
}

let pendingDeleteSid = null;

function openArchiveDelete(sid, title) {
  pendingDeleteSid = sid;
  $("archive-del-text").textContent =
    `确定删除「${title || "新任务"}」吗？该任务的全部消息、附件与文档将被永久删除，不可恢复。`;
  $("archive-del-mask").classList.remove("hidden");
}

function closeArchiveDelete() {
  // 【两个 pending 一起清】这个弹窗同时服务单删与批量删，靠 pendingDeleteIds
  // 是否为空分流（见 archive-del-confirm）。只清其中一个＝状态残留：
  // 取消批量删后 pendingDeleteIds 仍在 → 之后点任意一条单删都会被判成"批量"，
  // 删掉的是【那批已被取消的 id】，而用户真正要删的那条安然无恙（且删除不可恢复）。
  //
  // 清在这里而不是各调用点：本函数是所有关闭路径的必经之地（取消按钮、点遮罩、
  // 确认后收尾）。逐处清就会漏——历史上正是"遮罩路径只调了本函数的一半动作"
  // 才出的事。放在这里，新增关闭入口自动正确。
  pendingDeleteSid = null;
  pendingDeleteIds = null;
  $("archive-del-mask").classList.add("hidden");
}

async function confirmArchiveDelete() {
  const sid = pendingDeleteSid;
  if (!sid) return;
  closeArchiveDelete();
  try {
    await api(`/api/sessions?session_id=${encodeURIComponent(sid)}`, { method: "DELETE" });
    toast("已删除任务");
    if (currentSession === sid) { newTask(); setComposerArchived(false); }
    await renderArchiveList();
    loadArchiveCount();
  } catch (e) { toast("删除失败：" + e.message, "error"); }
}

function toggleArchivePop() {
  const pop = $("archive-pop");
  const opening = pop.classList.contains("hidden");
  pop.classList.toggle("hidden");
  if (opening) {
    exitArchBatch();      // 每次打开都是干净的非批量态（也清掉上次的勾选）
    renderArchiveList();
  }
}

// --- 批量恢复 / 批量删除 ---

async function archBatchRestore() {
  const ids = [...archBatchSel];
  if (!ids.length) return toast("先勾选要恢复的任务");
  try {
    const r = await api("/api/sessions/unarchive", {
      method: "POST", body: JSON.stringify({ ids }),
      headers: { "Content-Type": "application/json" },
    });
    toast(r.skipped ? `已恢复 ${r.restored} 个（${r.skipped} 个无权限跳过）`
                    : `已恢复 ${r.restored} 个到任务列表`);
    // 恢复的可能包含当前正打开的归档任务：输入框随之解锁
    if (ids.includes(currentSession)) setComposerArchived(false);
    await renderArchiveList();   // 勾选残留会在渲染前被清掉
    loadSessions();
    loadArchiveCount();
  } catch (e) { toast("批量恢复失败：" + e.message); }
}

// 批量删除走与单删同一个确认弹窗：pendingDeleteSid 存不下多个 id，
// 用 null 之外的数组形态区分（confirmArchiveDelete 里分流）。
let pendingDeleteIds = null;

function archBatchDelete() {
  const ids = [...archBatchSel];
  if (!ids.length) return toast("先勾选要删除的任务");
  pendingDeleteIds = ids;
  $("archive-del-text").textContent =
    `确定删除选中的 ${ids.length} 个任务吗？它们的全部消息、附件与文档将被永久删除，不可恢复。`;
  $("archive-del-mask").classList.remove("hidden");
}

async function archBatchDeleteConfirm() {
  const ids = pendingDeleteIds || [];
  pendingDeleteIds = null;
  $("archive-del-mask").classList.add("hidden");
  if (!ids.length) return;
  try {
    const r = await api("/api/sessions", {
      method: "DELETE", body: JSON.stringify({ ids }),
      headers: { "Content-Type": "application/json" },
    });
    toast(r.skipped ? `已删除 ${r.deleted} 个（${r.skipped} 个无权限跳过）`
                    : `已删除 ${r.deleted} 个任务`);
    if (ids.includes(currentSession)) { newTask(); setComposerArchived(false); }
    await renderArchiveList();
    loadArchiveCount();
  } catch (e) { toast("批量删除失败：" + e.message); }
}

// --- 行内「确认」后的真正归档：成功只 toast 提示（不再弹成功弹窗），
// 恢复走归档区的「↩ 恢复」，删除走归档区的确认弹窗 ---
async function doArchiveSession(sid) {
  try {
    await api(`/api/sessions/${encodeURIComponent(sid)}/archive`, { method: "POST" });
    if (currentSession === sid) {
      newTask();  // 归档了当前打开的任务：回到新建态
      setComposerArchived(false);  // 新建态输入框恢复可用
    }
    toast("已归档，可在归档区查看或恢复");
    loadSessions();
    loadArchiveCount();
  } catch (err) { toast("归档失败：" + err.message); }
}

bind("archive-btn", "click", toggleArchivePop);
bind("archive-close", "click", () => { exitArchBatch(); toggleArchivePop(); });
bind("archive-del-cancel", "click", () => { pendingDeleteIds = null; closeArchiveDelete(); });
// 同一个确认弹窗服务单删与批量删：批量发起时 pendingDeleteIds 非空 → 走批量分支
bind("archive-del-confirm", "click", () => {
  pendingDeleteIds ? archBatchDeleteConfirm() : confirmArchiveDelete();
});
// 「管理」进入/退出批量态：进入时操作条出现由 renderArchiveList 负责
bind("archive-batch", "click", () => {
  archBatchMode = !archBatchMode;
  if (!archBatchMode) archBatchSel.clear();
  $("archive-batch").textContent = archBatchMode ? "退出管理" : "管理";
  $("archive-batch-bar").classList.toggle("hidden", !archBatchMode);
  renderArchiveList();
});
bind("archive-batch-all", "click", () => {
  // 全选 = 当前列表里的所有归档任务；已有勾选时按钮文案是"取消全选"→清空
  if (archBatchSel.size) archBatchSel.clear();
  else for (const id of archListIds) archBatchSel.add(id);
  renderArchiveList();
});
bind("archive-batch-restore", "click", archBatchRestore);
bind("archive-batch-del", "click", archBatchDelete);
bind("archive-batch-cancel", "click", () => { exitArchBatch(); renderArchiveList(); });
bind("archive-del-mask", "click", (e) => { if (e.target.id === "archive-del-mask") closeArchiveDelete(); });
// 点浮窗外区域收起归档浮窗（确认弹窗不受影响，它 z-index 更高且自带遮罩）
document.addEventListener("click", (e) => {
  const pop = $("archive-pop");
  if (pop.classList.contains("hidden")) return;
  if (pop.contains(e.target) || e.target.closest("#archive-btn")) return;
  pop.classList.add("hidden");
});
// 归档计数在 boot() 登录后触发（避免未登录首屏出现 401）

// ---------- 记忆面板（个人层 / 项目层） ----------
// 记忆 v2 之前用户看不到也改不了记忆；这个面板是第一个给人用的入口。
// 纯逻辑（时间格式、条目装饰、文件名校验）在 memory_view.js，可单测。
let memLayer = "personal";
let memCache = { personal: [], project: [] };

function memoryPopEl() { return $("memory-pop"); }

function toggleMemoryPanel() {
  const p = memoryPopEl();
  if (!p) return;
  if (p.classList.contains("hidden")) {
    p.classList.remove("hidden");
    loadMemory(memLayer);
  } else {
    p.classList.add("hidden");
  }
}

function closeMemoryPanel() {
  const p = memoryPopEl();
  if (p) p.classList.add("hidden");
}

function switchMemoryLayer(layer) {
  memLayer = layer;
  for (const t of document.querySelectorAll(".mp-tab")) {
    t.classList.toggle("active", t.dataset.layer === layer);
  }
  hideMemoryEditor();
  // 每次切换都重新拉：两层的内容不同（项目层依赖当前会话的工作区），
  // 且用户可能在别处（如切了会话）改了它。只渲染缓存会显示错误的层。
  loadMemory(layer);
}

function memoryQs(layer) {
  // 项目层要靠会话解析工作区；个人层不需要，但带上无害（后端会校验归属）
  const parts = [`layer=${encodeURIComponent(layer)}`];
  if (layer === "project" && currentSession) {
    parts.push(`session_id=${encodeURIComponent(currentSession)}`);
  }
  return parts.join("&");
}

async function loadMemory(layer) {
  const p = memoryPopEl();
  if (!p || p.classList.contains("hidden")) return;
  memLayer = layer;
  for (const t of document.querySelectorAll(".mp-tab")) {
    t.classList.toggle("active", t.dataset.layer === layer);
  }
  $("mp-desc").textContent = MemoryView.layerDesc(layer);
  const list = $("mp-list");
  if (layer === "project" && !MemoryView.projectLayerAvailable(currentSession)) {
    list.innerHTML = "";
    renderMemoryEmpty("当前没有绑定工作区的会话，所以还没有项目记忆。个人记忆不受影响。");
    return;
  }
  renderMemoryEmpty("加载中…");
  try {
    const data = await api(`/api/memory?${memoryQs(layer)}`);
    memCache[layer] = data.memories || [];
    $("mp-hint").textContent = data.dir ? "" : "";
    refreshMemoryCounts();
    renderMemoryList();
  } catch (e) {
    renderMemoryEmpty("加载失败：" + e.message);
  }
}

function refreshMemoryCounts() {
  const c = MemoryView.counts(memCache.personal, memCache.project);
  const pe = $("mp-count-personal"), pr = $("mp-count-project");
  if (pe) pe.textContent = c.personal;
  if (pr) pr.textContent = c.project;
}

function renderMemoryEmpty(msg) {
  const list = $("mp-list");
  list.innerHTML = "";
  const li = document.createElement("li");
  li.className = "mp-empty";
  li.textContent = msg;
  list.appendChild(li);
}

function renderMemoryList() {
  const list = $("mp-list");
  const rows = memCache[memLayer] || [];
  list.innerHTML = "";
  if (!rows.length) {
    renderMemoryEmpty(memLayer === "personal"
      ? "个人记忆还是空的。把「你这个人的偏好」放这里——换任何项目都跟着你。"
      : "本项目还没有记忆。把「这个代码库的事实」放这里。");
    return;
  }
  for (const raw of rows) {
    const m = MemoryView.decorate(raw);
    const li = document.createElement("li");
    li.className = "mp-row" + (m.uncurated ? " uncurated" : "")
                 + (m.deprecated ? " deprecated" : "");

    const main = document.createElement("div");
    main.className = "mp-row-main";
    const title = document.createElement("div");
    title.className = "mp-row-file";
    title.textContent = m.file;
    const desc = document.createElement("div");
    desc.className = "mp-row-desc";
    desc.textContent = m.desc;
    main.append(title, desc);

    const meta = document.createElement("div");
    meta.className = "mp-row-meta";
    const bits = [];
    if (m.type) bits.push(m.type);
    if (m.deprecated) bits.push("已作废（不注入）");
    if (m.sensitive) bits.push("含敏感信息（不注入）");
    if (m.when) bits.push(m.when);
    meta.textContent = bits.join(" · ");
    main.appendChild(meta);
    if (m.excerpt) {
      const ex = document.createElement("div");
      ex.className = "mp-row-excerpt";
      ex.textContent = m.excerpt;
      main.appendChild(ex);
    }

    const acts = document.createElement("div");
    acts.className = "mp-row-acts";
    acts.append(
      memAct("编辑", "mp-act", () => openMemoryEditor(raw)),
      memAct(memLayer === "personal" ? "移到项目层" : "移到个人层", "mp-act",
             () => moveMemoryEntry(m.file, memLayer)),
      memAct("删除", "mp-act danger", () => deleteMemoryEntry(m.file, memLayer)),
    );
    li.append(main, acts);
    list.appendChild(li);
  }
}

function memAct(label, cls, fn) {
  const b = document.createElement("button");
  b.className = cls;
  b.textContent = label;
  b.onclick = (e) => { e.stopPropagation(); fn(); };
  return b;
}

function openMemoryEditor(entry) {
  const ed = $("mp-editor");
  ed.classList.remove("hidden");
  $("mp-error").textContent = "";
  $("mp-name").value = entry ? entry.file : "";
  $("mp-name").disabled = !!entry;  // 改名 = 新建一条，容易搞出重复；只允许改内容
  $("mp-desc-input").value = entry ? (entry.description || "") : "";
  ed.dataset.file = entry ? entry.file : "";
  if (entry) {
    api(`/api/memory?${memoryQs(memLayer)}&name=${encodeURIComponent(entry.file)}`)
      .then((d) => { $("mp-content").value = d.body || ""; })
      .catch((e) => { $("mp-error").textContent = "读取失败：" + e.message; });
  } else {
    $("mp-content").value = "";
  }
  ($("mp-content")).focus();
}

function hideMemoryEditor() {
  const ed = $("mp-editor");
  if (ed) { ed.classList.add("hidden"); ed.dataset.file = ""; }
}

async function saveMemoryEntry() {
  const ed = $("mp-editor");
  const name = ($("mp-name").value || "").trim();
  const err = MemoryView.checkName(name);
  if (err) { $("mp-error").textContent = err; return; }
  const body = {
    layer: memLayer,
    name,
    body: $("mp-content").value,
    description: ($("mp-desc-input").value || "").trim(),
  };
  if (memLayer === "project") body.session_id = currentSession;
  try {
    await api("/api/memory", { method: "POST", body: JSON.stringify(body) });
    hideMemoryEditor();
    await loadMemory(memLayer);
  } catch (e) {
    $("mp-error").textContent = e.message;
  }
}

async function deleteMemoryEntry(file, layer) {
  if (!confirm(`删除记忆「${file}」？\n\n这条记忆会从模型以后看到的记忆里消失。`)) return;
  try {
    const data = await api(`/api/memory/${encodeURIComponent(file)}?${memoryQs(layer)}`,
                           { method: "DELETE" });
    if (currentSession && layer === "project") { /* 保持当前层 */ }
    await loadMemory(layer);
  } catch (e) {
    alert("删除失败：" + e.message);
  }
}

async function moveMemoryEntry(file, fromLayer) {
  const toLayer = fromLayer === "personal" ? "project" : "personal";
  const toName = toLayer === "personal" ? "个人记忆（任何项目都生效）" : "项目记忆（只在本项目）";
  if (!confirm(`把「${file}」移到${toName}？`)) return;
  const body = { name: file, from: fromLayer, to: toLayer };
  if (currentSession) body.session_id = currentSession;
  try {
    await api("/api/memory/move", { method: "POST", body: JSON.stringify(body) });
    // 两层都可能变化，各拉一次以保证计数准确
    memCache[fromLayer] = (await api(`/api/memory?${memoryQs(fromLayer)}`).catch(() => ({ memories: [] }))).memories || [];
    memCache[toLayer] = (await api(`/api/memory?${memoryQs(toLayer)}`).catch(() => ({ memories: [] }))).memories || [];
    refreshMemoryCounts();
    renderMemoryList();
  } catch (e) {
    alert("搬移失败：" + e.message);
  }
}

// 绑定右侧意图偏航浮窗「一键纠偏」：运行中直接作为 Steer 发给当前智能体，空闲则直接发送
window.addEventListener("DOMContentLoaded", () => {
  window.ComposerDockUI?.configure({
    apiFetch: api,
    getWorkspace: () => (typeof currentWsPath === "string" ? currentWsPath : ""),
  });
  window.IntentGuardUI?.setSteerHandler((text, sid) => {
    if (!text) return;
    if (sid && sid !== currentSession) return;
    if (streaming && currentSession) {
      api(`/api/sessions/${encodeURIComponent(currentSession)}/inputs`, {
        method: "POST",
        body: JSON.stringify({ text, mode: "steer" }),
      }).then(() => {
        window.ConversationInputsUI?.sync?.();
      }).catch(() => {
        inputEl.value = text;
        send();
      });
    } else {
      inputEl.value = text;
      send();
    }
  });

  // 助手回答与文档内嵌图片：点击直接全屏放大预览
  document.addEventListener("click", (e) => {
    const img = e.target && e.target.closest
      ? e.target.closest(".bubble.md img, .bubble.assistant img, .docs-view img")
      : null;
    if (!img || !img.src || document.body.classList.contains("evo-picking-el")) return;
    let lb = document.getElementById("evo-lightbox");
    if (!lb) {
      lb = document.createElement("div");
      lb.id = "evo-lightbox";
      lb.className = "evo-lightbox hidden";
      lb.innerHTML = '<img alt="图片预览" />';
      lb.addEventListener("click", () => lb.classList.add("hidden"));
      document.body.appendChild(lb);
    }
    const lbImg = lb.querySelector("img");
    if (lbImg) lbImg.src = img.currentSrc || img.src;
    lb.classList.remove("hidden");
  });
});
