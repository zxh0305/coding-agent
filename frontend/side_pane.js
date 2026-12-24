/* 右侧栏（Side Pane）：标签页 + 启动器，外加三个原生视图——文件 / 终端 / 审查。
 *
 * 设计参照 ZCode 的 Side Pane：想看什么就在侧栏开一个标签页，关掉即走，不打断对话。
 *   - 原生标签：files（浏览项目目录并预览文件）、terminal（常驻 shell，cd/变量保持）、
 *     review（未提交改动 + 单文件 diff）；
 *   - 启动器里的其余条目（文档 / 浏览器 / 数据库 / 记忆 / 附件 / 提交记录 / 任务清单 /
 *     实验）直接打开各自已有的界面，不重复造一份。
 * 约定：本脚本在 app.js 之后加载，复用其全局 api / esc / toast / Icons / currentSession。
 */
(() => {
  "use strict";
  const ico = (name, size) => (typeof Icons !== "undefined" && Icons.has(name) ? Icons.svg(name, size) : "");
  const el = id => document.getElementById(id);
  const STORE = "sidePane.v1";
  const HINT = () => {
    if (typeof currentWorkspaceHint === "function") return currentWorkspaceHint() || "";
    return "";
  };

  const LAUNCHERS = [
    { key: "files", native: true, title: "文件", icon: "folder-open", desc: "浏览项目目录，直接预览文件" },
    { key: "terminal", native: true, title: "终端", icon: "square-terminal", desc: "在项目目录里执行命令" },
    { key: "review", native: true, title: "审查", icon: "git-compare", desc: "查看尚未提交的改动" },
    { key: "docs", native: true, title: "文档", icon: "file-text", desc: "本任务生成的文档" },
    { key: "browser", native: true, title: "浏览器", icon: "globe", desc: "Agent 内置浏览器的画面" },
    { key: "database", title: "数据库", icon: "database", desc: "数据库工作台：表结构、数据、SQL", open: () => el("database-chip")?.click() },
    { key: "memory", title: "记忆", icon: "brain", desc: "个人 / 项目两层记忆", open: () => el("memory-chip")?.click() },
    { key: "attach", title: "附件", icon: "paperclip", desc: "本任务上传过的附件", open: () => el("attach-chip")?.click() },
    { key: "git", title: "提交记录", icon: "git-branch", desc: "项目的 Git 提交历史", open: () => el("git-chip")?.click() },
    { key: "todo", title: "任务清单", icon: "list-checks", desc: "本任务进行中的任务清单", open: () => el("todo-chip")?.click() },
    { key: "exp", title: "实验", icon: "flask-conical", desc: "实验与运行记录", open: () => el("exp-open")?.click() },
  ];
  const metaOf = key => key === "launcher" ? { title: "新标签页", icon: "layout-grid" }
    : (LAUNCHERS.find(x => x.key === key) || { title: key, icon: "file" });
  const FILE_ICON = name => /\.(png|jpe?g|gif|webp|svg|ico|bmp)$/i.test(name) ? "image"
    : /\.(py|js|mjs|ts|tsx|jsx|go|rs|java|c|cpp|h|sh|json|css|html|sql|yml|yaml|toml)$/i.test(name) ? "file-code"
    : /\.md|\.txt|\.log$/i.test(name) ? "file-text" : "file";

  const state = { tabs: [], active: null, recent: [], open: false };
  let pane, tabsEl, bodyEl;

  // ---------- 请求：工作区与会话工具同源（新任务态把预选/默认目录带给服务端） ----------
  async function get(path, extra) {
    const p = new URLSearchParams();
    if (typeof currentSession !== "undefined" && currentSession) p.set("session_id", currentSession);
    else if (HINT()) p.set("workspace", HINT());
    for (const [k, v] of Object.entries(extra || {})) if (v != null && v !== "") p.set(k, v);
    return api(`${path}?${p}`);
  }
  async function post(path, body) {
    const payload = { ...body };
    if (typeof currentSession !== "undefined" && currentSession) payload.session_id = currentSession;
    else if (HINT()) payload.workspace = HINT();
    return api(path, { method: "POST", body: JSON.stringify(payload) });
  }

  // ---------- 小部件 ----------
  function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function iconBtn(name, title, act) {
    const b = node("button", "spane-ibtn");
    b.type = "button"; b.title = title; b.setAttribute("aria-label", title);
    b.innerHTML = ico(name, 15); b.dataset.act = act;
    return b;
  }
  function when(ts) {
    if (!ts) return "";
    const d = new Date(ts * 1000), diff = Date.now() - d.getTime();
    if (diff < 60_000) return "刚刚";
    if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
    return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")}`;
  }
  const size = n => (typeof fmtBytes === "function" ? fmtBytes(n) : `${n} B`);
  function emptyState(iconName, title, hint) {
    const box = node("div", "spane-empty");
    const mark = node("div", "spane-empty-mark"); mark.innerHTML = ico(iconName, 22);
    box.append(mark, node("strong", "", title), node("p", "", hint || ""));
    return box;
  }
  function errorState(message) {
    const box = node("div", "spane-error");
    box.innerHTML = ico("triangle-alert", 15) + "<span></span>";
    box.querySelector("span").textContent = message || "加载失败";
    return box;
  }

  // =====================================================================
  // 视图：文件
  // =====================================================================
  function filesView(tab) {
    const root = node("div", "spane-view");
    root.innerHTML = `<div class="spane-toolbar"><button type="button" class="spane-ibtn" data-act="up" title="上一级">${ico("arrow-up", 15)}</button><nav class="spane-crumbs" aria-label="路径"></nav><button type="button" class="spane-ibtn" data-act="refresh" title="刷新">${ico("refresh-cw", 15)}</button></div><div class="spane-scroll"></div>`;
    const scroll = root.querySelector(".spane-scroll");
    const st = { path: "", workspace: "", parent: null, preview: null, loading: false };
    let request = 0;

    function crumbs() {
      const nav = root.querySelector(".spane-crumbs");
      nav.replaceChildren();
      const wsName = st.workspace.split("/").filter(Boolean).pop() || "项目";
      const home = node("button", "spane-crumb spane-crumb-home", wsName);
      home.type = "button"; home.title = st.workspace; home.dataset.path = st.workspace;
      nav.append(home);
      const rel = st.path.startsWith(st.workspace) ? st.path.slice(st.workspace.length) : "";
      let acc = st.workspace;
      for (const seg of rel.split("/").filter(Boolean)) {
        acc = `${acc}/${seg}`;
        const b = node("button", "spane-crumb", seg);
        b.type = "button"; b.dataset.path = acc;
        nav.append(node("span", "spane-crumb-sep", "/"), b);
      }
    }
    async function load(path) {
      const my = ++request;
      scroll.replaceChildren(node("div", "spane-loading", "读取中…"));
      try {
        const data = await get("/api/fs/list", { path: path || "" });
        if (my !== request) return;
        Object.assign(st, { path: data.path, workspace: data.workspace, parent: data.parent });
        st.preview = null;
        crumbs();
        renderList(data);
      } catch (e) {
        if (my !== request) return;
        scroll.replaceChildren(errorState(e.message));
      }
    }
    function renderList(data) {
      scroll.replaceChildren();
      if (!data.entries.length) { scroll.append(emptyState("folder-open", "空目录", "这里没有任何文件或子目录")); return; }
      if (data.truncated) scroll.append(node("div", "spane-note", `条目过多，仅显示前 ${data.entries.length} 项`));
      const list = node("div", "spane-list");
      for (const entry of data.entries) {
        const row = node("button", "spane-row");
        row.type = "button";
        row.innerHTML = `<span class="spane-row-ico">${ico(entry.dir ? "folder" : FILE_ICON(entry.name), 15)}</span>`;
        row.append(node("span", "spane-row-name" + (entry.symlink ? " is-link" : ""), entry.name),
          node("span", "spane-row-meta", entry.dir ? "" : size(entry.size)), node("span", "spane-row-meta", when(entry.mtime)));
        row.dataset.full = `${data.path}/${entry.name}`;
        row.dataset.dir = entry.dir ? "1" : "";
        list.append(row);
      }
      scroll.append(list);
    }
    async function preview(path) {
      const my = ++request;
      scroll.replaceChildren(node("div", "spane-loading", "读取中…"));
      try {
        const data = await get("/api/fs/read", { path });
        if (my !== request) return;
        st.preview = data;
        const bar = node("div", "spane-toolbar");
        const back = iconBtn("arrow-left", "返回列表", "back");
        const name = node("span", "spane-title", data.name);
        name.title = data.path;
        const copy = iconBtn("copy", "复制路径", "copy-path");
        bar.append(back, name, copy);
        const box = node("div", "spane-scroll");
        if (data.binary) box.append(emptyState("image", "二进制文件", "这个文件不是文本，无法在这里预览"));
        else {
          const pre = node("pre", "spane-preview");
          pre.textContent = data.content;
          box.append(pre);
          const lines = data.content.split("\n").length;
          const foot = node("div", "spane-note", `${lines.toLocaleString()} 行 · ${size(data.size)}${data.truncated ? " · 文件较大，仅显示开头部分" : ""}`);
          box.append(foot);
        }
        scroll.replaceChildren(bar, box);
      } catch (e) {
        if (my !== request) return;
        scroll.replaceChildren(errorState(e.message));
      }
    }
    root.addEventListener("click", async e => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "refresh") return void load(st.path);
      if (act === "up") { if (st.parent) return void load(st.parent); return; }
      if (act === "back") return void load(st.path);
      if (act === "copy-path") {
        if (st.preview && typeof copyText === "function") { if (await copyText(st.preview.path)) toast("已复制路径"); }
        else if (st.preview) toast("复制失败：浏览器拒绝了剪贴板访问", "error");
        return;
      }
      const crumb = e.target.closest(".spane-crumb");
      if (crumb) return void load(crumb.dataset.path);
      const row = e.target.closest(".spane-row");
      if (row) return void (row.dataset.dir ? load(row.dataset.full) : preview(row.dataset.full));
    });
    return { root, mount() { load(""); } };
  }

  // =====================================================================
  // 视图：终端（常驻 shell；一次一条，运行中禁止再发）
  // =====================================================================
  function terminalView(tab) {
    const root = node("div", "spane-view spane-view-term");
    root.innerHTML = `<div class="spane-toolbar"><span class="spane-term-cwd mono"></span><span class="spane-flex"></span><button type="button" class="spane-btn" data-act="clear">清屏</button><button type="button" class="spane-btn" data-act="kill" disabled>停止</button></div><div class="spane-term-log" aria-live="polite" aria-label="终端输出"></div><div class="spane-term-input"><span class="spane-term-ps" aria-hidden="true">$</span><input type="text" spellcheck="false" autocomplete="off" autocapitalize="off" placeholder="输入命令，Enter 执行（cd、变量会保留）" aria-label="终端命令"></div>`;
    const log = root.querySelector(".spane-term-log"), input = root.querySelector("input");
    const killBtn = root.querySelector('[data-act="kill"]'), cwdEl = root.querySelector(".spane-term-cwd");
    const history = []; let index = 0, running = false, request = 0;
    const scrollEnd = () => { log.scrollTop = log.scrollHeight; };
    function line(cls, text) {
      const pre = node("pre", "spane-term-line" + (cls ? " " + cls : ""), text);
      log.append(pre); scrollEnd();
      while (log.children.length > 800) log.firstChild.remove();
    }
    async function run(command) {
      if (running || !command.trim()) return;
      const my = ++request;
      running = true; killBtn.disabled = false;
      history.push(command); index = history.length;
      line("cmd", `$ ${command}`);
      input.value = "";
      try {
        const data = await post("/api/terminal", { command });
        if (my !== request) return;
        if (data.output) line("", data.output.replace(/\n$/, ""));
        if (data.killed) line("sys", "［命令已终止（超过 25 秒或被手动停止）；输出可能不完整］");
        else {
          if (data.exit_code) line("sys", `［退出码 ${data.exit_code}］`);
          if (data.cwd) { cwdEl.textContent = data.cwd; cwdEl.title = data.cwd; }
        }
      } catch (e) {
        if (my !== request) return;
        line("sys", `［${e.message}］`);
      } finally {
        if (my === request) { running = false; killBtn.disabled = true; }
      }
    }
    input.addEventListener("keydown", e => {
      if (e.key === "Enter") { e.preventDefault(); void run(input.value); }
      else if (e.key === "ArrowUp") { e.preventDefault(); if (index > 0) input.value = history[--index] || ""; }
      else if (e.key === "ArrowDown") { e.preventDefault(); input.value = history[++index] || ""; if (index > history.length) index = history.length; }
      else if ((e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C") && running) { e.preventDefault(); kill(); }
    });
    async function kill() {
      try { await post("/api/terminal", { action: "kill" }); } catch { /* 没有在跑的 shell 时服务端直接返回 ok */ }
    }
    root.addEventListener("click", e => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "clear") { log.replaceChildren(); }
      if (act === "kill") { void kill(); }
    });
    line("sys", "终端在当前项目目录里执行命令，一条跑完才能跑下一条。");
    tab.focus = () => input.focus();
    return { root, mount() { cwdEl.textContent = HINT() || "项目目录"; } };
  }

  // =====================================================================
  // 视图：审查（未提交改动 + 单文件 diff）
  // =====================================================================
  function reviewView(tab) {
    const root = node("div", "spane-view");
    root.innerHTML = `<div class="spane-toolbar"><span class="spane-title spane-review-branch"></span><span class="spane-flex"></span><button type="button" class="spane-ibtn" data-act="refresh" title="刷新">${ico("refresh-cw", 15)}</button></div><div class="spane-scroll"></div>`;
    const scroll = root.querySelector(".spane-scroll"), branchEl = root.querySelector(".spane-review-branch");
    const STATUS = { M: ["修改", "m"], A: ["新增", "a"], D: ["删除", "d"], R: ["重命名", "r"], "??": ["未跟踪", "n"] };
    let request = 0;
    async function load() {
      const my = ++request;
      scroll.replaceChildren(node("div", "spane-loading", "读取中…"));
      try {
        const data = await get("/api/git/working");
        if (my !== request) return;
        branchEl.textContent = data.ok ? data.branch : "";
        if (!data.ok) return void scroll.replaceChildren(emptyState("git-branch", "不是 Git 仓库", "当前项目目录没有初始化 Git"));
        if (!data.files.length) return void scroll.replaceChildren(emptyState("circle-check", "没有未提交的改动", "工作区是干净的"));
        const list = node("div", "spane-list");
        const adds = data.files.reduce((n, f) => n + f.added, 0), dels = data.files.reduce((n, f) => n + f.removed, 0);
        scroll.append(node("div", "spane-note", `${data.files.length} 个文件 · +${adds} −${dels}`));
        for (const f of data.files) {
          const row = node("button", "spane-row spane-row-file");
          row.type = "button"; row.dataset.path = f.path;
          const [label, tone] = STATUS[f.status] || ["修改", "m"];
          row.innerHTML = `<span class="spane-status spane-status-${tone}"></span>`;
          row.firstChild.textContent = label;
          row.append(node("span", "spane-row-name", f.path), node("span", "spane-diffstat"));
          const stat = row.querySelector(".spane-diffstat");
          if (f.added) stat.append(node("b", "add", `+${f.added}`));
          if (f.removed) stat.append(node("b", "del", `−${f.removed}`));
          list.append(row);
        }
        scroll.replaceChildren(list);
      } catch (e) {
        if (my !== request) return;
        scroll.replaceChildren(errorState(e.message));
      }
    }
    async function showDiff(path) {
      const my = ++request;
      scroll.replaceChildren(node("div", "spane-loading", "读取 diff…"));
      try {
        const data = await get("/api/git/file_diff", { path });
        if (my !== request) return;
        const bar = node("div", "spane-toolbar");
        const back = iconBtn("arrow-left", "返回改动列表", "back");
        const name = node("span", "spane-title", path); name.title = path;
        bar.append(back, name);
        const box = node("div", "spane-scroll");
        if (data.binary) box.append(emptyState("file", "二进制文件", "这个文件没有可展示的文本差异"));
        else {
          const pre = node("pre", "spane-diff");
          const frag = document.createDocumentFragment();
          for (const text of data.diff.split("\n")) {
            const ln = node("span", "spane-diff-line");
            if (text.startsWith("+++") || text.startsWith("---") || text.startsWith("diff --git") || text.startsWith("index ")) ln.className += " meta";
            else if (text.startsWith("@@")) ln.className += " hunk";
            else if (text.startsWith("+")) ln.className += " add";
            else if (text.startsWith("-")) ln.className += " del";
            ln.textContent = text || " ";
            frag.append(ln);
          }
          pre.append(frag); box.append(pre);
          if (data.truncated) box.append(node("div", "spane-note", "差异过大，仅显示开头部分"));
        }
        scroll.replaceChildren(bar, box);
      } catch (e) {
        if (my !== request) return;
        scroll.replaceChildren(errorState(e.message));
      }
    }
    root.addEventListener("click", e => {
      if (e.target.closest("[data-act]")?.dataset.act === "refresh") return void load();
      if (e.target.closest("[data-act]")?.dataset.act === "back") return void load();
      const row = e.target.closest(".spane-row-file");
      if (row) return void showDiff(row.dataset.path);
    });
    tab.refresh = () => load();
    return { root, mount() { load(); } };
  }

  // =====================================================================
  // 视图：启动器（新标签页）
  // =====================================================================
  function launcherView() {
    const root = node("div", "spane-view");
    const scroll = node("div", "spane-scroll spane-launcher");
    scroll.append(node("div", "spane-launch-kicker", "打开"));
    const grid = node("div", "spane-launch-grid");
    for (const item of LAUNCHERS) {
      const card = node("button", "spane-launch-card");
      card.type = "button"; card.dataset.key = item.key;
      card.innerHTML = `<span class="spane-launch-ico">${ico(item.icon, 18)}</span>`;
      card.append(node("span", "spane-launch-title", item.title), node("span", "spane-launch-desc", item.desc));
      grid.append(card);
    }
    scroll.append(grid);
    const recentKeys = state.recent.filter(k => k !== "launcher").slice(0, 5);
    if (recentKeys.length) {
      scroll.append(node("div", "spane-launch-kicker", "最近打开"));
      const chips = node("div", "spane-launch-recent");
      for (const key of recentKeys) {
        const m = metaOf(key);
        const chip = node("button", "spane-chip");
        chip.type = "button"; chip.dataset.key = key;
        chip.innerHTML = ico(m.icon, 14);
        chip.append(node("span", "", m.title));
        chips.append(chip);
      }
      scroll.append(chips);
    }
    scroll.append(node("p", "spane-launch-tip", "文件、终端、审查直接作用于当前项目目录；其余条目打开各自的界面。"));
    root.append(scroll);
    root.addEventListener("click", e => {
      const card = e.target.closest("[data-key]");
      if (!card) return;
      const item = metaOf(card.dataset.key);
      if (item.native) open(card.dataset.key);
      else { if (item.panel) close();   // 文档栏/浏览器栏与侧栏同占右侧
             item.open?.(); }
    });
    return { root, mount() {} };
  }

  // =====================================================================
  // 外壳：标签页 + 面板开合
  // =====================================================================
  // 收编标签：文档栏 / 浏览器栏的 DOM 原样搬进侧栏标签体。所有既有逻辑
  // （列表加载、截图轮询、resizer 绑定）都挂在元素 id 上，跟着元素走，零改动。
  const HOSTED = { docs: "docs-panel", browser: "browser-panel" };
  function hostView(tab) {
    const panel = el(HOSTED[tab.kind]);
    if (!tab.home) tab.home = panel?.parentElement || null;  // 关标签时送回这个位置
    return {
      root: panel, hosted: true,
      mount() { panel?.classList.add("hosted"); panel?.classList.remove("hidden"); },
    };
  }
  const FACTORY = { files: filesView, terminal: terminalView, review: reviewView, docs: hostView, browser: hostView };
  function persist() {
    try {
      localStorage.setItem(STORE, JSON.stringify({
        tabs: state.tabs.map(t => t.kind), active: state.active, open: state.open,
        recent: state.recent.slice(0, 8), w: state.w,
      }));
    } catch { /* 隐私模式写不进：仅本次生效 */ }
  }
  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) || "null");
      if (!saved || !Array.isArray(saved.tabs)) return;
      state.recent = Array.isArray(saved.recent) ? saved.recent : [];
      if (Number.isFinite(saved.w)) { state.w = saved.w; document.documentElement.style.setProperty("--pane-w", saved.w + "px"); }
      for (const kind of saved.tabs) if (FACTORY[kind] && !state.tabs.some(t => t.kind === kind)) addTab(kind, false);
      state.active = saved.active && state.tabs.some(t => t.id === saved.active) ? saved.active : state.tabs[0]?.id || null;
      if (saved.open && state.tabs.length) render(), show(true);
    } catch { /* 坏数据忽略 */ }
  }
  function addTab(kind, activate = true) {
    const tab = { id: `${kind}-${Date.now().toString(36)}`, kind, view: null, sid: undefined };
    state.tabs.push(tab);
    state.recent = [kind, ...state.recent.filter(k => k !== kind)];
    if (activate) state.active = tab.id;
    return tab;
  }
  function render() {
    tabsEl.replaceChildren();
    for (const tab of state.tabs) {
      const m = metaOf(tab.kind);
      const b = node("button", "spane-tab" + (tab.id === state.active ? " active" : ""));
      b.type = "button"; b.dataset.id = tab.id;
      b.innerHTML = `<span class="spane-tab-ico">${ico(m.icon, 14)}</span>`;
      b.append(node("span", "spane-tab-title", m.title), node("span", "spane-tab-x", ""));
      b.querySelector(".spane-tab-x").innerHTML = ico("x", 12);
      b.title = m.title;
      tabsEl.append(b);
    }
    const add = iconBtn("plus", "新标签页", "new");
    add.classList.add("spane-tab-add");
    const shut = iconBtn("panel-right-close", "收起侧栏", "close-pane");
    shut.classList.add("spane-tab-shut");
    tabsEl.append(add, node("span", "spane-tab-spacer"), shut);
  }
  function mount(tab) {
    if (tab.view) { tab.view.root.remove(); tab.view = null; }
    const view = tab.kind === "launcher" ? launcherView() : FACTORY[tab.kind](tab);
    tab.view = view;
    // 视图属于"这个任务 / 这个目录"：任一变化（切任务、新任务换了项目）就从头挂载
    tab.sid = typeof currentSession !== "undefined" ? currentSession : null;
    tab.wsKey = tab.sid || HINT();
    bodyEl.replaceChildren(view.root);
    view.mount();
  }
  function show(renderTabs = true) {
    const tab = state.tabs.find(t => t.id === state.active) || state.tabs[0];
    if (!tab) { openLauncher(); return; }
    state.active = tab.id;
    if (renderTabs) render();
    // 切了任务：目录跟着换，原生视图从头挂载（文件路径/终端/改动都属于旧工作区）
    const sid = typeof currentSession !== "undefined" ? currentSession : null;
    const wsKey = sid || HINT();
    if (!tab.view || (tab.wsKey !== wsKey && tab.kind !== "launcher")) mount(tab);
    else {
      if (tab.view.root.parentNode !== bodyEl) bodyEl.replaceChildren(tab.view.root);
      if (tab.refresh) void tab.refresh();   // 审查：切回来时看最新改动
    }
    pane.classList.remove("hidden");
    state.open = true;
    el("side-toggle")?.classList.add("active");
    persist();
  }
  function open(kind) {
    let tab = state.tabs.find(t => t.kind === kind);
    if (!tab) tab = addTab(kind);
    state.active = tab.id;
    if (!tab.view) mount(tab);   // 已开过的标签原样回来（终端历史、浏览位置都还在）
    show();
  }
  function openLauncher() {
    let tab = state.tabs.find(t => t.kind === "launcher");
    if (!tab) tab = addTab("launcher");
    state.active = tab.id;
    if (tab.view) tab.view = null;
    mount(tab);
    pane.classList.remove("hidden");
    state.open = true;
    el("side-toggle")?.classList.add("active");
    render(); persist();
  }
  function close() {
    pane.classList.add("hidden");
    state.open = false;
    el("side-toggle")?.classList.remove("active");
    persist();
  }
  function closeTab(id) {
    const i = state.tabs.findIndex(t => t.id === id);
    if (i < 0) return;
    const tab = state.tabs[i];
    const wasActive = tab.id === state.active;
    // 收编的面板（文档 / 浏览器）先送回主区右侧的旧位置，恢复成独立面板待命
    if (HOSTED[tab.kind] && tab.home) {
      const panel = el(HOSTED[tab.kind]);
      if (panel) { tab.home.appendChild(panel); panel.classList.remove("hosted"); panel.classList.add("hidden"); }
    }
    tab.view?.root.remove();
    state.tabs.splice(i, 1);
    if (wasActive) state.active = state.tabs[Math.min(i, state.tabs.length - 1)]?.id || null;
    if (!state.tabs.length) return openLauncher();
    show();
  }
  function ensureDom() {
    if (pane) return;
    pane = node("aside", "side-pane hidden");
    pane.id = "side-pane"; pane.setAttribute("aria-label", "侧栏");
    pane.innerHTML = `<div class="spane-resizer" title="拖动调整宽度"></div><div class="spane-tabs" role="tablist" aria-label="侧栏标签页"></div><div class="spane-body"></div>`;
    const anchor = document.querySelector(".docs-panel");   // 与文档栏同级：主区右侧的一列
    if (anchor) anchor.before(pane); else document.body.append(pane);
    // 左缘拖宽：320–760px 夹紧，写回 --pane-w 并持久化
    pane.querySelector(".spane-resizer").addEventListener("pointerdown", e => {
      e.preventDefault();
      const startX = e.clientX, startW = pane.getBoundingClientRect().width;
      document.body.classList.add("spane-resizing");
      const move = ev => {
        const w = Math.round(Math.min(760, Math.max(320, startW + (startX - ev.clientX))));
        document.documentElement.style.setProperty("--pane-w", w + "px");
        state.w = w;
      };
      const up = () => {
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", up);
        document.body.classList.remove("spane-resizing");
        persist();
      };
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", up);
    });
    tabsEl = pane.querySelector(".spane-tabs"); bodyEl = pane.querySelector(".spane-body");
    tabsEl.addEventListener("click", e => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "new") return openLauncher();
      if (act === "close-pane") return close();
      const b = e.target.closest(".spane-tab");
      if (!b) return;
      if (e.target.closest(".spane-tab-x")) return closeTab(b.dataset.id);
      state.active = b.dataset.id; show();
    });
  }

  window.SidePane = {
    toggle() { ensureDom(); if (state.open) close(); else state.tabs.length ? show() : openLauncher(); },
    open(kind) { ensureDom(); kind ? open(kind) : state.tabs.length ? show() : openLauncher(); },
    close() { if (state.open) close(); },
    isOpen: () => state.open,
    // 收编标签的开关/关闭（app.js 的文档栏 / 浏览器栏开关走这两个）。
    // 返回 true = SidePane 接管了；app.js 据此跳过旧的三栏直开逻辑。
    toggleHosted(kind) {
      ensureDom();
      const tab = state.tabs.find(t => t.kind === kind);
      if (tab && state.open && tab.id === state.active) { close(); return true; }
      open(kind); return true;
    },
    closeHosted(kind) {
      ensureDom();
      const tab = state.tabs.find(t => t.kind === kind);
      if (!tab) return false;
      closeTab(tab.id); return true;
    },
    hasTab: kind => state.tabs.some(t => t.kind === kind),
  };
  el("side-toggle")?.addEventListener("click", () => window.SidePane.toggle());
  ensureDom();
  restore();
})();
