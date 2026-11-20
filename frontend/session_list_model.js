// ---------- 会话列表：纯逻辑（分组 / 排序 / 拖动落位换算） ----------
// R2 拆文件：从 app.js 搬出。这一层**不碰 DOM**，输入是数据 + 几何信息，输出是
// "该把谁插到哪里"——拖动错位（插到自己旁边、跨组串位、松手顺序和看到的插入线
// 不一致）是这块历史上最常出的 bug，而它在原文件里只能靠手拖几次来发现。
//
// 与归档区列表的区别（刻意不合并）：归档区没有顺序表、不能拖动、组头没有「＋」，
// 组内也不按用户拖出的顺序排。两处的"看起来一样"只是外观，合并会为归档区引入
// 它不需要的顺序状态。

const SessionListModel = (() => {
  const UNGROUPED_KEY = "__other__";

  /**
   * 按工作区目录名分组。组内保持入参顺序（接口已按 updated 降序排好）。
   * @param {Array<{workspace?: string|null}>} list
   * @returns {Map<string, {label: string, items: any[]}>}
   */
  function groupSessions(list) {
    const groups = new Map();  // 组名 → sessions（保持原有顺序）
    for (const s of list) {
      const name = s.workspace ? (s.workspace.replace(/\/+$/, "").split("/").pop() || "项目") : null;
      const key = name || UNGROUPED_KEY;
      if (!groups.has(key)) groups.set(key, { label: name || "其他", items: [] });
      groups.get(key).items.push(s);
    }
    return groups;
  }

  /**
   * 组的显示次序：项目组按用户拖出的顺序（没拖过的按名），"其他"固定垫底。
   * @param {Map<string,{label:string}>} groups
   * @param {(labels: Map<string,string>, order: string[]) => string[]} orderGroups
   * @param {string[]} savedOrder
   */
  function orderedKeys(groups, orderGroups, savedOrder) {
    const projectKeys = [...groups.keys()].filter(k => k !== UNGROUPED_KEY);
    const keys = orderGroups(new Map(projectKeys.map(k => [k, groups.get(k).label])), savedOrder);
    if (groups.has(UNGROUPED_KEY)) keys.push(UNGROUPED_KEY);
    return keys;
  }

  /** 只有一个组且是"其他"时列表退化为平铺（没有组头、没有拖动抓手）。 */
  function isFlat(keys) {
    return keys.length === 1 && keys[0] === UNGROUPED_KEY;
  }

  /** 末尾空白落点应当归属的组：最后一个【看得见】的文件夹——末尾组折叠时不能指向空组。 */
  function tailGroupKey(keys, collapsedSet, onlyOneGroup) {
    const visible = keys.filter(k => !(collapsedSet.has(k) && !onlyOneGroup));
    return visible[visible.length - 1] || keys[keys.length - 1] || UNGROUPED_KEY;
  }

  /**
   * 把「源行 + 落点」换算成目标文件夹的完整任务顺序；null = 落到原处（不必落位）。
   * 源行本来就属于目标文件夹时先从原位置摘出来，再按落点插回，避免"插到自己旁边"
   * 造成的错位（这也是"拖动没反应"最常见的来源）。
   *
   * @param {string[]} rows        目标组当前的任务 id（DOM 顺序）
   * @param {boolean} sourceInGroup 源行是否本来就在目标组
   * @param {string} sid           被拖的任务 id
   * @param {{pos: "before"|"after"|"into", li: {dataset: {sid?: string}}}} target
   * @returns {string[]|null}      新顺序；与现状相同或数据已变时返回 null
   */
  function computeTaskOrder(rows, sourceInGroup, sid, target) {
    if (target.pos === "into" || !target.li?.dataset?.sid) return null;
    const i = sourceInGroup ? rows.indexOf(sid) : -1;
    const pool = rows.filter(id => id !== sid);
    const at = rows.indexOf(target.li.dataset.sid);
    if (at < 0) return null;   // 落点不在目标文件夹里（数据已变）：放弃，等下次重画
    let insertAt = target.pos === "after" ? at + 1 : at;
    if (i >= 0 && i < insertAt) insertAt -= 1;   // 源行先被摘走，落点序号随之左移
    insertAt = Math.max(0, Math.min(pool.length, insertAt));
    const order = [...pool.slice(0, insertAt), sid, ...pool.slice(insertAt)];
    return order.join() === rows.join() ? null : order;
  }

  /**
   * 按指针纵坐标算落点。几何信息由调用方传入（便于单测，不需要真实布局）：
   *   rows   [{sid, gkey, top, height}]        任务行（DOM 顺序）
   *   heads  [{gkey, top, bottom}]             组头
   *   tail   {gkey} | null                     末尾落点
   * 规则：指针落在组头范围内 → 拖进该组末尾；否则取"其上方的最后一行"，
   * 以行中线分前后；都没有时退到末尾落点。
   */
  function dropTarget({ rows, heads, tail, clientY }) {
    let best = null;
    for (const r of rows) {
      if (r.height === 0) continue;
      if (clientY < r.top) break;   // 已在上方：钳到它之前
      best = { row: r, pos: clientY < r.top + r.height / 2 ? "before" : "after", gkey: r.gkey || UNGROUPED_KEY };
    }
    for (const h of heads) {
      if (clientY >= h.top && clientY <= h.bottom) return { head: h, pos: "into", gkey: h.gkey };
    }
    if (best) return best;
    return tail ? { tail, pos: "into", gkey: tail.gkey || UNGROUPED_KEY } : null;
  }

  return { UNGROUPED_KEY, groupSessions, orderedKeys, isFlat, tailGroupKey, computeTaskOrder, dropTarget };
})();

if (typeof module === "object" && module.exports) module.exports = { SessionListModel };
else if (typeof self !== "undefined") self.SessionListModel = SessionListModel;
