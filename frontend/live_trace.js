// ---------- 流式渲染：执行过程时间线 + 打字机回答（+ 子代理嵌套卡 + 权限卡）----------
// R2 第 5 批：整块从 app.js 搬进 createLiveTrace(deps)。这是拆文件以来最大的一块：
// 块内 28 个可变状态、被区段外引用 43 处（光是 traceEl 就有 25 次引用）。
//
// 做法是"控制器 + 把状态名原样交回"而不是直接改名：那 43 处引用绝大多数就是读写
// traceEl / thinkBox / historyMids 这类状态，改名要同时改几百行，review 不动，
// 回归也看不出哪一处是真错。所以：
//   · 状态真身收进闭包（从此只有一份，app.js 侧不再有第二份副本可以漂移）；
//   · 返回 { 状态名, 函数名 }，app.js 用 Object.defineProperty 做成同名访问器——
//     外部代码一个字不用改，但每次读写都经过同一个点，后续收口容易得多。
//
// 依赖注入（g(name) 现取，与"同一文件里的函数声明"时序等价）：
//   贴底/滚动：pinInside、bindBoxScroll、boxIsSticky、pinMeter、scrollBottom
//   数据通路：flushStreamBuffers（合帧在 stream_buffer.js）、api、notifyDesktop
//   文本工具：summarize、prettyJson；回合状态：activeTurnMid；格式：TraceStatus
//   真身在 app.js 的两个状态（stickBottom / currentSession）经 ctx 读写。

