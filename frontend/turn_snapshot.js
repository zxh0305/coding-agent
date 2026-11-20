// ---------- 进行中回合的快照：解析 / 应用 / 接入顺序 ----------
// R3 前端半边。后端 `GET /api/sessions/<sid>/turn` 返回的是一份**自洽**的回合
// 现场（是否在跑、起点、轮次、最近进展、待确认权限、已累积过程轨迹）。这里只做
// 三件事，全部可单测（不碰真实 DOM、不发请求）：
//
//   normalize(snap)            校验并归一出前端要用的字段（坏数据一律当 idle）
//   planApply(snap, view)      判断"该不该接管本地视图"：视图已指同一回合就不抢
//   attach(...)                先拿快照、再开流——把"先猜后补"改成"先拿事实"
//
// 为什么顺序重要：以前切回会话是"时钟先走（等 SSE 补发）→ 快照后到 → 局部打补丁"，
// 于是出现停止按钮停在发送态、过程卡不展开、计时从 0 重数。现在反过来：快照先到，
// 视图先画全，再开流；补发的重叠段由既有的 seq 闸门丢弃。

const TurnSnapshot = (() => {
  const STATES = new Set(["idle", "running", "waiting", "stopping", "done", "error", "interrupted"]);

  /**
   * 归一一份快照。任何缺字段/类型不对都退回 idle——宁可少画，不要画错
   * （错误的"运行中"会让用户以为发的消息没被接收）。
   */
  function normalize(snap) {
    const s = snap && typeof snap === "object" ? snap : {};
    const state = STATES.has(s.state) ? s.state : "idle";
    const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return {
      state,
      running: s.running === true && (state === "running" || state === "waiting" || state === "stopping"),
      userMid: typeof s.user_mid === "string" && s.user_mid ? s.user_mid : null,
      startedAt: num(s.started_at),
      elapsedS: num(s.elapsed_s),
      roundNo: num(s.round_no),
      progressAt: num(s.progress_at),
      idleS: num(s.idle_s),
      lastTool: s.last_tool && typeof s.last_tool === "object" ? s.last_tool : null,
      pendingPermission: s.pending_permission && typeof s.pending_permission === "object"
        ? s.pending_permission : null,
      trace: Array.isArray(s.running_trace) ? s.running_trace : null,
      checks: Array.isArray(s.checks) ? s.checks : [],
    };
  }

  /**
   * 该不该用这份快照接管本地视图？
   *
   *   running 且视图还没有指向任何回合        → 接管（画用户气泡 + 过程折条 + 停止态）
   *   running 且视图已指向**同一**用户回合    → 跳过（本页正在实时渲染它，重画会闪）
   *   running 且视图指向**另一个**回合        → 接管（服务端轮次更新，以服务端为准）
   *   不在跑                                   → 不接管（终态交给时间线与事件）
   *
   * @param {{userMid: string|null}} view  当前视图：activeTurnMid 与时间线里最后一条用户消息的 mid
   */
  function planApply(snap, view) {
    const s = normalize(snap);
    const viewMid = (view && view.turnMid) || null;
    if (!s.running) return { action: "ignore", reason: `state=${s.state}` };
    if (viewMid && s.userMid && viewMid !== s.userMid) {
      return { action: "supersede", reason: "服务端轮次与本地不同：以服务端为准" };
    }
    if (viewMid && s.userMid && viewMid === s.userMid) {
      return { action: "skip", reason: "本页正在实时渲染同一回合" };
    }
    return { action: "adopt", reason: "服务端有进行中回合，本地无对应视图" };
  }

  /**
   * 拼一份"可渲染的历史消息"：把快照的过程轨迹挂到本轮用户消息上。
   * 返回新数组（不就地改入参）：调用方拿它去走既有的 historyNode 渲染路径，
   * 与"刷新时后端在历史接口里带 running_trace"的形态完全一致。
   */
  function withRunningTrace(messages, snap) {
    const s = normalize(snap);
    const list = Array.isArray(messages) ? messages.slice() : [];
    if (!s.running || !s.trace || !s.trace.length || !s.userMid) return list;
    const idx = list.findIndex((m) => m && m.role === "user" && m.mid === s.userMid);
    if (idx < 0) return list;
    list[idx] = { ...list[idx], _runningTrace: s.trace, _runningStartedAt: s.startedAt };
    return list;
  }

  /** 状态条文案：把快照状态翻成用户能懂的一句话（与 refreshConversationHeader 同一口径）。 */
  function statusLabel(snap) {
    const s = normalize(snap);
    switch (s.state) {
      case "waiting": return { label: "等待你确认权限", state: "running" };
      case "stopping": return { label: "正在停止…", state: "running" };
      case "running": {
        const round = s.roundNo ? `第 ${s.roundNo} 轮` : "";
        const tool = s.lastTool && s.lastTool.name ? ` · ${s.lastTool.name}` : "";
        return { label: `正在处理${round ? " · " + round : ""}${tool}`, state: "running" };
      }
      case "done": return { label: "已完成（未查看）", state: "connected" };
      case "error": return { label: "上一轮出错（未查看）", state: "reconnecting" };
      case "interrupted": return { label: "上次运行被中断", state: "reconnecting" };
      default: return null;
    }
  }

  /**
   * 接入一个会话视图：**先拿快照，再开流**。
   *
   * @param {object} deps
   *   fetchSnapshot(sid) -> Promise<snap|null>   取 GET /turn（失败返回 null）
   *   apply(snap)        -> void                 把快照画到界面（调用方实现）
   *   openStream(sid)    -> void                 开 SSE
   *   isCurrent()        -> boolean              期间用户是否已切走
   */
  async function attach({ sid, fetchSnapshot, apply, openStream, isCurrent }) {
    let snap = null;
    try { snap = await fetchSnapshot(sid); } catch { snap = null; }
    if (isCurrent && !isCurrent()) return { skipped: true, snap: null };
    // apply 收到的是**原始响应**：归一化由调用方做（它还要拿原始字段做别的判断）。
    // 这里若先归一化再交出去，调用方再按 user_mid 等原始字段读就会全部落空——
    // 归一化后的对象键名是 camelCase（userMid），不是契约里的 snake_case。
    if (snap) apply(snap);
    openStream(sid);
    return { skipped: false, snap: normalize(snap) };
  }

  return { STATES, normalize, planApply, withRunningTrace, statusLabel, attach };
})();

if (typeof module === "object" && module.exports) module.exports = { TurnSnapshot };
else if (typeof self !== "undefined") self.TurnSnapshot = TurnSnapshot;
