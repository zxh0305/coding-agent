// ---------- 设备模式（桌面 / 手机） ----------
// 判定逻辑与 html[data-mode] 由 mode.js 负责（<head> 里先于本文件同步加载，
// 保证首帧渲染就带对模式），这里只读，不重复判定规则。
// R2 拆文件第 1 步：从 app.js 搬出。applyPlaceholder 有定义期副作用（写 placeholder、
// 监听 modechange），所以做成工厂由 app.js 在 DOMContentLoaded 时调用。
function isMobileMode() {
  const m = document.documentElement.dataset.mode;
  if (m) return m === "mobile";
  return window.CodingAgentMode ? window.CodingAgentMode.isMobile() : window.innerWidth <= 720;
}

// 输入框提示语随模式切换：手机没有 Shift 键，写"Shift+Enter 换行"只会让人困惑
const INPUT_PLACEHOLDER = {
  desktop: "输入问题或任务，Enter 发送（Shift+Enter 换行）",
  mobile: "输入问题或任务，点发送",
};
function createDeviceMode(deps) {
  const { $ } = deps;
  function applyPlaceholder() {
    const inputEl = $("input");
    if (!inputEl) return;
    const composer = document.querySelector(".composer");
    inputEl.placeholder = composer?.classList.contains("archived-locked")
      ? "该任务已归档（只读），恢复后可继续对话"
      : composer?.dataset.loading === "true"
        ? "正在加载对话，可以先输入，加载完成后发送"
        : composer?.dataset.streaming === "true"
          ? "继续输入以排队后续修改"
          : INPUT_PLACEHOLDER[isMobileMode() ? "mobile" : "desktop"];
  }
  applyPlaceholder();
  document.addEventListener("modechange", applyPlaceholder);
  return { applyPlaceholder };
}

// 浏览器在定义期就要有 isMobileMode / INPUT_PLACEHOLDER（其它模块首帧就可能调用），
// 所以这两个保持模块级；Node 侧（单测）同样经由这里拿到它们。
const DeviceModeCore = { isMobileMode, INPUT_PLACEHOLDER, createDeviceMode };
if (typeof module === "object" && module.exports) module.exports = DeviceModeCore;
else if (typeof self !== "undefined") Object.assign(self, DeviceModeCore);
