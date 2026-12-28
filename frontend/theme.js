/* 主题切换（放在 <head> 里同步加载，先于样式表生效，避免首帧闪白/闪黑）。
 *
 *   window.Theme.get()        -> "light" | "warm" | "dark" | "system"
 *   window.Theme.set(mode)    -> 持久化并立即应用；"system" 跟随系统偏好
 *   window.Theme.isDark()     -> 当前实际生效的是否为暗色
 *   window.Theme.resolved()   -> 当前实际生效主题："light" | "warm" | "dark"
 *
 * 约定：html[data-theme="dark" | "warm"] 由本脚本写入；"light"（清晰冷灰）
 * 使用 :root 令牌。localStorage 键名 "theme"。 */
(function () {
  "use strict";
  var KEY = "theme";
  var VALID = { light: 1, warm: 1, dark: 1 };
  /* 与 theme.css 的 --sidebar-c 对齐：PWA 窗口标题栏与侧栏自然融为一体，切主题同步变色 */
  var THEME_COLORS = {
    light: "#f4f5f7",
    warm: "#f3f1eb",
    dark: "#111112"
  };
  var media = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
  function get() {
    try {
      var v = localStorage.getItem(KEY);
      return VALID[v] ? v : "system";
    } catch (e) { return "system"; }
  }
  function isDark() {
    var m = get();
    return m === "dark" || (m === "system" && !!(media && media.matches));
  }
  function resolved() {
    if (isDark()) return "dark";
    return get() === "warm" ? "warm" : "light";
  }
  function apply() {
    var root = document.documentElement;
    var r = resolved();
    var dark = r === "dark";
    if (r === "light") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", r);
    root.setAttribute("data-theme-mode", get());
    try {
      var meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", dark ? "dark light" : "light dark");
      var tc = document.querySelector('meta[name="theme-color"]');
      if (tc) tc.setAttribute("content", THEME_COLORS[r] || THEME_COLORS.light);
    } catch (e) { /* 无 meta 时忽略 */ }
  }
  function syncWco() {
    var root = document.documentElement;
    var wco = navigator.windowControlsOverlay;
    if (!wco || !wco.visible) {
      root.removeAttribute("data-wco");
      root.removeAttribute("data-wco-left");
      root.style.removeProperty("--wco-left");
      root.style.removeProperty("--wco-right");
      root.style.removeProperty("--wco-height");
      return;
    }
    var rect = wco.getTitlebarAreaRect ? wco.getTitlebarAreaRect() : null;
    var left = rect ? Math.max(0, Math.round(rect.x || 0)) : 0;
    var height = rect && rect.height ? Math.max(0, Math.round(rect.height)) : 38;
    var right = rect && window.innerWidth
      ? Math.max(0, Math.round(window.innerWidth - (rect.x || 0) - (rect.width || 0)))
      : 0;
    root.setAttribute("data-wco", "1");
    if (left > 0) root.setAttribute("data-wco-left", "1");
    else root.removeAttribute("data-wco-left");
    root.style.setProperty("--wco-left", left + "px");
    root.style.setProperty("--wco-right", right + "px");
    root.style.setProperty("--wco-height", height + "px");
  }
  function set(mode) {
    try {
      if (mode === "system" || !VALID[mode]) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, mode);
    } catch (e) { /* 隐私模式下写不进：仅本次生效 */ }
    apply();
  }
  if (media) {
    var onChange = function () { if (get() === "system") apply(); };
    if (media.addEventListener) media.addEventListener("change", onChange);
    else if (media.addListener) media.addListener(onChange);
  }
  if (navigator.windowControlsOverlay) {
    try {
      navigator.windowControlsOverlay.addEventListener("geometrychange", syncWco);
      window.addEventListener("resize", syncWco);
    } catch (e) { /* 忽略不支持事件监听的环境 */ }
    syncWco();
  }
  window.Theme = { get: get, set: set, apply: apply, isDark: isDark, resolved: resolved, syncWco: syncWco };
  apply();
})();
