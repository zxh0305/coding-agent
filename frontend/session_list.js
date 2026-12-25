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
    onMoveSession,       // async (sid, workspacePath, label) => void  跨项目拖放会话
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
  let pointerDrag = null;      // Pointer Events 拖动态（5px 阈值，替代原生 HTML5 DnD）
  let suppressClickUntil = 0;  // 刚结束拖动后吞掉浏览器补发的 click
  let dropLineEl = null;       // 2px 带圆点插入线（挂在 document.body）
  let dragGhostEl = null;      // 跟手悬浮胶囊（挂在 document.body）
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

  const isDragging = () => Boolean(pointerDrag && pointerDrag.active) || taskDragId !== null || groupDragId !== null;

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
      if (Date.now() < suppressClickUntil) return;
      confirmingDelete = null;
      confirmingArchive = null;
      onRowClick(s.id);
    });
    makeTaskDraggable(li, s, groupKey);
    return li;
  }

  function makeTaskDraggable(li, s, groupKey) {
    // 去掉行首 ⠿ 抓手图标：整行按住移动 >=5px 即起拖（点击不误触），过滤生效期间禁拖。
    li.dataset.sid = s.id;
    li.dataset.gkey = groupKey;
    if (groupKey !== UNGROUPED_KEY) li.classList.add("in-group");
    if (filterText) return;
    li.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest("button, input")) return;
      startPointerDrag(e, {
        kind: "task",
        sid: s.id,
        gkey: groupKey,
        label: s.title || "新任务",
        sourceEl: li,
      });
    });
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
        if (Date.now() < suppressClickUntil) return;
        collapsed ? collapsedGroups.delete(key) : collapsedGroups.add(key);
        saveCollapsedGroups();
        render();
      });
      // 拖动文件夹：Pointer Events 整行按住移动 >=5px 起拖（点一下折叠仍是点击）；
      // 拖动中自动折起子项，按整组包围盒算 2px 插入线，松手落盘顺序。
      // "其他"是兜底分组，不是项目，不参与排序。过滤生效期间禁拖。
      head.title = key === UNGROUPED_KEY ? "没有归属项目的任务" : "点击展开/折叠；按住拖动可调整文件夹顺序";
      head.dataset.gkey = key;
      const gRef = groups.get(key);
      if (gRef && gRef.items[0] && gRef.items[0].workspace) {
        head.dataset.workspace = gRef.items[0].workspace;
      }
      if (key !== UNGROUPED_KEY && !kw) {
        head.classList.add("draggable");
        head.addEventListener("pointerdown", (e) => {
          if (e.button !== 0) return;
          if (e.target.closest(".gh-add")) return;
          startPointerDrag(e, {
            kind: "group",
            gkey: key,
            label,
            count,
            sourceEl: head,
          });
        });
      }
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

  // ---------------- Pointer Events 拖动（5px 阈值 + 悬浮胶囊 + 插入线） ----------------
  function ensureDragOverlays() {
    if (!dropLineEl) {
      dropLineEl = document.createElement("div");
      dropLineEl.className = "sidebar-drop-line";
      dropLineEl.setAttribute("aria-hidden", "true");
      document.body.appendChild(dropLineEl);
    }
    if (!dragGhostEl) {
      dragGhostEl = document.createElement("div");
      dragGhostEl.className = "sidebar-drag-ghost";
      dragGhostEl.setAttribute("aria-hidden", "true");
      document.body.appendChild(dragGhostEl);
    }
  }

  function clearPointerHints() {
    if (dropLineEl) dropLineEl.style.display = "none";
    const ul = $("task-list");
    if (!ul) return;
    for (const el of ul.querySelectorAll(".drop-before, .drop-after, .drop-into")) {
      el.classList.remove("drop-before", "drop-after", "drop-into");
    }
  }

  function setGhostContent(kind, label, badgeText = "") {
    if (!dragGhostEl) return;
    dragGhostEl.innerHTML = "";
    if (kind === "group") {
      const ico = document.createElement("span");
      ico.className = "sdg-ico";
      setIcon(ico, "folder", 14, "📁");
      dragGhostEl.appendChild(ico);
    }
    const text = document.createElement("span");
    text.className = "sdg-label";
    text.textContent = label;
    dragGhostEl.appendChild(text);
    if (badgeText) {
      const badge = document.createElement("span");
      badge.className = "sdg-badge";
      badge.textContent = badgeText;
      dragGhostEl.appendChild(badge);
    }
  }

  function groupBlocksFromDom(ul) {
    const heads = [...ul.querySelectorAll(":scope > .group-head[data-gkey]")];
    return heads.map((head) => {
      const rows = [];
      for (let el = head.nextElementSibling; el && !el.classList.contains("group-head"); el = el.nextElementSibling) {
        if (el.classList.contains("task") && el.dataset.sid && !el.classList.contains("is-group-hidden")) {
          rows.push(el);
        }
      }
      const hr = head.getBoundingClientRect();
      let bottom = hr.bottom;
      if (rows.length) bottom = rows[rows.length - 1].getBoundingClientRect().bottom;
      const nameEl = head.querySelector(".gh-name");
      return {
        head,
        gkey: head.dataset.gkey,
        workspace: head.dataset.workspace || "",
        label: nameEl ? nameEl.textContent : head.dataset.gkey,
        rows,
        top: hr.top,
        bottom,
        left: hr.left,
        width: hr.width,
      };
    });
  }

  function updatePointerAutoScroll(ul, clientY) {
    const r = ul.getBoundingClientRect();
    const edge = 36;
    const next = clientY < r.top + edge ? -10 : clientY > r.bottom - edge ? 10 : 0;
    if (next === autoScrollStep && autoScrollFrame) return;
    autoScrollStep = next;
    if (autoScrollStep && !autoScrollFrame) {
      const step = () => {
        autoScrollFrame = 0;
        if (!pointerDrag || !pointerDrag.active || autoScrollStep === 0) return;
        ul.scrollTop += autoScrollStep;
        autoScrollFrame = requestAnimationFrame(step);
      };
      autoScrollFrame = requestAnimationFrame(step);
    }
  }

  function startPointerDrag(e, info) {
    if (pointerDrag) cancelPointerDrag();
    pointerDrag = {
      ...info,
      startX: e.clientX,
      startY: e.clientY,
      active: false,
      target: null,
    };
    window.addEventListener("pointermove", onPointerDragMove);
    window.addEventListener("pointerup", onPointerDragUp);
    window.addEventListener("pointercancel", onPointerDragCancel);
    window.addEventListener("keydown", onPointerDragKeyDown);
  }

  function onPointerDragKeyDown(e) {
    if (e.key === "Escape" && pointerDrag) {
      e.preventDefault();
      cancelPointerDrag();
    }
  }

  function onPointerDragMove(e) {
    const d = pointerDrag;
    if (!d) return;
    const ul = $("task-list");
    if (!ul) { cancelPointerDrag(); return; }

    if (!d.active) {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 5) return;
      d.active = true;
      if (d.kind === "group") groupDragId = d.gkey;
      else taskDragId = d.sid;
      ensureDragOverlays();
      document.body.classList.add("sidebar-dragging");
      d.sourceEl.classList.add("dragging");
      // 拖文件夹时自动折起子项，穿行长列表不卡顿
      if (d.kind === "group") {
        for (let el = d.sourceEl.nextElementSibling; el && !el.classList.contains("group-head"); el = el.nextElementSibling) {
          if (el.classList.contains("task")) el.classList.add("is-group-hidden");
        }
        setGhostContent("group", d.label, `${d.count} 项`);
      } else {
        setGhostContent("task", d.label);
      }
      dragGhostEl.style.display = "flex";
    }

    e.preventDefault();
    dragGhostEl.style.transform = `translate3d(${e.clientX + 12}px, ${e.clientY - 14}px, 0)`;
    updatePointerAutoScroll(ul, e.clientY);
    computePointerDropTarget(ul, e.clientX, e.clientY);
  }

  function computePointerDropTarget(ul, cx, cy) {
    const d = pointerDrag;
    clearPointerHints();
    d.target = null;

    const listRect = ul.getBoundingClientRect();
    if (cx < listRect.left - 48 || cx > listRect.right + 48) {
      if (d.kind === "task") setGhostContent("task", d.label);
      return;
    }

    const blocks = groupBlocksFromDom(ul);

    if (d.kind === "group") {
      // 仅在可排序的项目文件夹之间落位（"其他"固定垫底，不越过它）
      const sortable = blocks.filter((b) => b.gkey !== UNGROUPED_KEY);
      if (!sortable.length) return;
      let hit = null;
      for (let i = 0; i < sortable.length; i++) {
        const b = sortable[i];
        const mid = b.top + (b.bottom - b.top) / 2;
        if (cy < mid) {
          hit = { index: i, y: b.top - 1, left: b.left + 4, width: b.width - 8 };
          break;
        }
      }
      if (!hit) {
        const last = sortable[sortable.length - 1];
        hit = { index: sortable.length, y: last.bottom + 1, left: last.left + 4, width: last.width - 8 };
      }
      d.target = { type: "group-index", index: hit.index, keys: sortable.map((b) => b.gkey) };
      dropLineEl.style.left = `${hit.left}px`;
      dropLineEl.style.width = `${hit.width}px`;
      dropLineEl.style.top = `${hit.y}px`;
      dropLineEl.style.display = "block";
      return;
    }

    // 拖动会话：先定位命中的文件夹块
    const hitBlock = blocks.find((b) => cy >= b.top - 2 && cy <= b.bottom + 2);
    if (hitBlock && hitBlock.gkey !== d.gkey) {
      // 跨项目拖放：目标必须是拥有真实 workspace 路径的项目组
      if (hitBlock.gkey !== UNGROUPED_KEY && hitBlock.workspace) {
        hitBlock.head.classList.add("drop-into");
        setGhostContent("task", d.label, `→ ${hitBlock.label}`);
        d.target = {
          type: "task-cross",
          targetGkey: hitBlock.gkey,
          targetWorkspace: hitBlock.workspace,
          targetLabel: hitBlock.label,
        };
      } else {
        setGhostContent("task", d.label);
      }
      return;
    }

    // 同组内排序：按同组任务行中线算 2px 插入线
    setGhostContent("task", d.label);
    const sameRows = hitBlock
      ? hitBlock.rows
      : [...ul.querySelectorAll(`.task[data-sid][data-gkey="${cssEsc(d.gkey)}"]`)];
    if (!sameRows.length) return;
    let best = null;
    for (let i = 0; i < sameRows.length; i++) {
      const r = sameRows[i].getBoundingClientRect();
      if (cy < r.top + r.height / 2) {
        best = { index: i, y: r.top - 1, left: r.left + 12, width: r.width - 20 };
        break;
      }
    }
    if (!best) {
      const last = sameRows[sameRows.length - 1].getBoundingClientRect();
      best = { index: sameRows.length, y: last.bottom + 1, left: last.left + 12, width: last.width - 20 };
    }
    d.target = {
      type: "task-index",
      gkey: d.gkey,
      index: best.index,
      rowIds: sameRows.map((r) => r.dataset.sid),
    };
    dropLineEl.style.left = `${best.left}px`;
    dropLineEl.style.width = `${best.width}px`;
    dropLineEl.style.top = `${best.y}px`;
    dropLineEl.style.display = "block";
  }

  function applyIntraGroupReorder(gkey, sid, rowIds, toIndex) {
    const fromIdx = rowIds.indexOf(sid);
    if (fromIdx < 0) return false;
    let insertAt = toIndex;
    if (insertAt > fromIdx) insertAt -= 1;
    if (insertAt === fromIdx) return false;
    const nextIds = rowIds.filter((id) => id !== sid);
    nextIds.splice(insertAt, 0, sid);
    // 按新顺序就地回填 cache 中属于该组的条目，保持组内自定义排序在当前会话中生效
    const byId = new Map(cache.map((s) => [s.id, s]));
    const slotSet = new Set(rowIds);
    let cursor = 0;
    cache = cache.map((s) => (slotSet.has(s.id) ? byId.get(nextIds[cursor++]) : s));
    return true;
  }

  async function commitCrossProjectMove(sid, targetWorkspace, targetLabel, targetGkey) {
    if (!onMoveSession) return;
    const item = cache.find((s) => s.id === sid);
    if (!item) return;
    const prevWorkspace = item.workspace;
    // 乐观更新 + 展开目标项目文件夹
    item.workspace = targetWorkspace;
    if (collapsedGroups.has(targetGkey)) {
      collapsedGroups.delete(targetGkey);
      saveCollapsedGroups();
    }
    render();
    try {
      await onMoveSession(sid, targetWorkspace, targetLabel);
    } catch (err) {
      item.workspace = prevWorkspace;
      render();
      toast("移动失败：" + ((err && err.message) || "未知错误"), "error");
    }
  }

  function onPointerDragUp() {
    const d = pointerDrag;
    if (!d) return;
    const wasActive = d.active;
    const target = d.target;
    teardownPointerDrag();
    if (!wasActive) return;

    suppressClickUntil = Date.now() + 220;
    let needRender = false;
    if (d.kind === "group" && target && target.type === "group-index") {
      const keys = [...target.keys];
      const fromIdx = keys.indexOf(d.gkey);
      if (fromIdx >= 0) {
        let toIdx = target.index;
        if (toIdx > fromIdx) toIdx -= 1;
        if (toIdx !== fromIdx) {
          const [moved] = keys.splice(fromIdx, 1);
          keys.splice(toIdx, 0, moved);
          saveGroupOrder(keys);
          needRender = true;
        }
      }
    } else if (d.kind === "task" && target) {
      if (target.type === "task-index") {
        if (applyIntraGroupReorder(target.gkey, d.sid, target.rowIds, target.index)) {
          needRender = true;
        }
      } else if (target.type === "task-cross") {
        void commitCrossProjectMove(d.sid, target.targetWorkspace, target.targetLabel, target.targetGkey);
      }
    }

    const latest = pendingSessionList;
    pendingSessionList = null;
    if (latest) { cache = latest; needRender = true; }
    if (needRender) render();
  }

  function onPointerDragCancel() {
    cancelPointerDrag();
  }

  function cancelPointerDrag() {
    const wasActive = Boolean(pointerDrag && pointerDrag.active);
    teardownPointerDrag();
    if (wasActive) {
      suppressClickUntil = Date.now() + 180;
      const latest = pendingSessionList;
      pendingSessionList = null;
      if (latest) { cache = latest; render(); }
    }
  }

  function teardownPointerDrag() {
    pointerDrag = null;
    taskDragId = null;
    groupDragId = null;
    taskDragMoved = false;
    groupDragMoved = false;
    autoScrollStep = 0;
    cancelAnimationFrame(autoScrollFrame);
    autoScrollFrame = 0;
    window.removeEventListener("pointermove", onPointerDragMove);
    window.removeEventListener("pointerup", onPointerDragUp);
    window.removeEventListener("pointercancel", onPointerDragCancel);
    window.removeEventListener("keydown", onPointerDragKeyDown);
    document.body.classList.remove("sidebar-dragging");
    if (dragGhostEl) dragGhostEl.style.display = "none";
    clearPointerHints();
    const ul = $("task-list");
    if (ul) {
      for (const el of ul.querySelectorAll(".dragging")) el.classList.remove("dragging");
      for (const el of ul.querySelectorAll(".is-group-hidden")) el.classList.remove("is-group-hidden");
    }
  }

  function initDrag() {
    // Pointer Events 在行/组头渲染时按需绑定，这里保留入口兼容既有调用方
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