function createLiveTrace(deps) {
  const { chatEl, $, document, CSS, requestAnimationFrame, g, ctx } = deps;

  // ---------- 流式渲染：执行过程时间线 + 打字机回答 ----------
  let liveBubble = null, metaEl = null, metaTimer = null, qStart = 0;
  let thinkBox = null;  // 本回合唯一的思考窗：整回合所有轮次的思考都在这一个窗里流动
  let thinkSeg = null;  // 窗内当前轮次的正文段（round 事件换段，轮次标题降为窗内分段头）
  let noteBox = null;   // 本回合唯一的「💬 说明」卡：整回合所有过程说明共居一卡
  let curRoundNo = 0;       // 当前轮次号（round 事件携带）
  let roundNeedHead = true; // 本轮还没见到思考流：轮次标题画回时间线（非思考模型/纯工具轮）
  let traceEl = null;
  let placeholderOpen = false;  // 过程面板的"展开"是否只是为了 show 即时占位（见 performSend）。
                                // 【方案A】首个思考流到达后无缝转入思考展开（traceOpenForThinking）。
  let autoThinkOpen = false;    // 【方案A v2】面板处于自动展开（工作期全程保持）：done/出错收尾时收回。
  let userToggledTrace = false; // 用户手动点过折叠条（点按/回车/空格）：此后一切自动开合让位。
  let traceCurrent = "";  // 当前正在执行的工具（收起状态下摘要行显示的"此刻在干嘛"）
  let tracePhase = "";    // 当前阶段文案（"正在理解问题…/深度思考中…/正在撰写回答…"），
                          // 随事件切换、由 traceTick 拼进摘要行；工具执行期间被
                          // traceCurrent 覆盖（"正在读文件…"比笼统的阶段更具体）。
  let traceLast = "";     // 摘要行"此刻状态"的实际渲染值 + 变更时刻：极快的事件序列
                          // （git 等秒回命令）下"思考中→命令→思考中"每秒切换好几次，
                          // 视觉上就是闪烁；每个状态至少停留 MIN 状态才被下一个取代
                          // （但正在执行的工具永远优先，保证"正在跑什么"实时可信）。
  let traceLastAt = 0;
  const TRACE_MIN_STATE_MS = 2000;
  let pendingCalls = [];  // 已发出但未见结果的工具调用（算持续时长用）
  let permissionCards = new Map();  // permission id -> 卡片元素：补发重放同一请求时复用/整卡重画，不叠卡片
  let liveMsgs = new Map();  // mid -> {el, text}：事件流里同一 mid 的 delta 归并进同一气泡
  let curMid = null;         // 当前回答段落的 mid（round 事件切换）
  // 实时工具记账：与历史回放共用 blocks.js 的配对/状态逻辑（见 createLiveTracker），
  // 避免"哪些工具在跑、配到哪个结果"两路径各写一份而不同步。
  let liveTracker = createLiveTracker();
  let historyCompletedMids = new Set();
  function recordCompletedHistory(messages) {
    let user = null;
    for (const m of messages) {
      if (m.role === "user") user = m;
      else if (m.role === "assistant" && user && user.mid && m.content && !m.tool_calls && !m.candidate &&
               (!user.turn || ["done", "error", "interrupted"].includes(user.turn.state))) {
        historyCompletedMids.add(user.mid);
      }
    }
  }
  let historyMids = new Set();  // 已从分页接口加载进时间线的消息 mid（补发去重基准）

  const TOOL_ICONS = {
    write_file: "file-pen", apply_patch: "file-pen",
    read_file: "file-search", grep: "search-check", list_dir: "folder-open",
    run_bash: "terminal",
    spawn_subagent: "bot", read_tool_result: "scroll-text",
    browser_open: "globe", browser_click: "mouse-pointer-click", browser_type: "type", browser_screenshot: "image",
    browser_snapshot: "eye", browser_press: "keyboard", browser_eval: "code", browser_network: "network",
    browser_console: "terminal", browser_wait: "clock", browser_scroll: "arrow-down", browser_drag: "move",
    browser_request_takeover: "hand",
    dual_parallel_recon: "bot", dual_peer_review: "search-check", cli_tool: "terminal",
  };

  // 折叠条用户手动开合监听：只挂 summary 上的原生 click/keydown，程序置 .open
  // 不触发这些事件，天然区分"人点的"与"代码开的"。点过之后自动开合全部让位。
  function watchUserToggle(el) {
    const s = el.querySelector(":scope > summary");
    if (!s) return;
    s.addEventListener("click", () => { userToggledTrace = true; });
    s.addEventListener("keydown", () => { userToggledTrace = true; });
  }

  // 过程卡打回合归属（data-turn-mid）与答案组 data-answer-for 同一口径：回合进行中
  // 用户还能继续提问（steer），时间线里会同时存在多个回合的元素；答案落位与"回合
  // 尾巴"划界都靠这个键分辨"这张卡属于哪一问"（见 turnTailAnchor / nextTurnStart）。
  // traceEl 可能比 turn_start 晚建（占位卡接管/首轮正文才建），所以在 ensureTrace
  // 建完后再补打一次；标记只是幂等赋值，重复调用无害。
  function markTraceTurn() {
    if (!traceEl || !g('activeTurnMid')) return;
    if (traceEl.classList?.contains("trace")) traceEl.dataset.turnMid = g('activeTurnMid');
  }

  function ensureTrace() {
    if (traceEl) return;
    // 接管已有快照卡：切会话/刷新回来时，历史接口的 running_trace 已在时间线里
    // 画了一张 running 过程卡（带 data-livetrace 标记，见 tagLiveTrace）。SSE 补发
    // 从 turn_start 重放时若在这里再新建一张，就会快照卡+实时卡叠着。优先找到
    // 标记卡原地接管（traceEl 指向它，后续 traceTick/tool 事件继续实时更新），
    // 摘掉标记防重复接管；找不到才从空白新建（正常实时路径）。
    const existing = chatEl.querySelector("[data-livetrace]");
    if (existing) {
      existing.removeAttribute("data-livetrace");
      // 接管标记：快照卡的秒数计时器（render_blocks）见此即停——摘要行从此
      // 归 traceTick 独占写入，两个计时器同时写会互相覆盖（秒数/步数抖动）。
      if (existing.dataset) existing.dataset.liveOwned = "1";
      traceEl = existing;
      // 快照卡里可能有回放已画出的过程窗/说明卡：原地认领，后续实时流接着写，
      // 否则接管后会在卡里再建一个窗，出现双窗/双卡叠着。
      thinkBox = existing.querySelector(".proc-line, .think-line");
      procBox = thinkBox;
      if (procBox && procBox.classList.contains("proc-line")) ProcGroups.flatten(procBox);
      noteBox = existing.querySelector(".note-box");
      watchUserToggle(existing);
      markTraceTurn();  // 快照卡同样归属当前回合（切回来接上时 g('activeTurnMid') 已就位）
      return;
    }
    // 认领本 tab 的乐观占位卡（performSend 在 POST 前画的"正在思考…"卡）：
    // turn_start 复位过 traceEl=null，不认领就会另建一张——页面上出现两张
    // 过程卡，占位那张永远停在"已思考 0.0 秒 · 0 步"（用户截图抓到过）。
    const ph = (g("activeTurnMid")
      ? chatEl.querySelector(`details.trace.running[data-turn-mid="${CSS.escape(g("activeTurnMid"))}"]`)
      : null) || chatEl.querySelector("details.trace.running");
    if (ph) {
      ph.removeAttribute("data-livetrace");
      if (ph.dataset) ph.dataset.liveOwned = "1";
      traceEl = ph;
      thinkBox = ph.querySelector(".proc-line, .think-line");
      procBox = thinkBox;
      if (procBox && procBox.classList.contains("proc-line")) ProcGroups.flatten(procBox);
      noteBox = ph.querySelector(".note-box");
      watchUserToggle(ph);
      markTraceTurn();
      return;
    }
    traceEl = document.createElement("details");
    traceEl.className = "trace running";  // running：进行中回合标记（切会话定位锚点用）
    // 初始态不强制收起也不强制展开：实时回合首轮 reasoning/正文流到达时自会
    // 展开（见 reasoning_delta/answer_delta 分支），done/出错时统一收起。
    // 这里绝不预设 open——用户若手动收起过，后续代码不得翻回。
    const summary = document.createElement("summary");
    summary.textContent = "已思考 0 秒";
    traceEl.appendChild(summary);
    // 过程卡固定在本回合提问气泡之后（回合开头），而不是追加到聊天流末尾：
    // 否则晚到的 ensureTrace 会把卡顶到答案后面，结束后看着像"过程卡跑到了结尾"。
    // 注意：提问气泡本身包在 .msg-group.is-user（靠右、限宽）里，锚点必须爬到
    // 外层组再 after()，否则过程卡会被塞进这个靠右的窄组里，跟着右对齐、宽度被压窄。
    const anchorRaw = g("activeTurnMid")
      ? chatEl.querySelector(`[data-role="user"][data-mid="${CSS.escape(g("activeTurnMid"))}"]`)
      : [...chatEl.querySelectorAll('[data-role="user"]')].pop();
    const anchor = anchorRaw?.closest?.(".msg-group") || anchorRaw;
    if (anchor) anchor.after(traceEl); else chatEl.appendChild(traceEl);
    watchUserToggle(traceEl);
    markTraceTurn();  // 打回合归属（上面两条接管分支的卡早已带标记）
  }

  // 生成中的折叠条文案：有工具步显示"已工作"，纯思考阶段（reasoning 流不算步）
  // 显示"已思考"。步数取自 liveTracker.state().steps（见 traceTick）。
  // 文案规则（时长格式 / 防闪窗口）搬去了 trace_status.js（纯函数、有单测）。
  // 用函数声明而不是 `const = TraceStatus.fmtElapsed`：本文件里有一处在顶层求值
  // 阶段就会被引用（别处的对象字面量早于这一行执行），const 会踩 TDZ——
  // 实测报 "Cannot access 'fmtElapsed' before initialization"。
  function fmtElapsed(sec) { return g('TraceStatus').fmtElapsed(sec); }

  // 回合计时起点（毫秒时间戳）。优先本 tab 自己的 qStart；补发/刷新/切会话
  // 路径上没有它（qStart 为 0），退回服务端给的回合起点 startedAt——这样切回来
  // 时秒数接着数，而不是从 0 重新爬。
  function traceStart() {
    const st = liveTracker.state();
    // st.startedAt 是【秒】（turn_start.started_at），startOf 要【毫秒】——不换算
    // 会把十几亿秒当成毫秒差，秒数基准彻底跑飞（qStart 为 0 时就走这条回退）。
    const trackerStartedAt = st && st.startedAt ? st.startedAt * 1000 : 0;
    return g('TraceStatus').startOf({ qStart, trackerStartedAt });
  }

  // 从 turn_start 事件取回合起点（毫秒）。服务端 started_at 是秒（浮点）。
  // 没给（本 tab 自己发消息的正常路径）就取当下。
  function turnStartFromEvent(evt) {
    const s = evt && Number(evt.started_at);
    return s > 0 ? s * 1000 : Date.now();
  }

  // 摘要行 = 一行"当前状态"：正在跑的工具 + 已工作多久 + 步数。
  // 这是收起状态下用户唯一能看到的过程信息，必须把"此刻在干嘛"说清楚。
  // 步数与"正在跑什么"都取自 liveTracker（与回放同一套记账），不再另立计数器。
  // 【方案A v2：工作期全程展开】占位展开无缝转入自动展开后，整个回合工作期
  // （思考/工具/中间说明段）保持展开——代理式回合中间也会吐正文段（"接下来
  // 我会…"），v1 把收起挂在首个正文增量上，导致面板在工作半途被一句过渡话
  // 收起，后续步骤又被藏住（2026-10-08 用户反馈"过程中自己收起"）。
  // 现在收起只发生在 done/出错收尾（traceCloseForAnswer 仅由收尾处调用）。
  // 用户手动开合过（userToggledTrace）之后，两个方向都不再自动动面板。
  function traceOpenForThinking() {
    placeholderOpen = false;
    if (userToggledTrace || autoThinkOpen) return;
    autoThinkOpen = true;
    if (traceEl) traceEl.open = true;
    resetPinMeters();   // 展开让过程窗底边跳位：钉底基线必须作废重对
  }

  // 过程窗/说明卡/修改区的"框底钉视口原位"基线清零。任何改变面板内布局的
  // 动作（展开/收起、插入工具行……）之后都要调：基线记的是上一次的框底位置，
  // 布局一跳它就成了错误参照，继续用会多推或少推一截。
  function resetPinMeters() {
    if (procBox) g('pinMeter').delete(procBox);
    if (editBox) g('pinMeter').delete(editBox);
    if (noteBox) g('pinMeter').delete(noteBox);
    if (thinkBox) g('pinMeter').delete(thinkBox);
  }
  function traceCloseAtEnd() {
    // 仅限 done/出错收尾路径调用（app.js:3533/3625 的 open=false + 清标志即本语义
    // 的内联实现；此函数保留给将来需要"程序化收尾"的场景）。注意：收起只应该
    // 发生在回合结束，严禁把它挂回流式事件（v1 的教训，见上方 v2 注释）。
    placeholderOpen = false;
    if (userToggledTrace || !autoThinkOpen) return;
    autoThinkOpen = false;
    if (traceEl) traceEl.open = false;
  }

  function traceTick() {
    if (!traceEl) return;
    // 【只在回合进行中跳动】done 会摘掉 running 并把摘要定稿（"已工作 X 秒 ·
    // N 步"，不带阶段文案）。但收尾与「下一回合 turn_start 起新计时器」之间
    // 有一帧窗口：旧计时器若在此刻再跑一次 traceTick，就会把已经定稿的摘要
    // 重新写成带 tracePhase 的实时文案——实测表现为**已结束的回合摘要停在
    // "深度思考中… · 已工作 7.0 秒"**（阶段文案冻结在完结的卡上）。
    // 用 running 类当"这个块还活着"的唯一判据：摘掉即不再被任何 tick 改写。
    if (!traceEl.classList.contains("running")) return;
    const st = liveTracker.state();
    const steps = st ? st.steps : 0;
    // traceCurrent 是本 tab 自己发工具时设的即时值；补发/刷新场景下为空，
    // 此时从 tracker 记账里现取「正在跑的工具」——两处同源，不会各说各话。
    const cur = traceCurrent || traceCurrentFromTracker();
    // 目标状态优先级：正在执行的工具 > 阶段文案（"✓ 完成"这类定格态写入
    // traceLast，由防闪延续）。防闪窗口见 TRACE_MIN_STATE_MS；正在执行的工具
    // 直接切换，不吃防闪。选文案与拼句都在 trace_status.js：这里只取数、写 DOM。
    const picked = g('TraceStatus').pickDoing({
      current: cur, phase: tracePhase, last: traceLast, lastAt: traceLastAt,
      now: Date.now(), minMs: TRACE_MIN_STATE_MS,
    });
    traceLast = picked.last; traceLastAt = picked.lastAt;
    const sum = traceEl.querySelector("summary");
    if (!sum) return;
    // 头部摘要保持极简稳定：只显示「已工作/已思考 N 秒 · M 步」，
    // 不在顶部频繁切换「深度思考中… / 命令 …」，具体细节交由下方思考/工具分组展示。
    let metaEl = sum.querySelector(".trace-meta");
    if (!metaEl || sum.children.length !== 1) {
      metaEl = document.createElement("span");
      metaEl.className = "trace-meta";
      sum.replaceChildren(metaEl);
    }
    const start = traceStart();
    const metaText = g('TraceStatus').summaryLine({
      doing: "",
      // 起点未知（qStart 与 tracker 起点都缺）时按 0 秒算，不能拿 0 当起点
      // 去减 Date.now()——那会显示十几亿秒。
      elapsedSec: start > 0 ? (Date.now() - start) / 1000 : 0,
      steps,
    });
    if (metaEl.textContent !== metaText) metaEl.textContent = metaText;
  }

  // 【过程监视窗】：思考流 + 工具行 + 子代理卡共居的【一个】内滚框。它是整个
  // 执行过程的唯一收敛区——窗子高度恒定、内部滚动贴底，页面高度不随过程内容
  // 增长；窗子下面只有说明卡（沉底）和最终答案。工具行原先平铺在面板上，长
  // 回合几十步把说明卡顶到页面中间、过程内容铺满全屏——正是用户截图指出的
  // "命令这些放外面还是会刷屏"。窗内顺序仍按时序：思考段与工具行交错可读。
  let procBox = null;

  // 【过程区两个可折叠分组】ZCode 式单行思考摘要 + 连续工具聚合胶囊：
  // 思考块默认收起，单行展示「正在思考 · <最新一行>」/「思考 · 持续了 N 秒」；
  // 工具组默认收起，单行展示「查阅 N 项，执行 M 命令」/「已查阅 N 项，已执行 M 命令」；
  // 点击分组头可展开查看明细，用户手动展开/收起状态记在 userOpened / userClosed 中。
  const ProcGroups = {
    sync(box) {
      if (!box) return;
      for (const kind of ["think", "call"]) {
        const g = this.get(box, kind);
        const n = g.querySelector(".pg-body").children.length;
        g.style.display = n ? "" : "none";   // 没有条目就不画分组头
      }
    },
    get(box, kind) {
      let g = box.querySelector(`:scope > .pg-${kind}`);
      if (g) return g;
      // ZCode 风格：默认收起为单行高密度胶囊/摘要，用户点开后记入 userOpened
      const expanded = this.userOpened.has(kind);
      g = document.createElement("div");
      g.className = "pg pg-" + kind + (expanded ? "" : " collapsed");
      g.dataset.pg = kind;
      g._toolNames = [];
      const h = document.createElement("div");
      h.className = "pg-head";
      const chev = `<span class="pg-chev" aria-hidden="true"></span>`;
      if (kind === "think") {
        h.innerHTML = `${chev}${iconHtml("brain", 14)}<span class="pg-label">思考</span><span class="pg-sep" hidden>·</span><span class="pg-preview"></span>`;
      } else {
        h.innerHTML = `${chev}${iconHtml("wrench", 14)}<span class="pg-label">工具调用</span>`;
      }
      // 只记「人点的」：程序化 toggle 不产生 click，天然区分（同 watchUserToggle）
      h.addEventListener("click", () => {
        const collapsed = g.classList.toggle("collapsed");
        if (collapsed) { this.userOpened.delete(kind); this.userClosed.add(kind); }
        else { this.userOpened.add(kind); this.userClosed.delete(kind); }
      });
      const body = document.createElement("div");
      body.className = "pg-body";
      g.append(h, body);
      box.appendChild(g);
      return g;
    },
    updateThink(box, opts) {
      if (!box || typeof TraceSummary === "undefined") return;
      const g = this.get(box, "think");
      const h = g.querySelector(":scope > .pg-head");
      if (!h) return;
      const info = TraceSummary.thoughtHeader(opts);
      h.classList.toggle("pg-live", !!opts?.streaming);
      const labelEl = h.querySelector(".pg-label");
      const sepEl = h.querySelector(".pg-sep");
      const prevEl = h.querySelector(".pg-preview");
      if (labelEl && labelEl.textContent !== info.label) labelEl.textContent = info.label;
      if (sepEl) sepEl.hidden = !info.preview;
      if (prevEl && prevEl.textContent !== info.preview) {
        prevEl.textContent = info.preview;
        prevEl.title = info.preview;
      }
    },
    recordTool(box, name, closed = false) {
      if (!box || typeof TraceSummary === "undefined") return;
      const g = this.get(box, "call");
      if (!Array.isArray(g._toolNames)) g._toolNames = [];
      if (name) g._toolNames.push(name);
      this._renderCallHead(g, closed);
    },
    closeTools(box) {
      if (!box || typeof TraceSummary === "undefined") return;
      const g = box.querySelector(":scope > .pg-call");
      if (!g || !Array.isArray(g._toolNames) || !g._toolNames.length) return;
      this._renderCallHead(g, true);
    },
    _renderCallHead(g, closed) {
      const h = g.querySelector(":scope > .pg-head");
      if (!h) return;
      h.classList.toggle("pg-live", !closed);
      const labelEl = h.querySelector(".pg-label");
      const text = TraceSummary.summarizeToolGroup(g._toolNames, closed);
      if (labelEl && labelEl.textContent !== text) {
        labelEl.textContent = text;
        h.title = text;
      }
    },
    body(box, kind) { return this.get(box, kind).querySelector(".pg-body"); },
    // 摘掉历史快照里已画的分组壳，把条目摘回窗内——实时路径与回放路径的条目
    // 归属规则不同（回放也按分组画，接管后要保证「一个分组」而不是两套并存）。
    flatten(box) {
      for (const g of [...box.querySelectorAll(":scope > .pg")]) {
        const body = g.querySelector(".pg-body");
        for (const child of [...body.children]) box.insertBefore(child, g);
        g.remove();
      }
    },
  };
  let userClosedGroups = new Set();   // 本轮用户手动收起的分组（think/call），回合结束清空
  let userOpenedGroups = new Set();   // 本轮用户手动展开的分组（think/call），回合结束清空
  ProcGroups.userClosed = userClosedGroups;   // 与上面同一个 Set
  ProcGroups.userOpened = userOpenedGroups;

  function procBoxEl() {
    ensureTrace();
    if (procBox && procBox.isConnected) return procBox;
    // 接管快照卡：回放已画出的窗（.proc-line，渲染器同款）或旧版思考窗都认领
    procBox = traceEl.querySelector(".proc-line, .think-line");
    if (!procBox) {
      procBox = document.createElement("div");
      procBox.className = "proc-line";
      // 挂在 summary 之后、说明卡之前；order 由 CSS 保证（窗1/卡2）
      traceEl.appendChild(procBox);
    }
    g('bindBoxScroll')(procBox);   // 框内贴底 + 上滚停止跟随（与主页面同套规则）
    return procBox;
  }

  // 追加一行执行痕迹：一律进过程监视窗（不再平铺面板）。步数已由 liveTracker
  // 记账（tool_call 时 +1），这里不再自增。
  function appendTrace(el) {
    // 修改类工具行（write/apply_patch）进「修改区」常驻可见；其余（命令/读取/
    // 搜索/截图…）进过程监视窗内滚。结果行跟随其调用行的归属（result 行的
    // dataset.editBy 在 toolResultLine 里按配对设置）。
    const toEdit = el.classList.contains("card") || (el.dataset && el.dataset.editBy === "1");
    const box = toEdit ? editBoxEl() : procBoxEl();
    const bottomBefore = box.getBoundingClientRect().bottom;
    // 非修改类条目进「▶ 工具调用」分组（思考流走自己的分组，见 reasoning_delta）
    const target = toEdit ? box : ProcGroups.body(box, "call");
    target.appendChild(el);
    if (!toEdit) ProcGroups.sync(box);
    if (toEdit) syncEditBox();  // 首条修改到达即让修改区显形
    orderTraceSections();       // 显式 DOM 重排，不依赖 CSS order
    traceTick();
    // 框内贴底（全局统一规则）：新工具行立刻可见；用户上滚查看时让位。
    g('pinInside')(box);
    // 页面跟随：跟随时把本行撑高的 dy 补给外层（框底钉在视口原位），非跟随不动。
    // 不再直写 scrollBottom——绝对跳底与基线补偿两套账互抢 scrollTop。
    if (ctx.stickBottom && g('boxIsSticky')(box)) {
      const dy = box.getBoundingClientRect().bottom - bottomBefore;
      if (dy > 0.5) chatEl.scrollTop += Math.min(dy, 40);  // 单次上限：防异常跳变
    }
    // 插入条目改变了面板布局、外层也刚被同步滚过：钉底基线作废，重新对账——
    // 否则下一次思考增量会拿插入之前的位置去算增量而多推一截。
    resetPinMeters();
  }

  // 【显式排序】把 .trace 内的三栏按 proc → edit → note 的 DOM 顺序重排。
  // 为什么不用 CSS order：order 只在元素同为其父 flex 子项时生效，而 .trace 的
  // 子项集合会随"接管快照卡 / 历史回放"变化，实测出现过说明卡跑到过程窗上面的
  // 反例（用户截图）。直接在 DOM 上重排，与容器是否 flex、元素从哪条路径来都无关。
  function orderTraceSections() {
    if (!traceEl) return;
    // 【只挪错位的】appendChild 对已挂载节点是「先摘下再插回」：框脱离文档一瞬
    // scrollTop 清零并触发 scroll 回调——回调读到清零后的位置，把跟随态误判成
    // 「用户滚离」；此后 pinInside 每帧跳过，框定格在顶部。procBox 会被
    // appendTrace 随后的 pinInside 拉回（回声比对位置相等，态保住），而 noteBox
    // 不在那份贴底名单里、无人拉回——这就是「说明卡恒贴顶、思考框没事」的
    // 不对称根因。顺序已正确时一个节点都不得移动。
    let prev = traceEl.querySelector("summary");
    for (const el of [procBox, editBox, noteBox]) {
      if (!el || el.parentElement !== traceEl) continue;
      if (el.previousElementSibling !== prev) {
        traceEl.appendChild(el);               // 真错位（快照接管/新建兜底）才挪
        if (g('boxIsSticky')(el)) g('pinInside')(el);    // 挪完位置清零了：按跟随态立即拉回
      }
      prev = el;
    }
    // 权限确认卡等其它子项天然排在末尾，顺序保持 proc→edit→note→其它
  }

  // 【修改区】.edit-box：写文件/改代码（apply_patch / write_file）的操作单独成区，
  // 夹在过程窗（上）与说明卡（下）之间——用户要一眼看清"这轮动了哪些文件"。
  // 它不参与过程窗内滚（窗内滚就看漏了），而是像说明卡一样常驻展开；条目多时
  // 自身限高内滚，页面不被撑长。order:1.5 由 CSS 落在两窗之间。
  let editBox = null;

  function editBoxEl() {
    ensureTrace();
    if (editBox && editBox.isConnected) return editBox;
    editBox = traceEl.querySelector(".edit-box");  // 接管快照卡：认领回放已画的区
    if (!editBox) {
      editBox = document.createElement("div");
      editBox.className = "edit-box hidden";  // 有第一条修改才显形
      traceEl.appendChild(editBox);
    }
    g('bindBoxScroll')(editBox);   // 修改区同样自动贴底、上滚停止跟随
    return editBox;
  }

  // 修改区显隐：有 .tl 条目才展示（空的框连标题都不该出现）
  function syncEditBox() {
    if (!editBox) return;
    editBox.classList.toggle("hidden", !editBox.querySelector(".tl"));
  }

  // 判断一个工具是否为"改文件"类（决定它进过程窗还是修改区）
  function isEditTool(name) {
    return name === "apply_patch" || name === "write_file";
  }

  function traceLine(text) {
    const div = document.createElement("div");
    div.className = "trace-line";
    div.textContent = text;
    appendTrace(div);
  }

  const TOOL_KIND = {
    write_file: "写入", apply_patch: "修改",
    read_file: "读取", grep: "搜索", list_dir: "列目录",
    run_bash: "命令",
    spawn_subagent: "侦察", read_tool_result: "读结果",
    browser_open: "打开", browser_click: "点击", browser_type: "输入", browser_screenshot: "截图",
    browser_snapshot: "读页", browser_press: "按键", browser_eval: "脚本", browser_network: "抓包",
    browser_console: "日志", browser_wait: "等待", browser_scroll: "滚动", browser_drag: "拖拽",
    browser_request_takeover: "人工接管",
    dual_parallel_recon: "双路并行侦察", dual_peer_review: "单轮交叉互审", cli_tool: "CLI 工具",
  };

  // 图标（icons.js 的 Lucide 子集）：拿不到时返回空串，行里就只剩文字，不影响可读。
  const iconHtml = (name, size) =>
    (typeof Icons !== "undefined" && Icons.svg && Icons.has(name)) ? Icons.svg(name, size) : "";
  // 摘要行 = 图标槽 + 文案槽：图标与文字分列，文字才能单独省略号截断、图标不被压扁
  function setSummary(summary, iconName, text) {
    const ico = document.createElement("span"); ico.className = "row-ico";
    ico.innerHTML = iconHtml(iconName, 15);
    const txt = document.createElement("span"); txt.className = "row-text";
    txt.textContent = text;
    summary.replaceChildren(ico, txt);
  }

  // 构建一体化命令/参数展示区（告别原始 JSON 转义黑框）
  function buildDrawerCmd(name, a, argsStr) {
    const bar = document.createElement("div");
    bar.className = "tl-drawer-cmd";
    const code = document.createElement("code");
    let rawCopy = "";
    if (name === "run_bash" && typeof a.command === "string") {
      const prompt = document.createElement("span");
      prompt.className = "tl-prompt";
      prompt.textContent = "$";
      code.append(prompt, document.createTextNode(a.command));
      rawCopy = a.command;
    } else if (a && typeof a === "object" && Object.keys(a).length) {
      const parts = [];
      for (const [k, v] of Object.entries(a)) {
        const s = typeof v === "string" ? v : JSON.stringify(v);
        parts.push(`${k}: ${s.length > 180 ? s.slice(0, 180) + "…" : s}`);
      }
      code.textContent = `${name} · ${parts.join("  |  ")}`;
      rawCopy = typeof a.url === "string" ? a.url : (typeof a.path === "string" ? a.path : argsStr);
    } else {
      code.textContent = g('prettyJson')(argsStr);
      rawCopy = argsStr;
    }
    bar.appendChild(code);
    if (rawCopy) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tl-copy";
      btn.textContent = "复制";
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        try { navigator.clipboard?.writeText(rawCopy); } catch {}
        btn.textContent = "已复制";
        setTimeout(() => { btn.textContent = "复制"; }, 1200);
      });
      bar.appendChild(btn);
    }
    return bar;
  }

  // 构建输出区（对 [stderr] 段高亮，不把 stdout/stderr 混成一坨黑块）
  function buildDrawerOut(text) {
    const pre = document.createElement("pre");
    pre.className = "tl-drawer-out";
    const raw = String(text || "(无输出)");
    const stderrIdx = raw.indexOf("[stderr]");
    if (stderrIdx >= 0) {
      const before = raw.slice(0, stderrIdx);
      const after = raw.slice(stderrIdx);
      if (before) pre.appendChild(document.createTextNode(before));
      const errSpan = document.createElement("span");
      errSpan.className = "stderr";
      errSpan.textContent = after;
      pre.appendChild(errSpan);
    } else {
      pre.textContent = raw;
    }
    return pre;
  }

  // 解析工具结果为 { statusText, isErr, outText, hasFull }
  function parseToolResult(resultStr) {
    let parsed = null;
    try { parsed = JSON.parse(resultStr); } catch { /* 纯文本 */ }
    const hintSuffix = (p) => p && p.hint ? `\n提示：${p.hint}` : "";
    let statusText = "完成", isErr = false, outText = "", hasFull = false;
    if (parsed && typeof parsed === "object" && "exit_code" in parsed) {
      statusText = `exit ${parsed.exit_code}`;
      isErr = parsed.exit_code !== 0;
      outText = (parsed.result || "(无输出)") + hintSuffix(parsed);
    } else if (parsed && typeof parsed === "object" && "error" in parsed) {
      const denied = typeof parsed.error === "string" && parsed.error.startsWith("权限拒绝");
      statusText = denied ? "已拒绝" : "出错";
      isErr = true;
      outText = [parsed.error, parsed.hint ? "提示：" + parsed.hint : ""].filter(Boolean).join("\n");
    } else if (parsed && typeof parsed === "object" && "added" in parsed) {
      statusText = `+${parsed.added} −${parsed.removed}`;
      outText = parsed.result || statusText;
    } else if (parsed && typeof parsed === "object" && "lines" in parsed) {
      statusText = `${parsed.lines} 行`;
      outText = parsed.result || statusText;
    } else if (parsed && typeof parsed === "object" && "ok" in parsed && "result" in parsed) {
      const r = parsed.result;
      const flat = typeof r === "string" ? r : JSON.stringify(r, null, 2);
      const lineCnt = typeof r === "string" ? r.split("\n").length : 0;
      statusText = parsed.ok === false ? "失败" : (lineCnt > 1 ? `${lineCnt} 行` : "完成");
      isErr = parsed.ok === false;
      outText = flat + hintSuffix(parsed);
    } else if (parsed) {
      statusText = parsed.ok === false ? "失败" : "完成";
      isErr = parsed.ok === false;
      outText = JSON.stringify(parsed, null, 2);
    } else {
      statusText = "完成";
      outText = String(resultStr || "");
    }
    if (parsed && typeof parsed === "object" && parsed.full && parsed.full.path) hasFull = true;
    return { statusText, isErr, outText, hasFull };
  }

  // 将结果 1:1 合并挂载到对应的调用行上（告别两行平铺与并发错位）
  function attachToolResult(callEl, name, resultStr, dur = "", tool = null) {
    if (!callEl) return false;
    const isWrite = callEl.classList && callEl.classList.contains("card");
    if (isWrite) decorateWriteCard(callEl, resultStr);
    const info = parseToolResult(resultStr);
    if (tool && (tool.status === "err" || tool.status === "denied")) info.isErr = true;
    if (info.isErr && callEl.classList) callEl.classList.add("is-err");
    const sum = callEl.querySelector ? callEl.querySelector(":scope > summary") : null;
    if (sum) {
      if (info.isErr && sum.classList) sum.classList.add("err");
      if (info.hasFull && sum.classList) sum.classList.add("has-full");
      let right = sum.querySelector ? sum.querySelector(".tl-right") : null;
      if (!right) {
        right = document.createElement("span");
        right.className = "tl-right";
        sum.appendChild(right);
      }
      right.replaceChildren();
      const cleanDur = String(dur || "").replace(/^\s*·\s*/, "").trim();
      if (cleanDur) {
        const dEl = document.createElement("span");
        dEl.className = "tl-dur";
        dEl.textContent = cleanDur;
        right.appendChild(dEl);
      }
      const stEl = document.createElement("span");
      stEl.className = "tl-status " + (info.isErr ? "err" : "ok");
      stEl.textContent = info.statusText;
      right.appendChild(stEl);
    }
    if (!isWrite) {
      let drawer = callEl.querySelector ? callEl.querySelector(":scope > .tl-drawer") : null;
      if (!drawer) {
        drawer = document.createElement("div");
        drawer.className = "tl-drawer";
        callEl.appendChild(drawer);
      }
      const oldOut = drawer.querySelector ? drawer.querySelector(".tl-drawer-out") : null;
      if (oldOut) oldOut.remove();
      drawer.appendChild(buildDrawerOut(info.outText));
    } else if (info.isErr) {
      const errOut = buildDrawerOut(info.outText);
      callEl.appendChild(errOut);
    }
    return true;
  }

  // 构建工具调用行（游离节点）：实时流与历史回放共用
  function makeToolCallLine(name, argsStr) {
    let a = {};
    try { a = JSON.parse(argsStr); } catch { /* 参数不是 JSON */ }
    const main = g('summarize')(a.command || a.path || a.url || a.expression || a.pattern || a.city || "", 64);
    const kind = TOOL_KIND[name] || "";
    const isWrite = name === "write_file" || name === "apply_patch";
    const d = document.createElement("details");
    d.className = "tl" + (isWrite ? " write card" : "");
    const summary = document.createElement("summary");
    setSummary(summary, TOOL_ICONS[name] || "wrench", `${kind}${kind ? " " : ""}${main || (kind ? "" : name)}`);
    d.append(summary, buildArgsBody(name, a, argsStr));
    return d;
  }

  function buildArgsBody(name, a, argsStr) {
    if (name === "apply_patch" && typeof a.search === "string" && typeof a.replace === "string") {
      return buildDiffBody(a.search, a.replace);
    }
    if (name === "write_file" && typeof a.content === "string") {
      return buildDiffBody("", a.content);
    }
    const drawer = document.createElement("div");
    drawer.className = "tl-drawer";
    drawer.appendChild(buildDrawerCmd(name, a, argsStr));
    return drawer;
  }

  // 逐行 diff 视图：删除行红底、新增行绿底，行首 −/+ 前缀。
  // 不做 LCS 精细对齐——apply_patch 的语义本就是"整段 search 换成整段 replace"，
  // 按块展示（先整块红、再整块绿）比逐行交错更贴合它的实际行为，也更好读。
  function buildDiffBody(search, replace) {
    const wrap = document.createElement("div");
    wrap.className = "diff";
    const push = (text, cls, sign) => {
      if (!text) return;
      // 末尾换行会产生一个多余空行，去掉（不代表真实内容）
      const lines = text.replace(/\n$/, "").split("\n");
      for (const ln of lines) {
        const row = document.createElement("div");
        row.className = "diff-line " + cls;
        const mark = document.createElement("span");
        mark.className = "diff-sign";
        mark.textContent = sign;
        const body = document.createElement("span");
        body.className = "diff-text";
        body.textContent = ln || " ";
        row.append(mark, body);
        wrap.appendChild(row);
      }
    };

    push(search, "del", "−");
    push(replace, "add", "+");
    if (!wrap.childElementCount) {
      const empty = document.createElement("div");
      empty.className = "diff-line";
      empty.textContent = "（无内容）";
      wrap.appendChild(empty);
    }
    return wrap;
  }

  // 从工具参数里取一个适合放进摘要行的短标签（"正在 run_bash xxx"）
  function toolDoingLabel(name, argsStr) {
    let a = {};
    try { a = JSON.parse(argsStr); } catch { /* 非 JSON */ }
    const target = g('summarize')(a.command || a.path || a.pattern || a.expression || a.city || "", 30);
    return `${TOOL_KIND[name] || name}${target ? " " + target : ""}`;
  }

  function toolCallLine(name, argsStr) {
    ensureTrace();
    // 【三窗可见】首个工具调用到来时兜底展开折叠条：【方案A】下思考流阶段通常
    // 已展开，这里主要覆盖非思考模型直接进工具轮的场景。用户手动开合过后让位。
    if (!userToggledTrace && liveTracker.state() && liveTracker.state().steps <= 1) traceEl.open = true;
    const d = makeToolCallLine(name, argsStr);
    appendTrace(d);
    if (!d.classList.contains("card") && procBox) ProcGroups.recordTool(procBox, name, false);
    const callBody = d.closest?.(".pg-body");
    if (callBody && typeof pinInside === "function") pinInside(callBody);
    pendingCalls.push({ name, el: d, t: Date.now() });
    traceCurrent = toolDoingLabel(name, argsStr);  // 摘要行显示"此刻在跑什么"
    traceTick();
  }

  // 从 liveTracker 当前记账里取「正在跑的工具」标签（摘要行用）。
  // 与 toolCallLine 里设的值同源，但补发/刷新场景下 tracker 是权威。
  function traceCurrentFromTracker() {
    const st = liveTracker.state();
    if (!st) return "";
    for (let i = st.items.length - 1; i >= 0; i--) {
      const it = st.items[i];
      if (it.kind === "tool" && it.status === "running") {
        return toolDoingLabel(it.name, it.arguments || "{}");
      }
    }
    return "";
  }

  // 构建工具结果行（游离节点）。dur：实时流配对调用算出的耗时；回放没有，传空。
  function makeToolResultLine(name, resultStr, dur = "") {
    const d = document.createElement("details");
    d.className = "tl result";
    const summary = document.createElement("summary");
    const pre = document.createElement("pre");
    let parsed = null;
    try { parsed = JSON.parse(resultStr); } catch { /* 纯文本 */ }

    const hintSuffix = (p) => p.hint ? `\n提示：${p.hint}` : "";

    if (parsed && typeof parsed === "object" && "exit_code" in parsed) {
      // run_bash：非零退出也带完整输出（统一信封下 ok:false 但输出是第一手材料）。
      // 输出只在 result 字段（stdout 与 [stderr] 段已拼合，历史里只存这一份）
      setSummary(summary, "corner-down-left", `${dur.replace(" · ", "") || "0s"} · exit ${parsed.exit_code}`);
      if (parsed.exit_code !== 0) summary.classList.add("err");
      pre.textContent = parsed.result || "(无输出)";
      pre.textContent += hintSuffix(parsed);
    } else if (parsed && typeof parsed === "object" && "error" in parsed) {
      // 权限拒绝是"人做的决定"而非故障：单独标注，并带上给模型的改道提示
      const denied = typeof parsed.error === "string" && parsed.error.startsWith("权限拒绝");
      setSummary(summary, "corner-down-left", denied ? `已拒绝${dur}` : `出错${dur}`);
      summary.classList.add("err");
      pre.textContent = [parsed.error, parsed.hint ? "提示：" + parsed.hint : ""].filter(Boolean).join("\n");
    } else if (parsed && typeof parsed === "object" && "added" in parsed) {
      setSummary(summary, "corner-down-left", `+${parsed.added} −${parsed.removed}${dur}`);
    } else if (parsed && typeof parsed === "object" && "lines" in parsed) {
      setSummary(summary, "corner-down-left", `新建 ${parsed.lines} 行${dur}`);
    } else if (parsed && typeof parsed === "object" && "ok" in parsed && "result" in parsed) {
      // 统一信封的成功返回（read_file/grep/list_dir/…）：正文在 result 字段，
      // 直接展示正文而不是整坨 JSON
      const r = parsed.result;
      const flat = typeof r === "string" ? r : JSON.stringify(r, null, 2);
      setSummary(summary, "corner-down-left", `${summarize(flat, 60)}${dur}`);
      pre.textContent = flat + hintSuffix(parsed);
    } else if (parsed) {
      setSummary(summary, "corner-down-left", `${summarize(resultStr, 60)}${dur}`);
      pre.textContent = JSON.stringify(parsed, null, 2);
    } else {
      setSummary(summary, "corner-down-left", `${summarize(resultStr, 60)}${dur}`);
      pre.textContent = resultStr;
    }
    if (parsed && typeof parsed === "object" && parsed.full && parsed.full.path) {
      // 结果落盘轻引用：完整原文已落盘、历史里是预览 + full 引用（协议见
      // agent._externalize_tool_result）——摘要行加一枚 📄 提示有全文可读
      summary.classList.add("has-full");
      summary.insertAdjacentHTML("beforeend", iconHtml("scroll-text", 13));
    }
    d.append(summary, pre);
    return d;
  }

  // tool 块（可选）：来自共用追踪器的配对结果，携带权威的工具状态。
  // 计时仍由 DOM 侧的 pendingCalls 负责（那是渲染关注点，与语义无关）。
  function toolResultLine(name, resultStr, tool) {
    // 持续时长：配对最近一次同名调用，将结果直接合并到该调用行（单行 + 一体化抽屉）
    let dur = "";
    const idx = pendingCalls.map(c => c.name).lastIndexOf(name);
    let callWasEdit = isEditTool(name);  // 未配对也按工具名判归属（补发场景）
    let pairedEl = null;
    if (idx >= 0) {
      const call = pendingCalls.splice(idx, 1)[0];
      dur = ` · ${((Date.now() - call.t) / 1000).toFixed(1)}s`;
      pairedEl = call.el || null;
      if (pairedEl && pairedEl.classList.contains("card")) callWasEdit = true;
    }
    if (pairedEl) {
      attachToolResult(pairedEl, name, resultStr, dur, tool);
    } else {
      let earlyParsed = null;
      try { earlyParsed = JSON.parse(resultStr); } catch { /* 纯文本 */ }
      const editSuccess = callWasEdit && earlyParsed && typeof earlyParsed === "object"
        && (("added" in earlyParsed) || ("lines" in earlyParsed))
        && !("error" in earlyParsed);
      if (!editSuccess) {
        const line = makeToolResultLine(name, resultStr, dur);
        if (callWasEdit) line.dataset.editBy = "1";
        if (tool && (tool.status === "err" || tool.status === "denied")) {
          const sum = line.querySelector("summary");
          if (sum) sum.classList.add("err");
        }
        appendTrace(line);
      }
    }
    // 工具已返回：摘要行从"▶️ 正在命令 xxx"切换为"✓ 命令 xxx · 完成(0.4s)"并
    // 定格到下一次事件——而不是清空退回阶段文案。否则秒回的命令会让"正在→思考
    // 中→正在"来回横跳（闪烁来源）；"call+result 合并为一个连续状态"也符合直觉。
    traceLast = `${TOOL_KIND[name] || name}${dur ? " " + dur.replace(" · ", "") : ""}`;
    traceLastAt = Date.now();
    traceCurrent = "";
    if (!pendingCalls.length && procBox) ProcGroups.closeTools(procBox);
    traceTick();
  }

  // 在写入卡片的 summary 上追加 +N −M / 新建 N 行 徽章（历史回放没有配对，不调用）
  function decorateWriteCard(callEl, resultStr) {
    let p = null;
    try { p = JSON.parse(resultStr); } catch { return; }
    if (!p || typeof p !== "object") return;
    let text = "";
    if ("added" in p) text = `+${p.added} −${p.removed}`;
    else if ("lines" in p) text = `新建 ${p.lines} 行`;
    if (!text) return;
    const s = callEl.querySelector("summary");
    if (!s || s.querySelector(".tl-badge")) return;
    const b = document.createElement("span");
    b.className = "tl-badge";
    b.textContent = text;
    s.appendChild(b);
  }

  // ---------- 子代理嵌套卡（实时路径，协议 §4.3 的 subagent 事件） ----------
  // spawn_subagent 独占一个串行组：同一时刻最多一个 spawn 在跑，嵌套容器用
  // 单实例变量即可。subagentCards 以 parent（子任务身份）为键，各任务的行进
  // 各自的卡里互不交错。容器缺失时就地补建（补发/切回场景 tool_call 可能已
  // 被快照或早前事件画过）——宁可多画一张卡，不丢过程。
  let subagentBox = null;
  const subagentCards = new Map();

  function subagentCardFor(evt) {
    if (!subagentBox) {
      subagentBox = document.createElement("div");
      subagentBox.className = "subagent-cards";
      appendTrace(subagentBox);
    }
    let c = subagentCards.get(evt.parent);
    if (!c) {
      const d = document.createElement("details");
      d.className = "trace-nested";
      const s = document.createElement("summary");
      const idx = evt.index != null ? " " + (evt.index + 1) : "";
      setSummary(s, "bot", `子任务${idx}：${String(evt.task || "").slice(0, 60)}`);
      d.appendChild(s);
      subagentBox.appendChild(d);
      c = { card: d, lastCall: null };
      subagentCards.set(evt.parent, c);
    }
    return c;
  }

  function traceLineInto(container, text) {
    const div = document.createElement("div");
    div.className = "trace-line";
    div.textContent = text;
    container.appendChild(div);
  }

  function applySubagentEvent(evt) {
    const c = subagentCardFor(evt);
    if (evt.kind === "round") {
      traceLineInto(c.card, `第 ${evt.round != null ? evt.round : "?"} 轮`);
    } else if (evt.kind === "tool_call") {
      const el = makeToolCallLine(evt.name, evt.arguments || "{}");
      c.card.appendChild(el);
      c.lastCall = el;
    } else if (evt.kind === "tool_result") {
      c.card.appendChild(makeToolResultLine(evt.name, evt.result || "{}"));
      c.lastCall = null;
    } else if (evt.kind === "done") {
      traceLineInto(c.card, evt.ok ? `完成 · ${evt.rounds != null ? evt.rounds : "?"} 轮`
                                   : (evt.error || "失败"));
    }
  }

  // 🔐 权限确认卡片：闸门命中 ask 时，回合暂停等用户三选一。
  // 决定 POST /api/sessions/<sid>/permission/<pid>（事件到达时回合还没结束，
  // streaming 状态保持，输入照常排队）。补发/重放会带来同一条 permission_request：
  // 同一 id 整卡重画（覆盖旧卡），已答过的再答会得到 ok=false → 提示"已失效"。
  async function decidePermission(evt, decision, noteEl, buttons) {
    for (const b of buttons) b.disabled = true;
    try {
      const r = await g('api')(`/api/sessions/${encodeURIComponent(currentSession)}/permission/${encodeURIComponent(evt.id)}`,
        { method: "POST", body: JSON.stringify({ decision }) });
      if (r && r.ok === false) throw new Error(r.error || "确认已失效");
      noteEl.textContent = decision === "deny"
        ? "已拒绝：助手会收到拒绝原因并改用别的方案"
        : (decision === "allow_session" ? "已允许（本会话内同类操作不再询问）" : "已允许（仅本次）");
      noteEl.classList.add("resolved");
      // 决议已定：收起按钮行，只留结果说明。旧决议卡的禁用按钮若留在面板里，
      // 后续轮次的卡片会让面板同时出现多组同名按钮（与历史回放的无按钮工具块
      // 也不一致）；失败路径保留按钮行供重试。
      const row = buttons[0]?.parentElement;
      if (row) row.style.display = "none";
    } catch (e) {
      noteEl.textContent = "提交失败：" + e.message;
      noteEl.classList.add("resolved");
      for (const b of buttons) b.disabled = false;  // 可重试（如刷新后补发的旧卡重新生效前）
    }
  }

  // 确认卡的正文：写文件类（apply_patch / write_file）渲染成红绿 diff，其余工具
  // 回退到格式化 JSON。此前一律 JSON.stringify——默认「确认」模式下每次写文件都
  // 弹卡，而弹卡恰恰是你唯一需要判断"它要干什么"的时刻，却给你一坨转义 \n 的
  // JSON。buildDiffBody 早就写好了，只是接在了工具【结果】卡上（即改完之后）。
  function buildPermissionBody(evt) {
    const input = evt.input;
    const args = (input && typeof input === "object") ? input : null;
    const wrap = document.createElement("div");
    if (args && evt.tool === "apply_patch"
        && typeof args.search === "string" && typeof args.replace === "string") {
      wrap.className = "perm-diff";
      if (args.path) {
        const p = document.createElement("div");
        p.className = "perm-path";
        p.textContent = args.path;
        wrap.appendChild(p);
      }
      wrap.appendChild(buildDiffBody(args.search, args.replace));
      return wrap;
    }
    if (args && evt.tool === "write_file" && typeof args.content === "string") {
      wrap.className = "perm-diff";
      if (args.path) {
        const p = document.createElement("div");
        p.className = "perm-path";
        p.textContent = args.path;
        wrap.appendChild(p);
      }
      wrap.appendChild(buildDiffBody("", args.content));
      return wrap;
    }
    const pre = document.createElement("pre");
    pre.textContent = typeof input === "string" ? input : JSON.stringify(input, null, 2);
    wrap.appendChild(pre);
    return wrap;
  }

  function showPermissionCard(evt) {
    g('flushStreamBuffers')();
    g('demoteLiveBubbleToTrace')();  // 权限卡前的正文也是过程说明，降级进面板
    ensureTrace();
    let card = permissionCards.get(evt.id);
    if (card) card.remove();  // 同一请求重放：整卡重画，绝不允许出现两张活卡
    card = document.createElement("div");
    card.className = "perm-card";
    g('notifyDesktop')("需要确认权限", `${evt.tool}：${summarize(evt.reason || "", 60)}`);
    const title = document.createElement("div");
    title.className = "perm-title";
    title.textContent = `权限确认 · ${evt.tool}`;
    // 「为什么要确认」：后端随 permission_request 带 why（判定来源 + 具体影响），
    // 放在最显眼的一行——旧版只显示规则名/「高危」，用户不知道危险在哪。
    const why = document.createElement("div");
    why.className = "perm-why";
    why.textContent = "为什么要确认：" + (evt.why || "该操作被判定为需要你确认后再执行");
    const reason = document.createElement("div");
    reason.className = "perm-reason";
    reason.textContent = "触发规则：" + (evt.reason || "该操作需要确认");
    const body = buildPermissionBody(evt);
    const btns = document.createElement("div");
    btns.className = "perm-btns";
    const mk = (label, decision, cls) => {
      const b = document.createElement("button");
      b.className = "perm-btn " + cls;
      b.textContent = label;
      b.onclick = () => decidePermission(evt, decision, note, [bOnce, bSession, bDeny]);
      return b;
    };
    const bOnce = mk("仅本次允许", "allow", "ok");
    const bSession = mk("本会话内允许", "allow_session", "ok");
    const bDeny = mk("拒绝", "deny", "no");
    btns.append(bOnce, bSession, bDeny);
    const note = document.createElement("div");
    note.className = "perm-note";
    note.textContent = "等待你的决定（5 分钟未确认将按拒绝处理）";
    card.append(title, why, reason, body, btns, note);
    // 确认卡不进过程监视窗（窗内滚、会被滚走）：它是必须看到并操作的交互卡，
    // 挂在面板底部（说明卡 order:2 之后）常驻可见。不算执行步骤。
    traceEl.appendChild(card);
    card.style.order = "3";
    permissionCards.set(evt.id, card);
    // 必须操作的交互卡：显式恢复跟随并贴底（用户在等它，等同自己发消息的恢复入口）
    ctx.stickBottom = true;
    g('scrollBottom')();
  }


  return {
    $,
    CSS,
    document,
    g,
    requestAnimationFrame,
    subagentCards,
    autoThinkOpen: { get: () => autoThinkOpen, set: (v) => { autoThinkOpen = v; } },
    curMid: { get: () => curMid, set: (v) => { curMid = v; } },
    curRoundNo: { get: () => curRoundNo, set: (v) => { curRoundNo = v; } },
    editBox: { get: () => editBox, set: (v) => { editBox = v; } },
    historyCompletedMids: { get: () => historyCompletedMids, set: (v) => { historyCompletedMids = v; } },
    historyMids: { get: () => historyMids, set: (v) => { historyMids = v; } },
    liveBubble: { get: () => liveBubble, set: (v) => { liveBubble = v; } },
    liveMsgs: { get: () => liveMsgs, set: (v) => { liveMsgs = v; } },
    liveTracker: { get: () => liveTracker, set: (v) => { liveTracker = v; } },
    metaEl: { get: () => metaEl, set: (v) => { metaEl = v; } },
    metaTimer: { get: () => metaTimer, set: (v) => { metaTimer = v; } },
    noteBox: { get: () => noteBox, set: (v) => { noteBox = v; } },
    pendingCalls: { get: () => pendingCalls, set: (v) => { pendingCalls = v; } },
    permissionCards: { get: () => permissionCards, set: (v) => { permissionCards = v; } },
    placeholderOpen: { get: () => placeholderOpen, set: (v) => { placeholderOpen = v; } },
    procBox: { get: () => procBox, set: (v) => { procBox = v; } },
    qStart: { get: () => qStart, set: (v) => { qStart = v; } },
    roundNeedHead: { get: () => roundNeedHead, set: (v) => { roundNeedHead = v; } },
    subagentBox: { get: () => subagentBox, set: (v) => { subagentBox = v; } },
    thinkBox: { get: () => thinkBox, set: (v) => { thinkBox = v; } },
    thinkSeg: { get: () => thinkSeg, set: (v) => { thinkSeg = v; } },
    traceCurrent: { get: () => traceCurrent, set: (v) => { traceCurrent = v; } },
    traceEl: { get: () => traceEl, set: (v) => { traceEl = v; } },
    traceLast: { get: () => traceLast, set: (v) => { traceLast = v; } },
    traceLastAt: { get: () => traceLastAt, set: (v) => { traceLastAt = v; } },
    tracePhase: { get: () => tracePhase, set: (v) => { tracePhase = v; } },
    userClosedGroups: { get: () => userClosedGroups, set: (v) => { userClosedGroups = v; } },
    userToggledTrace: { get: () => userToggledTrace, set: (v) => { userToggledTrace = v; } },
    ProcGroups,
    TOOL_ICONS,
    TOOL_KIND,
    TRACE_MIN_STATE_MS,
    appendTrace,
    applySubagentEvent,
    attachToolResult,
    buildArgsBody,
    buildDiffBody,
    buildPermissionBody,
    decorateWriteCard,
    editBoxEl,
    ensureTrace,
    fmtElapsed,
    isEditTool,
    makeToolCallLine,
    makeToolResultLine,
    markTraceTurn,
    orderTraceSections,
    procBoxEl,
    recordCompletedHistory,
    resetPinMeters,
    showPermissionCard,
    subagentCardFor,
    syncEditBox,
    toolCallLine,
    toolDoingLabel,
    toolResultLine,
    traceCloseAtEnd,
    traceCurrentFromTracker,
    traceLine,
    traceLineInto,
    traceOpenForThinking,
    traceStart,
    traceTick,
    turnStartFromEvent,
    watchUserToggle,
  };
}

if (typeof module === "object" && module.exports) module.exports = { createLiveTrace };
else if (typeof self !== "undefined") self.createLiveTrace = createLiveTrace;
