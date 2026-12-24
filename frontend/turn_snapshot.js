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

  /**
   * 补发定性：拿到 caught_up 之后，本地"正在跑"的那个回合到底该收尾、继续，还是判中断。
   *
   * 这是"切回进行中回合"误判的最后一道关。以前只看两个本地旗标：
   *   caughtUp.running === false 且 本地 streaming → 判"回合死在了断线期间"
   * 但快照接管路径画的回合没有走 turn_start 落库，`historyCompletedMids` 里没有它，
   * 于是反复切会话会把它误判成过期回合、闪一下再复位。反过来也有坑：如果只信
   * "本地有某个在跑的回合"，那么客户端从回合中段断线、补发只给了一段没开头的
   * 尾巴时，就会把一个**已经结束**的回合当成仍在跑（生成中永远不消失）。
   *
   * 所以判断必须同时用上服务端给的两条事实（caught_up）：
   *   running        —— 服务端此刻是否有回合在跑
   *   user_mid       —— 那是哪一轮（本前端是否正在渲染它）
   *   mid_turn_start —— 补发起点是否落在回合中段（看不到 turn_start，不可据此断言结局）
   *
   * @returns {{action: "running"|"settle"|"interrupt"|"none", reason: string}}
   *   running   服务端仍在跑 → 保持生成中，计时以服务端起点为准
   *   settle    服务端没有在跑、且本地这一轮已被补发/时间线证实结束 → 走正常收尾
   *   interrupt 服务端没有在跑、本地这一轮没有在补发里出现完整结局 → 判断线中断
   *   none      本地本来就没挂着生成中：什么都不做
   */
  function bootVerdict({ caughtUp, localStreaming, activeTurnMid, completedMids, sawTurnStart, ownPending }) {
    const cu = caughtUp && typeof caughtUp === "object" ? caughtUp : {};
    const local = Boolean(localStreaming);
    if (cu.running === true) {
      // 服务端在跑：本地没挂生成中也要接上（换了标签页/刚刷新）；
      // 本地已挂且指向同一回合则保持不动——重画会闪。
      if (!local) return { action: "running", reason: "服务端仍在跑，本地未挂生成中" };
      if (activeTurnMid && cu.user_mid && activeTurnMid !== cu.user_mid) {
        return { action: "running", reason: "服务端已在跑更新的回合，以服务端为准" };
      }
      return { action: "running", reason: "本地正在渲染同一回合" };
    }
    if (!local) return { action: "none", reason: "本地没有进行中的回合" };
    // 服务端没有在跑的回合，但本地仍挂在生成中：必须决定它是"已结束"还是"中断了"。
    if (cu.mid_turn_start === true && !sawTurnStart) {
      // 补发只给了中段的尾巴：看不到结局，不能断言。让事件流/下一次恢复来定，
      // 宁可短暂多显示一会儿"生成中"，也不要把一个还在跑的回合掐掉。
      return { action: "none", reason: "补发为中段，结局未知：等后续事件" };
    }
    if (activeTurnMid && cu.user_mid && activeTurnMid === cu.user_mid) {
      // 补发段完整覆盖了这一轮（含 turn_end）：是本地判断过期了，正常收尾。
      return { action: "settle", reason: "补发段显示本回合已结束" };
    }
    if (activeTurnMid && completedMids && completedMids.has(activeTurnMid)) {
      return { action: "settle", reason: "时间线里本回合已完成" };
    }
    if (ownPending) {
      // 本页刚提交、服务端还没开始这一回合：提交接口立即返回，回合在后台线程里
      // 起步，所以新任务刚开流时 caught_up 必然先于 turn_start 到达且 running=false。
      // 这不是中断——判成中断会清掉回令，随后到达的 turn_start 被当成别的标签页
      // 发的消息，气泡与过程卡各画两份。真起不来的情况由调用方的宽限兜底收尾。
      return { action: "none", reason: "本页的提交尚未在服务端开始，等 turn_start" };
    }
    return { action: "interrupt", reason: "服务端无进行中回合，本回合未见结局" };
  }

  return { STATES, normalize, planApply, withRunningTrace, statusLabel, attach, bootVerdict };
})();

if (typeof module === "object" && module.exports) module.exports = { TurnSnapshot };
else if (typeof self !== "undefined") self.TurnSnapshot = TurnSnapshot;
