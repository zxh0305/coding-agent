// ---------- 卡住自证（状态） ----------
// 传输层有 seq 补发与重连，但「什么都没来」和「来得很慢」在界面上长得一样。
// 记录最近一次收到任何 SSE 事件的时刻，超过阈值就把状态条换成「仍在等待 N 秒」，
// 让「假死」变成可解释的等待，而不是一个转不完的圈。
// 阈值与判定逻辑在 stall_watch.js（可被 node --test 覆盖），这里只持有状态
// 判定阈值以 stall_watch.js 为唯一真相（它被 node --test 直接测）；浏览器里它一定
// 先于本文件加载。Node 单测没有 window，才回落到同一个字面量 45——两处都写 45 是
// 刻意的：若将来 stall_watch 改阈值，stall_runtime.test.mjs 会立刻红。
// R2 拆文件第 1 步：从 app.js 搬出。计时器句柄与 lastEventAt 同属一份状态，
// 所以 syncStallTimer 也收在这里——app.js 只传 streaming 与刷新回调，不再自己管定时器。
const STALL_HINT_SECONDS = (typeof window !== "undefined" && window.StallWatch?.STALL_HINT_SECONDS) ?? 45;

// 最近一次收到 SSE 事件的时刻。app.js 在事件回调里写它，本模块读它算"静默了几秒"。
let lastEventAt = Date.now();    // 最近一次收到 SSE 事件的时间戳（ms）

function noteEventActivity() {
  lastEventAt = Date.now();
}

function idleSeconds(now = Date.now()) {
  // 单测里没有 window，就直连 stall_watch 的同一份实现；正常运行时它挂在 window 上。
  const watch = typeof window !== "undefined" ? window.StallWatch : require("./stall_watch.js");
  return watch ? watch.idleSeconds(now, lastEventAt) : 0;
}

// 流式期间每秒刷新一次状态条，让「已 N 秒」会走；结束即停，不空转。
// onTick 由调用方给（app.js 传的是刷新状态条的函数），本模块不反向依赖任何 UI。
let stallTimer = null;           // 流式期间的秒数刷新定时器
function syncStallTimer(streaming, onTick) {
  if (streaming && !stallTimer) {
    stallTimer = setInterval(() => onTick(), 1000);
  } else if (!streaming && stallTimer) {
    clearInterval(stallTimer); stallTimer = null;
  }
}

// 浏览器里挂全局（与 StallWatch 同一命名习惯），Node 下（单测）走 module.exports。
// app.js 只经 window.StallRuntime 调用，不再直接读写 lastEventAt。
const StallRuntimeCore = { noteEventActivity, idleSeconds, syncStallTimer, STALL_HINT_SECONDS };
if (typeof module === "object" && module.exports) module.exports = StallRuntimeCore;
else if (typeof self !== "undefined") self.StallRuntime = StallRuntimeCore;
