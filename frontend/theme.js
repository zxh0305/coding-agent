/* 主题切换（放在 <head> 里同步加载，先于样式表生效，避免首帧闪白/闪黑）。
 *
 *   window.Theme.get()        -> "light" | "dark" | "system"
 *   window.Theme.set(mode)    -> 持久化并立即应用；"system" 跟随系统偏好
 *   window.Theme.isDark()     -> 当前实际生效的是否为暗色
 *
 * 约定：html[data-theme="dark"] 由本脚本写入；theme.css 的暗色令牌全部挂在
 * 这个选择器上。localStorage 键名 "theme"。 */
(function () {
  "use strict";
  var KEY = "theme";
  var media = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
  function get() {
    try {
      var v = localStorage.getItem(KEY);
      return v === "light" || v === "dark" ? v : "system";
    } catch (e) { return "system"; }
  }
  function isDark() {
    var m = get();
    return m === "dark" || (m === "system" && !!(media && media.matches));
  }
  function apply() {
    var root = document.documentElement;
    var dark = isDark();
    if (dark) root.setAttribute("data-theme", "dark"); else root.removeAttribute("data-theme");
    root.setAttribute("data-theme-mode", get());
    // 让内嵌页面/原生控件也知道（如浏览器扩展、未来可能的 iframe 面板）
    try {
      var meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", dark ? "dark light" : "light dark");
    } catch (e) { /* 无 meta 时忽略 */ }
  }
  function set(mode) {
    try {
      if (mode === "system") localStorage.removeItem(KEY); else localStorage.setItem(KEY, mode);
    } catch (e) { /* 隐私模式下写不进：仅本次生效 */ }
    apply();
  }
  if (media) {
    var onChange = function () { if (get() === "system") apply(); };
    if (media.addEventListener) media.addEventListener("change", onChange);
    else if (media.addListener) media.addListener(onChange);
  }
  window.Theme = { get: get, set: set, apply: apply, isDark: isDark };
  apply();
})();
