// ---------- 左侧任务列表：按项目分组 + 折叠 + 重命名 + 拖动 ----------
// R2 拆文件：从 app.js 搬出。整块做成一个控制器，**列表自己的状态全部封闭在闭包里**
// （缓存、加载失败、重命名/确认态、拖动态、自动滚动），app.js 只通过返回值操作：
//
//   const list = createSessionList(deps);
//   list.load() / list.render() / list.cache / list.onSessionTitle(id) / list.initDrag()
//
// 为什么现在才搬：这块原本要读改 10 个 app.js 全局（confirmingDelete / taskDragId /
// sessionsCache …）。先把分组与拖动落位算法抽到 session_list_model.js（纯函数、可单测），
// 再把状态收进闭包，app.js 侧只剩 9 个触点，逐个改写成方法调用。
//
// 判定规则留在纯模型里；本文件只负责"量真实布局、写 DOM、挂事件"。

function createSessionList(deps) {
  const {
    $, api, toast, fmtTime, currentSession, UNGROUPED_KEY,
    SessionListModel,
    // 侧栏偏好（顺序表 + 折叠集合）整块由本控制器持有：它与列表渲染一一对应，
    // 装配根不需要直接读写。存储键与过去一致（sessionSidebarPrefs）。
    SidebarPrefs,
    onRowClick,          // (sid) => void         切会话
    onNewTaskInGroup,    // (workspace) => void   组头「＋」
    onDeleteSession,     // async (sid) => void   删除（缓存已乐观移除）
    onArchiveSession,    // async (sid) => void   归档
    onLoadError,         // (message) => void     列表拉取失败
    onLoaded,            // () => void            每次拉取完成
    onIdleTick,          // () => void            8 秒轮询外的可见性变化
    onFlushSeq,          // () => void            页面切走/隐藏时冲刷续接锚点
  } = deps;

  // 图标（icons.js 的 Lucide 子集，<head> 里已挂全局 Icons）：拿不到时退回旧字符，
  // Node 单测环境不受影响。
  const setIcon = (el, name, size, fallback) => {
    const html = typeof Icons !== "undefined" && Icons.svg && Icons.has(name) ? Icons.svg(name, size) : null;
    if (html) el.innerHTML = html; else el.textContent = fallback;
  };

  // ---- 列表自身状态（外部一律走下面暴露的方法） ----
  let cache = [];              // 最近一次拉取的任务列表，删除的乐观更新直接改它
  let loadFailed = false;      // 最近一次列表拉取失败（要在列表区说出来）
  let loadError = "";          // 失败原因：放进提示行的 title，正文只放短句
  let confirmingDelete = null; // 正处于"确认删除"状态的任务 id（二次确认，防误触）
  let confirmingArchive = null;// 正处于"确认归档"状态的任务 id（行内「确认」按钮）
  let renamingSession = null;  // 正在重命名的任务 id（行内出现输入框）
  let filterText = "";         // 过滤框关键词（按标题包含匹配；空串 = 不过滤）
  let groupDragId = null;      // 正在拖动的文件夹组键
  let groupDragMoved = false;
  let taskDragId = null;       // 正在拖动的任务 id
  let taskDragMoved = false;
  let pendingSessionList = null;  // 拖动期间到达的新列表：松手后再换上
  let autoScrollStep = 0;      // 边缘自动滚动速度（px/帧），0 = 不滚
  let autoScrollFrame = 0;     // 正在跑的 rAF 句柄
  let statePollTimer = null;

  let prefs = SidebarPrefs.read();
  const collapsedGroups = new Set(prefs.collapsed);
  const now = () => prefs;
  // 组序算法来自 sidebar_prefs.js（装配根只把 SidebarPrefs 传进来，这里现取，
  // 避免再多一个参数、也避免装配根在时序上依赖 sidebar_prefs.js 的加载顺序）
  const orderGroupKeys = SidebarPrefs.orderGroups;

  function saveCollapsedGroups() {
    prefs = SidebarPrefs.saveCollapsed(prefs, collapsedGroups);
  }
  function saveGroupOrder(keys) {
    const saved = SidebarPrefs.saveOrder(prefs, keys);
    if (saved) prefs = saved;
  }

  const isDragging = () => taskDragId !== null || groupDragId !== null;

  // ---------------- 拉取 ----------------
  async function load() {
    try {
      const data = await api("/api/sessions");
      loadFailed = false;
      loadError = "";
      const next = Array.isArray(data) ? data : [];
      // 正在拖着任务行时后台轮询回来了：先接住数据（拖拽落点按最新列表算），
      // 不重画——重画会抹掉浏览器原生拖动，手一松就"什么都没发生"。
      if (taskDragId === null) cache = next;
      else pendingSessionList = next;
      onLoaded?.();
    } catch (e) {
      // 拉取失败必须显式说出来：接口 500 时列表区原先只剩"还没有任务，发一条消息
      // 即创建"，用户读到的结论是"任务数据丢了"，而真因只在 backend 日志里
      //（2026-10-09 GET /api/sessions 因注入点被 import 期取成 None 而 500，
      // 就被当成"改了之后没数据了"）。这里保留上一次成功的缓存继续显示，
      // 另在列表顶部顶一行可点击重试的提示。
      loadFailed = true;
      loadError = String((e && e.message) || "未知错误");
      onLoadError?.(loadError);
    }
    if (isDragging()) return;   // 拖动中：等收尾再画（见 pendingSessionList）
    render();                   // 两条路径都重画：失败时也要把提示行画出来
  }

  // 列表状态轮询：state 是服务端内存态，只在"当前会话"的回合边界事件里刷新
  // 列表是不够的——别的会话在别处跑完时本页看不到。低频轮询兜住这个缺口；
  // 页面隐藏（切标签/最小化）时跳过，不白费请求，回到前台立刻补一次。
  function startPolling() {
    if (statePollTimer) return;
    statePollTimer = setInterval(() => {
      if (!document.hidden) load();
    }, 8000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) load();
      else onFlushSeq?.();   // 切走/后台：把待写的续接锚点落盘（rAF 在后台会暂停）
    });
    // 关页面/刷新：同步冲刷待写锚点，否则最近 1 秒内的 seq 会丢——刷新后
    // 会从更早的位置补发（内容正确，但白重放一段，且可能重复渲染用户气泡）
    window.addEventListener("pagehide", () => onFlushSeq?.());
  }

  // ---------------- 行内交互 ----------------
  async function submitRename(id, title) {
    title = (title || "").trim();
    if (!title) { renamingSession = null; render(); return; }
    try {
      await api(`/api/sessions/${encodeURIComponent(id)}/rename`,
        { method: "POST", body: JSON.stringify({ title }) });
      const s = cache.find(x => x.id === id);
      if (s) s.title = title;
    } catch (e) { toast("重命名失败：" + e.message, "error"); }
    renamingSession = null;
    render();
  }

  function removeLocal(id) {
    // 乐观更新：点击"删除"瞬间先在本地移除该行（请求后台进行），失败再回滚刷新。
    // 原先要等 DELETE + 列表刷新两个往返都回来 UI 才动，页面忙时会被感知成"点了没反应"。
    cache = cache.filter(s => s.id !== id);
    render();
  }

  // 服务端首轮结束后 AI 总结出的新任务名（SSE session_title）：就地改缓存并
  // 重画列表。正在重命名的那一行不碰——用户手已经放在输入框里了，此刻换掉
  // 标题只会让人以为输入丢了（服务端侧也已标记手动，不会覆盖）。
  function onSessionTitle(id, title) {
    const s = cache.find(x => x.id === id);
    if (!s) return;                 // 归档区/别的会话：列表里没有它，等下次拉取
    if (renamingSession === id) return;
    if (!title || s.title === title) return;
    s.title = title;
    render();
  }

  /** 外部点击 / 新任务等场景：取消挂着的归档确认。 */
  function clearArchiveConfirm() {
    if (confirmingArchive === null) return false;
    confirmingArchive = null;
    render();
    return true;
  }

  /** 新任务视图：顺带取消删除确认（与过去 newTask 里的行为一致）。 */
  function clearDeleteConfirm() {
    confirmingDelete = null;
  }

  // ---------------- 渲染 ----------------
  // 预览文本清理：去 markdown 修饰、压成一行。列表改成一行一个会话后，
  // 预览只在悬浮提示里出现（沿用原先预览行的清理规则）。
  function cleanPreview(raw) {
    return String(raw).replace(/\*\*|__|`/g, "")
      .replace(/^\s{0,3}#{1,6}\s+/, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\s+/g, " ").trim();
  }

  // 任务状态徽标：state 来自 GET /api/sessions（后端内存态现算）。
  // none / 未知值返回 null（不占位）——"从没跑过"和"老后端不返回 state"都
  // 退化成原样，不画空点。其余返回一个小圆点元素。
  function stateBadge(state) {
    const meta = {
      running: { cls: "running", text: "●", title: "运行中" },
      waiting: { cls: "waiting", text: "● 等待确认", title: "等待你确认权限" },
      done: { cls: "done", text: "●", title: "已完成" },
      error: { cls: "error", text: "●", title: "上一轮出错" },
      // 上次进程退出时这一轮还没跑完：与绿/红点同为"结果未查看"徽标，
      // 但从库里恢复（重启后依然在，直到用户点进去看过）。
      interrupted: { cls: "interrupted", text: "◐", title: "上次运行被中断" },
      // 已请求停止、回合还在退：通常卡在正在执行的那个工具上（模型请求、
      // 权限等待、轮间检查点都是毫秒级响应停止）。报 running 会让用户
      // 以为"点了停止没反应"。
      stopping: { cls: "stopping", text: "◌ 停止中", title: "已请求停止，正在结束当前步骤" },
    }[state];
    if (!meta) return null;
    const el = document.createElement("span");
    el.className = "t-state " + meta.cls;
    el.textContent = meta.text;
    el.title = meta.title;
    return el;
  }

  function taskRow(s, list, groupKey = UNGROUPED_KEY) {
    const li = document.createElement("li");
    li.className = "task" + (s.id === currentSession() ? " active" : "");

    // 重命名状态：标题位置换成输入框（Enter 确认 / Esc 或失焦取消）
    if (s.id === renamingSession) {
      const inp = document.createElement("input");
      inp.className = "t-rename";
      inp.value = s.title || "";
      const done = () => submitRename(s.id, inp.value);
      inp.addEventListener("keydown", (e) => {
        // IME 组合态：Enter 交给输入法选词，别当确认（否则拼音没上屏就提交了）
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") done();
        if (e.key === "Escape") { renamingSession = null; render(); }
      });
      inp.addEventListener("blur", () => { if (renamingSession === s.id) done(); });
      inp.addEventListener("click", (e) => e.stopPropagation());
      li.appendChild(inp);
      return li;
    }

    // 二次确认状态：这一行变成"确认删除？[删除][取消]"，不做弹窗
    if (s.id === confirmingDelete) {
      li.classList.add("confirming");
      const q = document.createElement("div");
      q.className = "t-question";
      q.textContent = "确认删除？";
      const yes = document.createElement("button");
      yes.className = "t-yes";
      yes.textContent = "删除";
      yes.addEventListener("click", (e) => {
        e.stopPropagation();
        confirmingDelete = null;
        void onDeleteSession(s.id);
      });
      const no = document.createElement("button");
      no.className = "t-no";
      no.textContent = "取消";
      no.addEventListener("click", (e) => {
        e.stopPropagation();
        confirmingDelete = null;
        render();
      });
      li.append(q, yes, no);
      return li;
    }

    // 归档确认：标题旁浮出「确认」按钮，点行内其它地方即取消
    if (s.id === confirmingArchive) {
      li.classList.add("confirming");
      const title = document.createElement("div");
      title.className = "t-title";
      title.textContent = s.title || "新任务";
      const yes = document.createElement("button");
      yes.className = "t-yes";
      yes.textContent = "确认";
      yes.title = "确认归档";
      yes.addEventListener("click", (e) => {
        e.stopPropagation();
        confirmingArchive = null;
        void onArchiveSession(s.id);
      });
      // 行内其余区域的点击也算"其他地方"：取消确认，不切会话
      li.addEventListener("click", (e) => {
        e.stopPropagation();
        confirmingArchive = null;
        render();
      });
      li.append(title, yes);
      li.title = s.title || "";
      return li;
    }

    const title = document.createElement("div");
    title.className = "t-title";
    const name = document.createElement("span");
    name.className = "t-name";
    name.textContent = s.title || "新任务";
    title.appendChild(name);
    const time = document.createElement("span");
    time.className = "t-time";
    time.textContent = fmtTime(s.updated);
    // 状态徽标：只在非 idle 时出现（idle 就是平时的样子，不画点免得满屏灰）。
    // 不只靠颜色区分——running 用会呼吸的圆点，waiting 额外给文字，色盲也可辨。
    const state = stateBadge(s.state);
    const rename = document.createElement("button");
    rename.className = "t-del";
    setIcon(rename, "pencil", 14, "✏️");
    rename.title = "重命名";
    rename.addEventListener("click", (e) => {
      e.stopPropagation();
      confirmingArchive = null;  // 进重命名态：别的行上挂着的确认按钮一并收起
      renamingSession = s.id;
      render();
      const inp = document.querySelector(".t-rename");
      if (inp) { inp.focus(); inp.select(); }
    });
    const del = document.createElement("button");
    del.className = "t-del";
    setIcon(del, "archive", 14, "🗄");
    del.title = "归档任务";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      confirmingDelete = null;
      confirmingArchive = s.id;  // 行内二次确认：浮出「确认」按钮，点其他地方即消失
      render();
    });
    // 注意 state 可能是 null（idle 无徽标）：appendChild(null) 会插入字面量
    // "null"，必须过滤掉空值再 append。
    li.classList.add("task-standard");
    const heading = document.createElement("div"); heading.className = "t-heading";
    heading.append(name, time); title.prepend(heading);
    const actions = document.createElement("span"); actions.className = "task-actions";
    actions.append(rename, del);
    li.append(...[title, state, actions].filter(Boolean));
    // 一行一个会话：最后一条消息的摘要不占第二行，挪进悬浮提示（换行即第二行）。
    // 信息没丢，只是从"常驻占一屏"改成"想知道再看"。
    li.title = s.preview ? `${s.title || "新任务"}\n${cleanPreview(s.preview)}` : (s.title || "");
    li.addEventListener("click", () => {
      confirmingDelete = null;
      confirmingArchive = null;
      onRowClick(s.id);
    });
    makeTaskDraggable(li, s, groupKey);
    return li;
  }

  function makeTaskDraggable(li, s, groupKey) {
    // 行本身不可拖：拖动源只给行首的 ⠿ 抓手（见文件里的拖动说明）
    // 过滤生效期间不挂抓手：可见行已不与真实顺序一一对应，此时拖出的
    // 顺序不可信（松手会把过滤后的 DOM 顺序当成真实顺序落盘）。
    if (filterText) return;
    li.dataset.sid = s.id;
    li.dataset.gkey = groupKey;
    const grip = document.createElement("span");
    grip.className = "t-grip";
    setIcon(grip, "grip-vertical", 12, "⠿");
    grip.title = "拖动调整顺序";
    grip.setAttribute("aria-hidden", "true");
    grip.draggable = true;
    grip.addEventListener("dragstart", (e) => {
      if (groupDragId !== null) { e.preventDefault(); return; }   // 两条拖动通道互斥
      taskDragId = s.id;
      taskDragMoved = false;
      li.classList.add("dragging");
      e.stopPropagation();   // 不让 dragstart 冒泡到组头
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", `s:${s.id}`);  // 只用于让 Firefox 起拖
    });
    li.prepend(grip);
  }

  // 列表拉取失败时的一行提示：点一下立刻重试（比等 8 秒轮询快）。用 role/tabIndex
  // 让它键盘可达——这行是"列表为什么是空的"的唯一解释，读屏用户也得够得着。
  function listErrorRow() {
    const li = document.createElement("li");
    li.className = "task error";
    li.setAttribute("role", "button");
    li.tabIndex = 0;
    li.textContent = "列表加载失败 · 点此重试";
    li.title = loadError;
    const retry = () => load();
    li.addEventListener("click", retry);
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); retry(); }
    });
    return li;
  }

  function render() {
    // 拖动中不重画（会掐断浏览器原生拖动）；被跳过的这次重画记进 pendingSessionList，
    // 由 finishDrag 松手后补画——任何路径来的重画都不会被悄悄吞掉
    if (isDragging()) { pendingSessionList = cache; return; }
    const ul = $("task-list");
    ul.innerHTML = "";
    // 过滤关键词：按标题包含匹配（不区分大小写）。过滤生效期间折叠状态被忽略
    //（命中行必须看得见，否则"明明搜到了却展开不到"）、拖动被禁用（DOM 已不
    // 再与真实顺序一一对应，此时松手落位会把顺序写坏）。
    const kw = filterText.trim().toLowerCase();
    ul.classList.toggle("filtering", !!kw);
    const match = (s) => !kw || String(s.title || "").toLowerCase().includes(kw);
    if (loadFailed) ul.appendChild(listErrorRow());
    if (!cache.length) {
      if (loadFailed) return;  // 失败导致的"空"不是真的空，别再说"还没有任务"
      const li = document.createElement("li");
      li.className = "task empty";
      li.textContent = kw ? "（没有会话可过滤）" : "（还没有任务，发一条消息即创建）";
      ul.appendChild(li);
      return;
    }
    // 按项目分组与组序：纯逻辑在 session_list_model.js（分组 / 排序 / 折叠退化）。
    const groups = SessionListModel.groupSessions(cache);
    const groupHeader = (label, count, key) => {
      const head = document.createElement("li");
      head.className = "group-head";
      const collapsed = collapsedGroups.has(key);
      const icon = key === "__other__" ? "messages-square" : "folder";
      const iconFallback = key === "__other__" ? "💬" : "📁";
      const text = document.createElement("span");
      text.className = "gh-label";
      // 折叠标记/图标/名字分开成元素：只有名字可省略号截断，长项目名不会把
      // 折叠箭头和计数挤没（原来整串文本超宽时两端都会被裁）。
      const caret = document.createElement("span");
      caret.className = "gh-caret";
      setIcon(caret, collapsed ? "chevron-right" : "chevron-down", 13, collapsed ? "▸" : "▾");
      const iconEl = document.createElement("span");
      iconEl.className = "gh-ico";
      setIcon(iconEl, icon, 14, iconFallback);
      const name = document.createElement("span");
      name.className = "gh-name";
      name.textContent = label;
      const countEl = document.createElement("span");
      countEl.className = "gh-count";
      countEl.textContent = `(${count})`;
      text.append(caret, iconEl, name, countEl);
      text.title = `${label} · ${count} 个任务 · 点击${collapsed ? "展开" : "折叠"}`;
      text.addEventListener("click", () => {
        collapsed ? collapsedGroups.delete(key) : collapsedGroups.add(key);
        saveCollapsedGroups();
        render();
      });
      // 拖动文件夹：整行按住即可拖（不再显示 ⠿ 抓手；点一下折叠仍是点击，不移动不会起拖）。
      // 拖动中按指针在目标文件夹的上/下半区插到它之前/之后，松手后落盘顺序。
      // "其他"是兜底分组，不是项目，不参与排序。过滤生效期间不挂抓手（同任务行）。
      head.title = key === UNGROUPED_KEY ? "没有归属项目的任务" : "点名称展开/折叠；按住整行拖动可调整文件夹顺序";
      head.dataset.gkey = key;
      const grip = document.createElement("span");
      grip.className = "gh-grip";
      setIcon(grip, "grip-vertical", 12, "⠿");
      grip.setAttribute("aria-hidden", "true");
      if (key !== UNGROUPED_KEY && !kw) {
        head.classList.add("draggable");
        head.draggable = true;   // 整行是拖动源（抓手不显示，按住文件夹行即可拖）
        head.addEventListener("dragstart", (e) => {
          if (e.target.closest(".gh-add")) { e.preventDefault(); return; }   // 从「＋」上起拖没意义
          if (taskDragId !== null) { e.preventDefault(); return; }   // 两条拖动通道互斥
          groupDragId = key;
          groupDragMoved = false;
          head.classList.add("dragging");
          e.stopPropagation();
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", `g:${key}`);  // 只用于让 Firefox 起拖
        });
      }
      head.addEventListener("dragover", (e) => {
        if (groupDragId === null) return;
        e.preventDefault();
        e.stopPropagation();   // 文件夹拖动归组头处理：列表层不再按任务落点算一次
        e.dataTransfer.dropEffect = "move";
        if (groupDragId === key) return;
        const r = head.getBoundingClientRect();
        // 上半区插到本组之前，下半区插到本组之后（与"拖动文件夹"的直觉一致）
        groupDragMoved = true;
        placeGroupLocally(ul, groupDragId, key, e.clientY >= r.top + r.height / 2);
      });
      if (!kw) head.appendChild(grip);
      head.appendChild(text);
      // 项目组头部「＋」：新建一个直接绑定该项目的任务（首条消息建会话时原子绑定）
      if (key !== "__other__") {
        const g = groups.get(key);
        const add = document.createElement("button");
        add.className = "gh-add";
        setIcon(add, "plus", 14, "＋");
        add.title = `在 ${label} 里新建任务`;
        add.addEventListener("click", (e) => {
          e.stopPropagation();
          onNewTaskInGroup(g.items[0].workspace);  // 组内任务的 workspace 即该项目的绝对路径
        });
        head.appendChild(add);
      }
      return head;
    };
    // 项目组在前：按用户拖出的顺序（没拖过的按名排），"其他"固定垫底
    const keys = SessionListModel.orderedKeys(groups, orderGroupKeys, now().order);
    const onlyOneGroup = SessionListModel.isFlat(keys);
    let anyVisible = false;
    for (const key of keys) {
      const g = groups.get(key);
      const visible = kw ? g.items.filter(match) : g.items;
      if (kw && !visible.length) continue;   // 过滤后空组：组头也一并藏起来
      anyVisible = true;
      // 只有一个组且是"其他"（全场都没有项目）时不显示组头——列表退化为平铺
      // （此时也没有拖动抓手：单个兜底组没有顺序可调）
      if (!(onlyOneGroup && key === UNGROUPED_KEY)) {
        ul.appendChild(groupHeader(g.label, visible.length, key));
      }
      if (!kw && collapsedGroups.has(key) && !onlyOneGroup) continue;
      for (const s of visible) {
        ul.appendChild(taskRow(s, cache, key));
      }
    }
    if (kw && !anyVisible) {
      const li = document.createElement("li");
      li.className = "task empty";
      li.textContent = `（没有匹配"${filterText.trim()}"的会话）`;
      li.title = "换个关键词试试；按 Esc 清空过滤";
      ul.appendChild(li);
    }
    // 末尾垫一个空落点：把任务拖到最后一个文件夹（或最下面）时能命中"追加到此处"
    const tail = document.createElement("li");
    tail.className = "list-tail";
    // 末尾落点挂在最后一个【看得见】的文件夹上：末尾文件夹折叠时不让它指向空组
    tail.dataset.gkey = SessionListModel.tailGroupKey(keys, collapsedGroups, onlyOneGroup);
    tail.setAttribute("aria-hidden", "true");
    ul.appendChild(tail);
  }

  // ---------------- 拖动 ----------------
  // 拖动文件夹时把该组（组头 + 它的任务行）整体挪到目标组之前/之后。先用
  // DocumentFragment 把整组从原位置"整段摘下"（一次插入即整组移除，不会出现
  // "组头走了、任务行还留在原处"的半截状态），再一次性插到落点。
  function placeGroupLocally(ul, movingKey, targetKey, after = false) {
    const heads = [...ul.querySelectorAll(":scope > .group-head[data-gkey]")];
    const from = heads.find(h => h.dataset.gkey === movingKey);
    const to = heads.find(h => h.dataset.gkey === targetKey);
    if (!from || !to || from === to) return;
    const rows = [];
    // 先用 nextElementSibling 把整段行收齐再动 DOM：移动后前后指针都会变
    for (let el = from.nextElementSibling; el && !el.classList.contains("group-head"); el = el.nextElementSibling) {
      rows.push(el);
    }
    // 落点：插到目标组之前 / 之后（最后一段行之后，没有行就是组头之后）
    let ref = to;
    if (after) {
      ref = to.nextElementSibling;
      while (ref && !ref.classList.contains("group-head")) ref = ref.nextElementSibling;
    }
    const fragment = document.createDocumentFragment();
    fragment.append(from, ...rows);
    ul.insertBefore(fragment, ref);
  }

  // 文件夹顺序以 DOM 为准落盘：把每个组头后面的任务行归到该组名下（拖动只改了
  // 位置，没改数据），"其他"/平铺区属于此前最近的那个项目组。
  function orderGroupsFromDom(ul) {
    let current = UNGROUPED_KEY;
    for (const el of ul.children) {
      if (el.classList.contains("group-head") && el.dataset.gkey) current = el.dataset.gkey;
      else if (el.classList.contains("task") && el.dataset.sid && el.dataset.gkey !== current) {
        el.dataset.gkey = current;
      }
    }
  }

  let dropHintNow = null;   // 当前显示的落点提示（el + class）
  function clearTaskDropHint() {
    dropHintNow = null;
    const ul = $("task-list");
    if (!ul) return;
    for (const el of ul.querySelectorAll(".drop-before, .drop-after, .drop-into")) {
      el.classList.remove("drop-before", "drop-after", "drop-into");
    }
  }

  function showOnly(el, cls) {
    if (dropHintNow && dropHintNow.el === el && dropHintNow.cls === cls) return;
    clearTaskDropHint();
    dropHintNow = el ? { el, cls } : null;
    if (el) el.classList.add(cls);
  }

  // 把「源行 + 落点」换算成目标文件夹的完整任务顺序（纯逻辑在 session_list_model.js）。
  function computeTaskOrder(rows, sourceInGroup, sid, target) {
    return SessionListModel.computeTaskOrder(rows, sourceInGroup, sid, target);
  }

  function insertTaskRow(ul, source, target) {
    if (!source || !target) return;
    const parent = target.li.parentNode;
    if (!parent) return;
    if (target.pos === "before" || target.pos === "after") {
      const items = [...ul.querySelectorAll(`.task[data-gkey="${cssEsc(target.gkey)}"]`)];
      const order = computeTaskOrder(items.map(r => r.dataset.sid), source.dataset.gkey === target.gkey,
        source.dataset.sid, target);
      if (order === null) return;   // 落在原处：不动
      const at = order.indexOf(source.dataset.sid);
      const prevId = at > 0 ? order[at - 1] : null;
      const prevRow = prevId === null ? null : items.find(r => r.dataset.sid === prevId);
      let ref;
      if (prevRow) ref = prevRow.nextSibling;   // 跟在上一行后面
      else {
        const head = ul.querySelector(`:scope > .group-head[data-gkey="${cssEsc(target.gkey)}"]`);
        if (!head) return;
        ref = head.nextSibling;                 // 空文件夹：跟在组头后面
      }
      if (ref === source) return;               // 已经在位
      source.dataset.gkey = target.gkey;
      parent.insertBefore(source, ref);         // 目标行与源行同一父节点：插到它前面即落在槽位
      return;
    }
    // 落在组头 / 末尾落点：接到该文件夹末尾
    const head = ul.querySelector(`:scope > .group-head[data-gkey="${cssEsc(target.gkey)}"]`);
    if (!head) return;
    let last = head;
    for (let el = head.nextElementSibling; el && !el.classList.contains("group-head"); el = el.nextElementSibling) {
      if (el.classList.contains("task")) last = el;
    }
    if (last === source) return;
    source.dataset.gkey = target.gkey;
    parent.insertBefore(source, last.nextSibling);
  }

  // 按指针位置算出落点：{ li, pos: "before"|"after"|"into", gkey }。
  // 这里只负责"量几何"（真实布局只能从 DOM 拿），判定规则在
  // session_list_model.js 的 dropTarget（可按任意几何单测）。
  function taskDropTarget(ul, clientY) {
    if (!ul) return null;
    const rows = [];
    for (const li of ul.querySelectorAll(".task[data-sid]")) {
      const r = li.getBoundingClientRect();
      rows.push({ li, sid: li.dataset.sid, gkey: li.dataset.gkey, top: r.top, height: r.height });
    }
    const heads = [...ul.querySelectorAll(":scope > .group-head[data-gkey]")].map((head) => {
      const r = head.getBoundingClientRect();
      return { li: head, gkey: head.dataset.gkey, top: r.top, bottom: r.bottom };
    });
    const tailEl = ul.querySelector(":scope > .list-tail");
    const tail = tailEl ? { li: tailEl, gkey: tailEl.dataset.gkey } : null;
    const hit = SessionListModel.dropTarget({ rows, heads, tail, clientY });
    return hit && { li: hit.row?.li || hit.head?.li || hit.tail?.li, pos: hit.pos, gkey: hit.gkey };
  }

  // 拖动收尾（document 上只挂一次）：清状态、换上新列表、按需重画一次。
  // 任何路径（松手、拖到窗口外、列表被外部原因重建）都走这里，标志位不会漏清。
  function finishDrag() {
    if (!isDragging()) return;
    const ul = $("task-list");
    const movedTask = taskDragMoved;
    const movedGroup = groupDragMoved;
    taskDragId = null;
    groupDragId = null;
    taskDragMoved = false;
    groupDragMoved = false;
    autoScrollStep = 0;
    cancelAnimationFrame(autoScrollFrame);
    autoScrollFrame = 0;
    if (ul) {
      for (const el of ul.querySelectorAll(".dragging")) el.classList.remove("dragging");
      if (movedGroup) {
        orderGroupsFromDom(ul);
        saveGroupOrder([...ul.querySelectorAll(":scope > .group-head[data-gkey]")].map(h => h.dataset.gkey));
      }
    }
    clearTaskDropHint();
    const latest = pendingSessionList;
    pendingSessionList = null;
    if (latest) cache = latest;
    if (movedTask || movedGroup || latest) render();
  }

  // 任务列表的两条拖动通道，都在列表层统一接线（行是每次重画新建的，挂在行上的
  // 监听不承担"算落点"的职责）：
  //   1. 拖动行里的任务 → 按指针坐标在任务行之间落位（含跨文件夹）；
  //   2. 拖动文件夹 → 在组头之间落位，松手后保存文件夹顺序。
  function initDrag() {
    const ul = $("task-list");
    if (!ul) return;
    ul.addEventListener("dragover", (e) => {
      if (taskDragId === null) return;   // 文件夹拖动由各自的组头处理（组头会 stopPropagation）
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const source = ul.querySelector(`.task[data-sid="${cssEsc(taskDragId)}"]`);
      const nowGroup = source ? source.dataset.gkey : null;
      const target = taskDropTarget(ul, e.clientY);
      if (!target) { clearTaskDropHint(); return; }
      // 跨文件夹：只在目标文件夹上高亮，不画行间插入线——任务不属于那个项目，
      // 松手后列表按真实归属重画即归位（任务归属由"工作区"决定，拖动不改数据）。
      if (target.gkey !== nowGroup) {
        const marker = target.pos === "into"
          ? target.li
          : (ul.querySelector(`:scope > .group-head[data-gkey="${cssEsc(target.gkey)}"]`) || target.li);
        showOnly(marker, "drop-into");
        return;
      }
      if (target.pos === "into") { showOnly(target.li, "drop-into"); return; }
      showOnly(target.li, target.pos === "before" ? "drop-before" : "drop-after");
      taskDragMoved = true;
      insertTaskRow(ul, source, target);
    });
    // 拖到列表上下边缘时自动滚动：列表很长时，否则最后一屏的任务永远拽不到上面
    ul.addEventListener("dragover", (e) => {
      if (!isDragging()) return;
      const r = ul.getBoundingClientRect();
      const edge = 36;
      const next = e.clientY < r.top + edge ? -10 : e.clientY > r.bottom - edge ? 10 : 0;
      if (next === autoScrollStep && autoScrollFrame) return;
      autoScrollStep = next;
      if (autoScrollStep && !autoScrollFrame) autoScrollFrame = requestAnimationFrame(stepAutoScroll);
    });
    const stepAutoScroll = () => {
      autoScrollFrame = 0;
      if (!isDragging() || autoScrollStep === 0) return;   // 指针离开边缘即停
      ul.scrollTop += autoScrollStep;
      autoScrollFrame = requestAnimationFrame(stepAutoScroll);
    };
    // 拖出列表：清掉插入线（dropEffect 变成 none，松手即取消）
    ul.addEventListener("dragleave", (e) => {
      if (taskDragId === null) return;
      if (!e.relatedTarget || !ul.contains(e.relatedTarget)) clearTaskDropHint();
    });
    // 松手/拖出窗口都走同一条收尾路径；挂在 document 捕获阶段，拖动源被搬走也不丢
    document.addEventListener("dragend", finishDrag, true);
    document.addEventListener("drop", finishDrag, true);
    ul.addEventListener("drop", (e) => e.preventDefault());
  }

  // ---------------- 过滤框 ----------------
  // 输入即过滤（render 里按标题包含匹配）。Esc 清空并交还焦点；
  // ⌘K/Ctrl+K 从页面任何地方聚焦进来（会话一多，肉眼扫列表找会话太慢）。
  // 挂在 initFilter 一次性绑定：输入框不在重画范围内，焦点不会被打断。
  function initFilter() {
    const input = $("task-filter");
    if (!input || input.dataset.filterBound) return;
    input.dataset.filterBound = "1";
    input.addEventListener("input", () => {
      filterText = input.value;
      render();
    });
    input.addEventListener("keydown", (e) => {
      // IME 组合态的 Esc 是给输入法的，不当"清空"处理
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && input.value) {
        e.stopPropagation();   // 只消费"清空过滤"，别让全局 Esc 处理器跟着动
        input.value = "";
        filterText = "";
        render();
        input.blur();
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.isComposing || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      input.focus();
      input.select();
    });
  }

  return {
    load, render, startPolling, initDrag, initFilter, onSessionTitle,
    removeLocal, submitRename, clearArchiveConfirm, clearDeleteConfirm, stateBadge,
    get cache() { return cache; },
    get loadFailed() { return loadFailed; },
    get isDragging() { return isDragging(); },
  };
}

// 选择器里的 id/目录名转义：目录名可能带引号或反斜杠，CSS.escape 缺失时退化为
// 转义引号（与文件里既有的写法一致）。
function cssEsc(value) {
  return (window.CSS && CSS.escape) ? CSS.escape(String(value)) : String(value).replace(/["\\]/g, "\\$&");
}

if (typeof module === "object" && module.exports) module.exports = { createSessionList, cssEsc };
else if (typeof self !== "undefined") { self.createSessionList = createSessionList; self.cssEsc = cssEsc; }
