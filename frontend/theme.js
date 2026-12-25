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
    } catch (e) { /* 无 meta 时忽略 */ }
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
  window.Theme = { get: get, set: set, apply: apply, isDark: isDark, resolved: resolved };
  apply();
})();
