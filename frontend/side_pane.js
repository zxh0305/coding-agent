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
    { key: "memory", native: true, title: "记忆", icon: "brain", desc: "个人 / 项目两层记忆" },
    { key: "attach", title: "附件", icon: "paperclip", desc: "本任务上传过的附件（浮窗）", open: () => { if (typeof toggleAttachPop === "function" && el("attach-pop")?.classList.contains("hidden")) toggleAttachPop(); } },
    { key: "git", title: "提交记录", icon: "git-branch", desc: "项目的 Git 提交历史（浮窗）", open: () => { if (typeof toggleGitPop === "function" && el("git-pop")?.classList.contains("hidden")) toggleGitPop(); } },
    // 任务清单已迁至输入框上方 ZCode 双胶囊停靠条（composer_dock.js），不再占用侧边栏标签
    { key: "exp", title: "实验", icon: "flask-conical", desc: "实验与运行记录", open: () => el("exp-open")?.click() },
  ];
  const metaOf = key => key === "launcher" ? { title: "新标签页", icon: "layout-grid" }
    : (LAUNCHERS.find(x => x.key === key) || { title: key, icon: "file" });
  const FILE_ICON = name => /\.(png|jpe?g|gif|webp|svg|ico|bmp)$/i.test(name) ? "image"
    : /\.(py|js|mjs|ts|tsx|jsx|go|rs|java|c|cpp|h|sh|json|css|html|sql|yml|yaml|toml)$/i.test(name) ? "file-code"
    : /\.md|\.txt|\.log$/i.test(name) ? "file-text" : "file";
  // 文件预览按扩展名映射到 highlight.js 语言；未知扩展名保持纯文本。
  const HL_LANG = {
    py: "python", pyw: "python", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
    ts: "typescript", tsx: "typescript", json: "json", jsonc: "json", css: "css", scss: "scss", less: "less",
    html: "xml", htm: "xml", xml: "xml", svg: "xml", vue: "xml", md: "markdown", markdown: "markdown",
    yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", cfg: "ini", conf: "ini", sh: "bash", bash: "bash",
    zsh: "bash", fish: "bash", sql: "sql", go: "go", rs: "rust", java: "java", kt: "kotlin",
    c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", cs: "csharp", rb: "ruby", php: "php",
    swift: "swift", lua: "lua", r: "r", diff: "diff", patch: "diff", dockerfile: "dockerfile", makefile: "makefile",
  };
  function highlightPreview(pre, name, content) {
    if (typeof window.hljs === "undefined" || content.length > 200_000) { pre.textContent = content; return; }
    const base = (name.split("/").pop() || name);
    const ext = (base.includes(".") ? base.split(".").pop() : base).toLowerCase();
    const lang = HL_LANG[ext] || (/^dockerfile$/i.test(base) ? "dockerfile" : /^makefile$/i.test(base) ? "makefile" : "");
    if (!lang || !window.hljs.getLanguage(lang)) { pre.textContent = content; return; }
    try {
      pre.innerHTML = window.hljs.highlight(content, { language: lang, ignoreIllegals: true }).value;
      pre.classList.add("hljs");
    } catch { pre.textContent = content; }
  }

  const state = { tabs: [], active: null, recent: [], open: false, fullscreen: false };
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
        b.type = "button"; b.dataset.path = acc; b.title = acc;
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
          if (/\.(md|markdown|txt|log)$/i.test(data.name)) pre.classList.add("spane-preview-wrap");
          highlightPreview(pre, data.name, data.content);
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
  // 视图：终端（常驻 shell；流式输出 + ANSI 颜色；一次一条，运行中禁止再发）
  // =====================================================================
  // ANSI SGR → 白名单 HTML：先转义所有文本，再只按解析出的颜色/字重拼 <span>，
  // 未知/危险序列直接丢弃，不把终端输出原样塞进 innerHTML（防 XSS）。
  const ANSI_FG = ["#3b4048", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#d7d9de"];
  const ANSI_BRIGHT = ["#5c6370", "#ff7b86", "#b5e890", "#ffd68a", "#7cc4ff", "#df9bf0", "#7fd6e2", "#ffffff"];
  function ansi256(n) {
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    if (n < 8) return ANSI_FG[n];
    if (n < 16) return ANSI_BRIGHT[n - 8];
    if (n < 232) {
      const v = n - 16, r = Math.floor(v / 36), g = Math.floor((v % 36) / 6), b = v % 6;
      const step = c => (c ? 55 + c * 40 : 0);
      return `rgb(${step(r)},${step(g)},${step(b)})`;
    }
    const g = 8 + (n - 232) * 10;
    return `rgb(${g},${g},${g})`;
  }
  function ansiToHtml(text) {
    const st = { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false };
    const style = () => [
      st.fg && `color:${st.fg}`, st.bg && `background:${st.bg}`,
      st.bold && "font-weight:600", st.dim && "opacity:.65",
      st.italic && "font-style:italic", st.underline && "text-decoration:underline",
    ].filter(Boolean).join(";");
    const esc = t => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const emit = t => {
      if (!t) return "";
      const css = style();
      return css ? `<span style="${css}">${esc(t)}</span>` : esc(t);
    };
    let out = "", last = 0, m;
    const re = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g;
    while ((m = re.exec(text))) {
      out += emit(text.slice(last, m.index));
      last = re.lastIndex;
      if (m[1] == null) continue;   // 非 SGR（光标移动 / 清行等）：直接剥掉
      const codes = m[1] === "" ? [0] : m[1].split(";").map(Number);
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        if (c === 0) Object.assign(st, { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false });
        else if (c === 1) st.bold = true;
        else if (c === 2) st.dim = true;
        else if (c === 3) st.italic = true;
        else if (c === 4) st.underline = true;
        else if (c === 22) { st.bold = false; st.dim = false; }
        else if (c === 23) st.italic = false;
        else if (c === 24) st.underline = false;
        else if (c >= 30 && c <= 37) st.fg = ANSI_FG[c - 30];
        else if (c === 39) st.fg = "";
        else if (c >= 40 && c <= 47) st.bg = ANSI_FG[c - 40];
        else if (c === 49) st.bg = "";
        else if (c >= 90 && c <= 97) st.fg = ANSI_BRIGHT[c - 90];
        else if (c >= 100 && c <= 107) st.bg = ANSI_BRIGHT[c - 100];
        else if (c === 38 || c === 48) {
          const target = c === 38 ? "fg" : "bg";
          if (codes[i + 1] === 5 && Number.isInteger(codes[i + 2])) {
            const col = ansi256(codes[i + 2]);
            if (col) st[target] = col;
            i += 2;
          } else if (codes[i + 1] === 2 && [codes[i + 2], codes[i + 3], codes[i + 4]].every(x => Number.isInteger(x) && x >= 0 && x <= 255)) {
            st[target] = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
            i += 4;
          } else break;
        }
      }
    }
    out += emit(text.slice(last));
    return out;
  }
  // 真 POSIX PTY 终端（@xterm/xterm + WebSocket /ws/terminal）：
  // 独立顶栏工具条不遮挡首行输出，原生支持 Ctrl+C (SIGINT)、Tab 补全、ANSI 色彩与 Light/Dark 自适应。
  function ptyTerminalView(tab) {
    const root = node("div", "spane-view spane-view-pty");
    root.innerHTML =
      `<div class="spane-pty-bar">` +
        `<div class="spane-pty-status"><span class="spane-pty-dot"></span><span class="spane-pty-txt">正在连接真 PTY…</span></div>` +
        `<div class="spane-pty-acts">` +
          `<button type="button" class="spane-pty-btn" data-act="clear" title="清屏">清屏</button>` +
          `<button type="button" class="spane-pty-btn" data-act="reconnect" title="重新连接">重连</button>` +
        `</div>` +
      `</div>` +
      `<div class="spane-pty-host"></div>`;

    const dotEl = root.querySelector(".spane-pty-dot");
    const txtEl = root.querySelector(".spane-pty-txt");
    const hostEl = root.querySelector(".spane-pty-host");
    const LIGHT_PALETTE = {
      background: "#ffffff", foreground: "#18181b", cursor: "#18181b",
      selectionBackground: "rgba(37, 99, 235, 0.2)",
      black: "#18181b", red: "#dc2626", green: "#16a34a", yellow: "#ca8a04",
      blue: "#2563eb", magenta: "#9333ea", cyan: "#0891b2", white: "#e4e4e7",
    };
    const DARK_PALETTE = {
      background: "#141518", foreground: "#ececec", cursor: "#ececec",
      selectionBackground: "rgba(96, 165, 250, 0.28)",
      black: "#18181b", red: "#f87171", green: "#4ade80", yellow: "#facc15",
      blue: "#60a5fa", magenta: "#c084fc", cyan: "#22d3ee", white: "#f4f4f5",
    };
    const curPalette = () => (document.documentElement.getAttribute("data-theme") === "dark" ? DARK_PALETTE : LIGHT_PALETTE);

    const term = new window.Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.35,
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace',
      theme: curPalette(),
      scrollback: 5000,
    });
    const FitCtor = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon;
    const fit = typeof FitCtor === "function" ? new FitCtor() : null;
    if (fit) term.loadAddon(fit);
    term.open(hostEl);
    hostEl.style.background = curPalette().background;

    let ws = null;
    let alive = true;

    function syncSize() {
      try {
        if (fit) fit.fit();
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "resize", rows: term.rows, cols: term.cols }));
        }
      } catch { /* 卸载瞬间忽略 */ }
    }

    function connect() {
      if (ws) { try { ws.close(); } catch {} ws = null; }
      dotEl.className = "spane-pty-dot";
      txtEl.textContent = "正在连接真 PTY…";
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const wsDir = HINT() || "";
      const qs = wsDir ? `?workspace=${encodeURIComponent(wsDir)}` : "";
      ws = new WebSocket(`${proto}//${location.host}/ws/terminal${qs}`);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        if (!alive) return;
        dotEl.className = "spane-pty-dot ok";
        const shortDir = wsDir ? (wsDir.replace(/\\/g, "/").split("/").filter(Boolean).pop() || wsDir) : "默认目录";
        txtEl.textContent = `PTY 已连接 · ${shortDir}（支持 Ctrl+C / Tab）`;
        syncSize();
        term.focus();
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data === "string") term.write(ev.data);
        else if (ev.data instanceof ArrayBuffer) term.write(new Uint8Array(ev.data));
      };
      ws.onclose = () => {
        if (!alive) return;
        dotEl.className = "spane-pty-dot err";
        txtEl.textContent = "PTY 已断开，点击重连恢复";
        term.writeln("\r\n\x1b[90m[终端连接已关闭]\x1b[0m");
      };
      ws.onerror = () => {
        if (!alive) return;
        dotEl.className = "spane-pty-dot err";
      };
    }

    const dataDisp = term.onData((data) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => syncSize()) : null;
    if (ro) ro.observe(hostEl);
    const themeObs = new MutationObserver(() => {
      const p = curPalette();
      term.options.theme = p;
      hostEl.style.background = p.background;
    });
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    root.querySelector('[data-act="clear"]').addEventListener("click", () => { term.clear(); term.focus(); });
    root.querySelector('[data-act="reconnect"]').addEventListener("click", () => connect());
    connect();

    return {
      root,
      mount: () => { setTimeout(() => { syncSize(); term.focus(); }, 30); },
      onShow: () => { setTimeout(() => { syncSize(); term.focus(); }, 30); },
      refresh: () => { syncSize(); },
      destroy: () => {
        alive = false;
        themeObs.disconnect();
        if (ro) ro.disconnect();
        dataDisp.dispose();
        try { if (ws) ws.close(); } catch {}
        term.dispose();
      },
    };
  }

  // 终端：优先使用 xterm.js + WebSocket 真 PTY；若 xterm 未加载则自动回退到内置行式终端。
  function terminalView(tab) {
    if (typeof window.Terminal === "function" && typeof WebSocket === "function") {
      return ptyTerminalView(tab);
    }
    const root = node("div", "spane-view spane-view-term");
    root.innerHTML = `<div class="spane-term-log" tabindex="0" aria-label="终端输出"></div>
      <div class="spane-term-float"><button type="button" class="spane-term-tool" data-act="clear" title="清屏（Ctrl+L）">${ico("eraser", 14)}</button><button type="button" class="spane-term-tool danger" data-act="kill" title="停止当前命令（Ctrl+C）" disabled>${ico("circle-stop", 14)}</button></div>`;
    const log = root.querySelector(".spane-term-log");
    const killBtn = root.querySelector('[data-act="kill"]');
    const history = []; let index = 0, running = false, request = 0;
    let cwd = HINT() || "", user = (typeof authUsername === "string" && authUsername) || localStorage.getItem("auth_username") || "user", host = "localhost";
    const baseName = () => { const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean); return parts.length ? parts[parts.length - 1] : "/"; };
    const promptText = () => `${user}@${host} ${baseName()} %`;

    // 提示符行：真实 input 负责输入（文字透明、光标透明），旁边的镜像负责显示文字和随光标移动的块状光标
    const promptRow = node("div", "spane-term-prompt");
    promptRow.innerHTML = `<span class="spane-term-ps" aria-hidden="true"></span><span class="spane-term-edit"><span class="spane-term-before"></span><span class="spane-term-caret" aria-hidden="true"></span><span class="spane-term-after"></span><input type="text" spellcheck="false" autocomplete="off" autocapitalize="off" autocorrect="off" aria-label="终端命令"></span>`;
    const psEl = promptRow.querySelector(".spane-term-ps");
    const beforeEl = promptRow.querySelector(".spane-term-before"), afterEl = promptRow.querySelector(".spane-term-after");
    const input = promptRow.querySelector("input");
    function renderPrompt() { psEl.textContent = promptText(); }
    function renderMirror() {
      const val = input.value;
      const pos = typeof input.selectionStart === "number" ? input.selectionStart : val.length;
      beforeEl.textContent = val.slice(0, pos);
      afterEl.textContent = val.slice(pos);
    }
    for (const ev of ["input", "keyup", "click", "select"]) input.addEventListener(ev, renderMirror);
    input.addEventListener("focus", () => { root.classList.add("spane-term-focused"); renderMirror(); });
    input.addEventListener("blur", () => root.classList.remove("spane-term-focused"));
    const scrollEnd = () => { log.scrollTop = log.scrollHeight; };
    // 所有输出都插在提示符行前面：提示符永远是最末一行
    function line(cls, text) {
      const pre = node("pre", "spane-term-line" + (cls ? " " + cls : ""), text);
      log.insertBefore(pre, promptRow); scrollEnd();
      while (log.children.length > 800) log.firstChild.remove();
      return pre;
    }
    async function runStream(command, outEl) {
      const payload = { command, stream: true };
      if (typeof currentSession !== "undefined" && currentSession) payload.session_id = currentSession;
      else if (HINT()) payload.workspace = HINT();
      const headers = typeof authHeaders === "function" ? authHeaders()
        : (() => { const t = localStorage.getItem("auth_token"); return t ? { Authorization: `Bearer ${t}` } : {}; })();
      let resp;
      try {
        resp = await fetch("/api/terminal", {
          method: "POST", headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(payload),
        });
      } catch { throw new Error("无法连接后端服务，请先运行 python3 backend/app.py 再刷新页面"); }
      if (resp.status === 401) {
        if (typeof showLogin === "function") showLogin();
        throw new Error("未登录或登录已失效");
      }
      if (!resp.ok) {
        const data = await resp.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${resp.status}`);
      }
      let raw = "", pending = "", doneEvt = null, errMsg = "", scheduled = false;
      const paint = () => {
        scheduled = false;
        const text = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
        outEl.innerHTML = ansiToHtml(text);
        scrollEnd();
      };
      const schedulePaint = () => { if (!scheduled) { scheduled = true; requestAnimationFrame(paint); } };
      const handleFrame = frame => {
        let data = "";
        for (const ln of frame.split("\n")) {
          if (ln.startsWith("data:")) data += ln.slice(5).replace(/^ /, "");
        }
        if (!data) return;
        let ev; try { ev = JSON.parse(data); } catch { return; }
        if (ev.type === "chunk") { raw += ev.data || ""; schedulePaint(); }
        else if (ev.type === "done") doneEvt = ev;
        else if (ev.type === "error") errMsg = ev.error || "终端执行失败";
      };
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += dec.decode(value, { stream: true });
        let i;
        while ((i = pending.indexOf("\n\n")) >= 0) {
          handleFrame(pending.slice(0, i));
          pending = pending.slice(i + 2);
        }
      }
      pending += dec.decode();
      if (pending.trim()) handleFrame(pending);
      paint();
      if (errMsg) throw new Error(errMsg);
      return doneEvt || {};
    }
    async function run(command) {
      if (running || !command.trim()) return;
      const my = ++request;
      running = true; killBtn.disabled = false; input.disabled = true; root.classList.add("spane-term-running");
      log.focus();   // input 禁用后会失焦，把焦点接到输出容器上，Ctrl+C 才能命中终端
      history.push(command); index = history.length;
      // 回显行：提示符前缀弱化，命令文字与待输入一致（同色同字重，不加粗），长命令换行
      const echoEl = node("pre", "spane-term-line cmd");
      echoEl.append(node("span", "spane-term-ps", promptText()), node("span", "spane-term-cmd-text", " " + command));
      log.insertBefore(echoEl, promptRow); scrollEnd();
      input.value = ""; renderMirror();
      const outEl = node("pre", "spane-term-line out");
      log.insertBefore(outEl, promptRow);
      try {
        const data = await runStream(command, outEl);
        if (my !== request) return;
        if (data.killed) line("sys", "［命令已终止（超过 25 秒或被手动停止）；输出可能不完整］");
        if (data.cwd) cwd = data.cwd;
      } catch (e) {
        if (my !== request) return;
        if (!outEl.textContent) outEl.remove();
        line("sys", `［${e.message}］`);
      } finally {
        if (my === request) { running = false; killBtn.disabled = true; input.disabled = false; root.classList.remove("spane-term-running"); renderPrompt(); scrollEnd(); input.focus(); }
      }
    }
    // Tab 补全：单匹配直接补全，多匹配补公共前缀并把候选列到输出区
    async function complete() {
      if (running) return;
      const text = input.value;
      if (!text) return;
      const sp = text.lastIndexOf(" ");
      const head = sp >= 0 ? text.slice(0, sp + 1) : "";
      try {
        const info = await post("/api/terminal", { action: "complete", command: text });
        const cand = Array.isArray(info && info.candidates) ? info.candidates : [];
        if (!cand.length) return;
        if (cand.length === 1) {
          let c = cand[0];
          if (!c.endsWith("/")) c += " ";
          input.value = head + c;
        } else {
          let p = cand[0];
          for (const s of cand.slice(1)) { while (p && !s.startsWith(p)) p = p.slice(0, -1); if (!p) break; }
          if (p.length > text.slice(head.length).length) input.value = head + p;
          line("completion", cand.join("   "));
        }
        renderMirror();
        input.setSelectionRange(input.value.length, input.value.length);
      } catch { /* 补全失败不打断输入 */ }
    }
    // Ctrl+C / Ctrl+L 挂在 root 上：命令运行期间 input 被禁用（无法聚焦也不派发 keydown），
    // 只有挂在容器上才能在命令输出期间捕获 Ctrl+C 终止进程。
    root.addEventListener("keydown", e => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "l" || e.key === "L")) { e.preventDefault(); clear(); return; }
      if (!running) return;
      const isCtrlC = e.ctrlKey && !e.metaKey && (e.key === "c" || e.key === "C");
      const isPlainCmdC = e.metaKey && (e.key === "c" || e.key === "C") && !String(window.getSelection?.() || "");
      if (isCtrlC || isPlainCmdC) {
        e.preventDefault();
        line("sys", "^C");
        void kill();
      }
    });
    input.addEventListener("keydown", e => {
      if (e.key === "Enter") { e.preventDefault(); void run(input.value); }
      else if (e.key === "Tab") { e.preventDefault(); void complete(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); if (index > 0) { input.value = history[--index] || ""; renderMirror(); } }
      else if (e.key === "ArrowDown") { e.preventDefault(); if (index < history.length) { input.value = history[++index] || ""; renderMirror(); } }
    });
    async function kill() {
      try { await post("/api/terminal", { action: "kill" }); } catch { /* 没有在跑的 shell 时服务端直接返回 ok */ }
    }
    function clear() { for (const el of [...log.children]) if (el !== promptRow) el.remove(); }
    root.addEventListener("click", e => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "clear") { clear(); input.focus(); }
      if (act === "kill") { void kill(); }
    });
    // 点输出区空白处 = 把焦点交给输入框（和真终端一样，随时能打字）；
    // 但拖动选中文字时不抢焦点——否则输出里的内容没法复制。
    log.addEventListener("mouseup", () => { if (!String(window.getSelection?.() || "")) input.focus(); });
    log.append(promptRow);
    renderPrompt();
    tab.focus = () => input.focus();
    return {
      root,
      focus: () => input.focus(),
      mount() {
        cwd = HINT() || cwd; renderPrompt();
        // 用户名 / 主机名 / 真实目录来自后端：提示符和系统终端保持一致
        const payload = typeof currentSession !== "undefined" && currentSession ? { session_id: currentSession, action: "info" } : { action: "info", ...(HINT() ? { workspace: HINT() } : {}) };
        post("/api/terminal", payload).then(info => { if (info && info.ok) { if (info.user) user = info.user; if (info.host) host = info.host; if (info.cwd) cwd = info.cwd; renderPrompt(); } }).catch(() => {});
        requestAnimationFrame(() => { renderMirror(); input.focus(); });
      },
    };
  }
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
    scroll.append(node("p", "spane-launch-tip", "文件、终端、审查、文档、浏览器等在侧栏标签中打开；提交记录与附件沿用顶栏浮窗。"));
    root.append(scroll);
    root.addEventListener("click", e => {
      const card = e.target.closest("[data-key]");
      if (!card) return;
      // 阻止冒泡到全局「点浮窗外关闭」监听：否则刚打开的提交记录/附件浮窗会被同一次点击立刻关掉
      e.stopPropagation();
      const item = metaOf(card.dataset.key);
      // 最近打开：原生与非原生入口都记（数据库/记忆等下次一眼能找回）
      state.recent = [card.dataset.key, ...state.recent.filter(k => k !== card.dataset.key)];
      persist();
      if (item.native) {
        const cur = state.tabs.find(t => t.id === state.active);
        const reuseLauncher = cur && cur.kind === "launcher" ? cur.id : null;
        open(card.dataset.key);
        if (reuseLauncher && state.tabs.length > 1) closeTab(reuseLauncher);
      }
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
  const HOSTED = {
    docs: "docs-panel", browser: "browser-panel",
    memory: "memory-pop", todo: "todo-pop",
  };
  const HOST_KIND = Object.fromEntries(Object.entries(HOSTED).map(([k, id]) => [id, k]));
  const HOST_IDS = Object.values(HOSTED);
  // 收编面板挂载到侧栏后，按各自既有逻辑刷新数据（函数声明在 app.js 顶层，全局可调）。
  const HOSTED_REFRESH = {
    browser: () => { window.BrowserView?.onOpen?.(); },
    memory: () => { if (typeof loadMemory === "function") loadMemory("personal"); },
    todo: () => { if (typeof renderTodoPop === "function") renderTodoPop(); },
  };
  // 各收编面板头部的 ✕：在侧栏内时直接关标签，行为与文档/浏览器标签一致
  const HOST_CLOSE_BTN = { memory: "memory-close", todo: "todo-close" };
  const PANELS = {};   // 收编面板 DOM 引用：切到别的标签时也留在侧栏体里（hidden），app.js 的 $("docs-…") / $("browser-…") 才拿得到
  const HOME = {};
  function hostView(tab) {
    const panel = PANELS[tab.kind] || el(HOSTED[tab.kind]);
    if (!tab.home) tab.home = HOME[tab.kind] || panel?.parentElement || null;  // 兼容保留；托管面板常驻 .spane-body
    return {
      root: panel, hosted: true, kind: tab.kind,
      mount() {
        if (!panel) return;
        panel.dataset.hostedMounted = "1";
        panel.classList.add("hosted");
        panel.classList.remove("hidden");
        if (bodyEl && panel.parentNode !== bodyEl) bodyEl.appendChild(panel);   // 兜底：必须先回 .spane-body，绝不能留在 #layout 当独立列
        // 清掉旧 fixed 定位留下的内联坐标，避免在侧栏内被旧宽高/坐标压住
        for (const k of ["left", "top", "right", "bottom", "width", "height"]) panel.style.removeProperty(k);
        const refresh = HOSTED_REFRESH[tab.kind];
        if (refresh) { try { refresh(); } catch { /* 数据刷新失败不影响面板显示 */ } }
      },
    };
  }
  // 把当前视图摆进侧栏体：所有托管面板常驻 .spane-body（非激活的加 hidden），
  // 绝不留在 #layout 里充当第三列挤压主区；非托管视图独占可见区。
  function place(view) {
    if (!bodyEl) return;
    for (const kind of Object.keys(HOSTED)) {
      const p = PANELS[kind];
      if (!p) continue;
      if (p.parentNode !== bodyEl) bodyEl.appendChild(p);
      p.dataset.hostedMounted = "1";
      p.classList.toggle("hidden", !(view.hosted && view.kind === kind));
    }
    if (view.hosted) {
      for (const c of Array.from(bodyEl.children)) if (!HOST_IDS.includes(c.id)) c.remove();
    } else {
      if (view.root.parentNode !== bodyEl) bodyEl.appendChild(view.root);
      for (const c of Array.from(bodyEl.children)) if (!HOST_IDS.includes(c.id) && c !== view.root) c.remove();
    }
  }
  const FACTORY = { files: filesView, terminal: terminalView, review: reviewView, docs: hostView, browser: hostView, memory: hostView, todo: hostView };
  function persist() {
    try {
      localStorage.setItem(STORE, JSON.stringify({
        tabs: state.tabs.map(t => t.kind), active: state.active, open: state.open,
        recent: state.recent.slice(0, 8), w: state.w,
      }));
    } catch { /* 隐私模式写不进：仅本次生效 */ }
  }
  // 侧栏宽度夹紧：下限 260px；上限按视口减去左侧任务栏和主对话区最小宽（220px）动态算，
  // 不写死 760px，允许拖到接近满宽。恢复持久化宽度和拖拽共用同一套口径。
  const PANE_MIN = 260, MAIN_MIN = 220;
  const sidebarW = () => document.querySelector(".sidebar")?.getBoundingClientRect().width || 0;
  const clampPaneW = raw => {
    const max = Math.max(PANE_MIN, window.innerWidth - sidebarW() - MAIN_MIN);
    return Math.max(PANE_MIN, Math.min(max, Math.round(raw)));
  };
  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) || "null");
      if (!saved || !Array.isArray(saved.tabs)) return;
      state.recent = Array.isArray(saved.recent) ? saved.recent : [];
      if (Number.isFinite(saved.w)) {
        const w = clampPaneW(saved.w);
        state.w = w; document.documentElement.style.setProperty("--pane-w", w + "px");
      }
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
    // 标签条单独横向滚动：标签再多也不把「新标签页 / 收起侧栏」挤出视野
    const strip = node("div", "spane-tab-strip");
    strip.setAttribute("role", "presentation");
    for (const tab of state.tabs) {
      const m = metaOf(tab.kind);
      const b = node("button", "spane-tab" + (tab.id === state.active ? " active" : ""));
      b.type = "button"; b.dataset.id = tab.id;
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", tab.id === state.active ? "true" : "false");
      b.innerHTML = `<span class="spane-tab-ico">${ico(m.icon, 14)}</span>`;
      b.append(node("span", "spane-tab-title", m.title), node("span", "spane-tab-x", ""));
      b.querySelector(".spane-tab-x").innerHTML = ico("x", 12);
      b.title = m.title + "（右键更多，中键关闭）";
      strip.append(b);
    }
    const add = iconBtn("plus", "新标签页", "new");
    add.classList.add("spane-tab-add");
    const back = node("button", "spane-back-btn" + (state.fullscreen ? "" : " hidden"), "返回对话");
    back.type = "button"; back.dataset.act = "exit-fs"; back.title = "返回分屏对话（Esc）";
    const fs = node("button", "spane-ibtn spane-tab-fs" + (state.fullscreen ? " active" : ""));
    fs.type = "button"; fs.dataset.act = "toggle-fs";
    fs.title = state.fullscreen ? "还原分屏（Esc）" : "全屏展开";
    fs.setAttribute("aria-label", fs.title);
    fs.innerHTML = state.fullscreen
      ? '<svg class="ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>'
      : '<svg class="ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
    const shut = iconBtn("panel-right-close", "收起侧栏", "close-pane");
    shut.classList.add("spane-tab-shut");
    tabsEl.append(strip, add, back, fs, shut);
    const activeBtn = strip.querySelector(".spane-tab.active");
    if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
      activeBtn.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
  // 标签右键菜单：关闭 / 关闭其他 / 全部关闭（点空白、Esc、滚动或失焦即收起）
  let tabMenu = null;
  function hideTabMenu() {
    if (!tabMenu) return;
    tabMenu.remove(); tabMenu = null;
  }
  function showTabMenu(x, y, id) {
    hideTabMenu();
    const menu = node("div", "spane-menu");
    menu.setAttribute("role", "menu");
    const item = (label, fn) => {
      const b = node("button", "spane-menu-item", label);
      b.type = "button"; b.setAttribute("role", "menuitem");
      b.addEventListener("click", () => { hideTabMenu(); fn(); });
      return b;
    };
    menu.append(
      item("关闭", () => closeTab(id)),
      item("关闭其他", () => {
        for (const t of [...state.tabs]) if (t.id !== id) closeTab(t.id);
        if (state.tabs.some(t => t.id === id)) { state.active = id; show(); }
      }),
      item("全部关闭", () => { for (const t of [...state.tabs]) closeTab(t.id); }),
    );
    document.body.append(menu);
    const rect = menu.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    menu.style.left = Math.max(6, Math.min(x, vw - rect.width - 6)) + "px";
    menu.style.top = Math.max(6, Math.min(y, vh - rect.height - 6)) + "px";
    tabMenu = menu;
    const dismiss = ev => {
      if (ev.type === "pointerdown" && menu.contains(ev.target)) return;
      hideTabMenu();
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
    };
    const onKey = ev => { if (ev.key === "Escape") { hideTabMenu(); window.removeEventListener("pointerdown", dismiss, true); } };
    setTimeout(() => {
      if (!tabMenu) return;
      window.addEventListener("pointerdown", dismiss, true);
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("blur", dismiss);
      window.addEventListener("resize", dismiss);
    }, 0);
  }
  function mount(tab) {
    if (tab.view) { if (!tab.view.hosted) tab.view.root.remove(); tab.view = null; }
    const view = tab.kind === "launcher" ? launcherView() : FACTORY[tab.kind](tab);
    tab.view = view;
    // 视图属于"这个任务 / 这个目录"：任一变化（切任务、新任务换了项目）就从头挂载
    tab.sid = typeof currentSession !== "undefined" ? currentSession : null;
    tab.wsKey = tab.sid || HINT();
    place(view);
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
      place(tab.view);
      if (tab.refresh) void tab.refresh();   // 审查：切回来时看最新改动
    }
    tab.view?.focus?.();
    pane.classList.remove("hidden");
    state.open = true;
    syncSideToggle(true);
    persist();
  }
  function syncSideToggle(openState) {
    const b = el("side-toggle");
    if (!b) return;
    b.classList.toggle("active", openState);
    b.hidden = !!openState;   // 侧栏打开时只显示侧栏标签栏右上角的收起按钮，避免两处开关并存
    b.setAttribute("aria-expanded", String(!!openState));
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
    syncSideToggle(true);
    render(); persist();
  }
  function applyFullscreenDom() {
    const on = !!(state.open && state.fullscreen);
    const layout = el("layout");
    if (layout) layout.classList.toggle("spane-fullscreen", on);
    if (pane) pane.classList.toggle("is-fullscreen", on);
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
  function setFullscreen(on) {
    if (!state.open && on) return;
    const next = !!on;
    if (state.fullscreen === next) return;
    state.fullscreen = next;
    applyFullscreenDom();
    render();
  }
  function close() {
    state.fullscreen = false;
    applyFullscreenDom();
    pane.classList.add("hidden");
    state.open = false;
    syncSideToggle(false);
    persist();
  }
  function closeTab(id) {
    const i = state.tabs.findIndex(t => t.id === id);
    if (i < 0) return;
    const tab = state.tabs[i];
    const wasActive = tab.id === state.active;
    // 收编面板常驻 .spane-body：关标签只隐藏并解绑当前 tab 引用，不搬回 #layout 充当并列栏
    if (HOSTED[tab.kind]) {
      const panel = PANELS[tab.kind] || el(HOSTED[tab.kind]);
      if (panel) {
        if (bodyEl && panel.parentNode !== bodyEl) bodyEl.appendChild(panel);
        panel.classList.add("hosted", "hidden");
      }
    } else {
      tab.view?.root.remove();
    }
    state.tabs.splice(i, 1);
    if (wasActive) state.active = state.tabs[Math.min(i, state.tabs.length - 1)]?.id || null;
    if (!state.tabs.length) return openLauncher();
    show();
  }
  function closeHosted(kind) {
    const tab = state.tabs.find(t => t.kind === kind);
    if (!tab) return false;
    closeTab(tab.id); return true;
  }
  function ensureDom() {
    if (pane) return;
    pane = node("aside", "side-pane hidden");
    pane.id = "side-pane"; pane.setAttribute("aria-label", "侧栏");
    pane.innerHTML = `<div class="spane-resizer" title="拖动调整宽度"></div><div class="spane-tabs" role="tablist" aria-label="侧栏标签页"></div><div class="spane-body"></div>`;
    tabsEl = pane.querySelector(".spane-tabs"); bodyEl = pane.querySelector(".spane-body");
    const anchor = document.querySelector(".docs-panel");   // 与文档栏同级：主区右侧的一列
    for (const [kind, id] of Object.entries(HOSTED)) { PANELS[kind] = el(id); HOME[kind] = PANELS[kind]?.parentElement || null; }
    for (const [kind, btnId] of Object.entries(HOST_CLOSE_BTN)) {
      el(btnId)?.addEventListener("click", () => {
        if (PANELS[kind]?.classList.contains("hosted")) closeHosted(kind);
      });
    }
    if (anchor) anchor.before(pane); else document.body.append(pane);
    // 托管面板初始化即收进 .spane-body 常驻，#layout 里只保留主区与侧栏两列
    for (const kind of Object.keys(HOSTED)) {
      const p = PANELS[kind];
      if (!p) continue;
      p.classList.add("hosted", "hidden");
      p.dataset.hostedMounted = "1";
      bodyEl.appendChild(p);
    }
    // 左缘拖宽：复用上面的 clampPaneW，允许拖到接近满宽；写回 --pane-w 并持久化。
    pane.querySelector(".spane-resizer").addEventListener("pointerdown", e => {
      if (state.fullscreen) return;
      e.preventDefault();
      const startX = e.clientX, startW = pane.getBoundingClientRect().width;
      document.body.classList.add("spane-resizing");
      const move = ev => {
        const w = Math.round(clampPaneW(startW + (startX - ev.clientX)));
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
    window.addEventListener("resize", () => {
      if (!state.open || state.fullscreen) return;
      const cur = Math.round(pane.getBoundingClientRect().width);
      if (cur > clampPaneW(cur)) {
        document.documentElement.style.setProperty("--pane-w", clampPaneW(cur) + "px");
      }
    });
    tabsEl.addEventListener("click", e => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "new") return openLauncher();
      if (act === "toggle-fs") return setFullscreen(!state.fullscreen);
      if (act === "exit-fs") return setFullscreen(false);
      if (act === "close-pane") return close();
      const b = e.target.closest(".spane-tab");
      if (!b) return;
      if (e.target.closest(".spane-tab-x")) return closeTab(b.dataset.id);
      state.active = b.dataset.id; show();
    });
    tabsEl.addEventListener("dblclick", e => {
      if (e.target.closest("button")) return;
      setFullscreen(!state.fullscreen);
    });
    window.addEventListener("keydown", e => {
      if (e.key !== "Escape" || !state.open || !state.fullscreen) return;
      const tag = (document.activeElement && document.activeElement.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || document.activeElement?.classList?.contains("xterm-helper-textarea")) return;
      e.preventDefault();
      setFullscreen(false);
    });
    // 中键关标签（与浏览器习惯一致），右键弹标签菜单
    tabsEl.addEventListener("auxclick", e => {
      if (e.button !== 1) return;
      const b = e.target.closest(".spane-tab");
      if (!b) return;
      e.preventDefault();
      closeTab(b.dataset.id);
    });
    tabsEl.addEventListener("contextmenu", e => {
      const b = e.target.closest(".spane-tab");
      if (!b) return;
      e.preventDefault();
      showTabMenu(e.clientX, e.clientY, b.dataset.id);
    });
  }

  window.SidePane = {
    toggle() { ensureDom(); if (state.open) close(); else state.tabs.length ? show() : openLauncher(); },
    open(kind) { ensureDom(); kind ? open(kind) : state.tabs.length ? show() : openLauncher(); },
    close() { if (state.open) close(); },
    isOpen: () => state.open,
    isFullscreen: () => state.fullscreen,
    setFullscreen(on) { ensureDom(); setFullscreen(on); },
    // 收编标签的开关/关闭（app.js 的文档栏 / 浏览器栏开关走这两个）。
    // 返回 true = SidePane 接管了；app.js 据此跳过旧的三栏直开逻辑。
    toggleHosted(kind) {
      ensureDom();
      const tab = state.tabs.find(t => t.kind === kind);
      if (tab && state.open && tab.id === state.active) { closeTab(tab.id); return true; }
      open(kind); return true;
    },
    closeHosted(kind) {
      return closeHosted(kind);
    },
    hasTab: kind => state.tabs.some(t => t.kind === kind),
    hostedKind: id => HOST_KIND[id] || null,
    isActive: kind => {
      const t = state.tabs.find(x => x.kind === kind);
      return !!t && state.open && t.id === state.active;
    },
  };
  el("side-toggle")?.addEventListener("click", () => window.SidePane.toggle());
  ensureDom();
  restore();
})();
