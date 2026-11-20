// ---------- 会话栏显示偏好：文件夹顺序 + 折叠（本浏览器持久化） ----------
// R2 拆文件：从 app.js 搬出。这块是**纯逻辑**——只读写 localStorage 里的
// sessionSidebarPrefs、算个排序，"想改 DOM"的部分仍由 app.js 做，所以可以直接单测
// （原先混在大文件里，只能靠手点侧栏验证）。
//
// 为什么只在这里存、不进库：文件夹顺序/折叠都是"这个窗口怎么看列表"，不是
// 任务数据；换设备/清缓存无非回到默认（最近更新降序、全展开），不会丢任务。
// 项目文件夹本身不是实体，标识就是目录名（组键），所以顺序表里存组键。

const SidebarPrefs = (() => {
  const KEY = "sessionSidebarPrefs";
  const GROUP_ORDER_MAX = 500;   // 顺序表上限：防 localStorage 被历史项目名无限撑大
  const UNGROUPED_KEY = "__other__";  // "其他"组：固定垫底，不可拖动

  function read() {
    const prefs = { order: [], collapsed: [] };
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || "null");
      if (raw && Array.isArray(raw.order)) prefs.order = raw.order.filter(k => typeof k === "string");
      if (raw && Array.isArray(raw.collapsed)) prefs.collapsed = raw.collapsed.filter(k => typeof k === "string");
      // 顺序表截断到上限：手改/旧版本留下的超长表不该拖慢每次渲染
      prefs.order = prefs.order.slice(0, GROUP_ORDER_MAX);
    } catch (e) { /* 损坏的偏好当作没有：默认顺序/展开，不影响任务数据 */ }
    return prefs;
  }

  function write(prefs) {
    try { localStorage.setItem(KEY, JSON.stringify(prefs)); return true; }
    catch (e) { return false; }   // 配额满/隐私模式：本次会话内仍然生效，只是刷新后回到默认
  }

  /**
   * 按保存的顺序排列项目组：保存过的按保存次序在前，没保存过的（新项目）按名排在其后。
   * 这样"新建项目"永远出现在列表末尾而不是插进老项目中间，用户上次摆的次序也不被打乱。
   * @param {Map<string,string>} labels 组键 → 显示名
   * @param {string[]} order 保存的顺序
   */
  function orderGroups(labels, order) {
    const rank = new Map(order.map((key, i) => [key, i]));
    const known = [...rank.keys()].filter(k => labels.has(k));
    const unknown = [...labels.keys()].filter(k => !rank.has(k)).sort(
      (a, b) => labels.get(a).localeCompare(labels.get(b), "zh"));
    return [...known, ...unknown];
  }

  /**
   * 只对"完整顺序"（拖拽后的实际可拖动组）落盘：与拖动事件共用同一套相邻计算，
   * 保证相邻两项一定能换位——否则下一次加载会算出不同的起点，顺序看着"没生效"。
   * 返回写入后的 prefs（测试用），未写盘时返回 null。
   */
  function saveOrder(prefs, keys) {
    const movable = keys.filter(k => k !== UNGROUPED_KEY).slice(0, GROUP_ORDER_MAX);
    // 只剩一个文件夹时不能把 order 清空：顺序里已不存在的键会被 orderGroups 过滤，
    // 但用户之前摆好的相对次序要留着（项目换回来时才不乱）
    if (!(movable.length > 1 || prefs.order.length === 0)) return null;
    const next = { ...prefs, order: movable };
    write(next);
    return next;
  }

  /** 折叠集合 → 可落盘的数组（截断到上限）。 */
  function saveCollapsed(prefs, collapsedSet) {
    const next = { ...prefs, collapsed: [...collapsedSet].slice(-GROUP_ORDER_MAX) };
    write(next);
    return next;
  }

  return { KEY, GROUP_ORDER_MAX, UNGROUPED_KEY, read, write, orderGroups, saveOrder, saveCollapsed };
})();

if (typeof module === "object" && module.exports) module.exports = { SidebarPrefs };
else if (typeof self !== "undefined") self.SidebarPrefs = SidebarPrefs;
