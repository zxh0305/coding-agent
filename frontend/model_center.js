/* 模型设置与用量中心（Model Center：图表化用量看板 × 供应商与模型能力矩阵）
 * =========================================================================
 * 1. 顶部清晰分离两大一级视图：「📊 模型用量」与「⚙️ 供应商与模型配置」；
 * 2. 用量看板：4 张 KPI 卡片 + 3 视角堆叠柱状图（按构成/按模型/回合数）+
 *    2 维度环形图（按模型/按供应商，点击联动过滤）+ 可排序明细表 + 展开 Top 会话直达 + 导出 CSV；
 * 3. 统一修正缓存命中率口径（calcCacheStats），彻底消除 >100% 异常值；
 * 4. 供应商与模型配置：保留全部既有持久化能力（新增/保存/删除/测速/API格式/思考推理回传/
 *    默认与单模型上下文窗口/API Key显隐/视觉Vision开关/单模型测速），并联动展示近 7 天调用回合数。
 */
(function () {
  "use strict";

  var CHART_COLORS = [
    "#3b82f6", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#06b6d4", "#f97316", "#6366f1",
  ];

  var KIND_META = {
    turn:         { label: "主对话",     color: "#3b82f6" },
    subagent:     { label: "子代理",     color: "#8b5cf6" },
    cli:          { label: "外部 CLI",   color: "#0ea5e9" },
    evolution:    { label: "自进化",     color: "#10b981" },
    intent_guard: { label: "意图守卫",   color: "#f59e0b" },
    database_ai:  { label: "数据库 AI",  color: "#06b6d4" },
    compact:      { label: "上下文压缩", color: "#6366f1" },
    aborted:      { label: "中断回合",   color: "#ef4444" },
    vision:       { label: "视觉识图",   color: "#ec4899" },
    title:        { label: "标题生成",   color: "#64748b" },
    memory:       { label: "记忆提炼",   color: "#14b8a6" },
    probe:        { label: "连通测速",   color: "#94a3b8" },
  };

  function calcCacheStats(promptTokens, cachedTokens) {
    var p = Math.max(0, Number(promptTokens) || 0);
    var c = Math.max(0, Number(cachedTokens) || 0);
    // 兼容两种厂商返回口径：
    // 1) cached > prompt：说明 prompt 仅记录未缓存输入，总输入 = prompt + cached
    // 2) cached <= prompt：说明 prompt 已含缓存读取，未缓存输入 = prompt - cached
    var uncached = c > p ? p : Math.max(0, p - c);
    var totalInput = uncached + c;
    var rate = totalInput > 0 ? Math.min(100, (c / totalInput) * 100) : 0;
    return { uncached: uncached, cached: c, totalInput: totalInput, rate: rate };
  }

  function formatCompactTokens(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) return "—";
    if (v >= 1e8) return (v / 1e8).toFixed(2) + " 亿";
    if (v >= 1e4) return (v / 1e4).toFixed(1) + " 万";
    if (v >= 1000) return (v / 1000).toFixed(1) + "k";
    return String(Math.round(v));
  }

  if (typeof module === "object" && module.exports) {
    module.exports = {
      calcCacheStats: calcCacheStats,
      formatCompactTokens: formatCompactTokens,
    };
    return;
  }

  // ---- 运行态 ----
  var state = {
    open: false,
    view: "usage",      // "usage" | "providers"
    days: "7",          // "1" | "7" | "30" | "0"
    provFilter: "all",  // "all" | provider_id
    stack: "io",        // "io" | "model" | "turns"
    pieDim: "model",    // "model" | "prov"
    sortBy: "total",    // "total" | "turns" | "cache"
    filterKey: null,
    selectedBucket: null,
    expandedRowKey: null,
    summaryRows: [],
    tsRows: [],
    kindRows: [],
    sessionCache: new Map(), // key -> rows[]
    calls7dMap: new Map(),   // "pid|model" -> turns
    providers: [],
    activeProvId: null,
    editorModels: [],
    showKey: false,
    dirty: false,
    modelSearch: "",
    latencyMap: new Map(),   // pid -> ms text
    modelTestMap: new Map(), // "pid|name" -> { ok, msg }
  };

  var mounted = false;
  var modalEl = null;
  var tipEl = null;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function showToast(msg, type) {
    if (typeof window.toast === "function") window.toast(msg, type);
  }

  function reqApi(url, opts) {
    if (typeof window.api === "function") return window.api(url, opts);
    var tok = localStorage.getItem("auth_token") || "";
    var headers = { "Content-Type": "application/json" };
    if (tok) headers.Authorization = "Bearer " + tok;
    return fetch(url, Object.assign({ headers: headers }, opts || {})).then(function (r) {
      return r.json();
    });
  }

  function showTip(e, html) {
    if (!tipEl) return;
    tipEl.innerHTML = html;
    tipEl.classList.add("show");
    var x = Math.min(window.innerWidth - 220, e.clientX + 12);
    var y = Math.min(window.innerHeight - 140, e.clientY + 12);
    tipEl.style.left = Math.max(8, x) + "px";
    tipEl.style.top = Math.max(8, y) + "px";
  }

  function hideTip() {
    if (tipEl) tipEl.classList.remove("show");
  }

  function ensureMounted() {
    if (mounted) return;
    modalEl = document.getElementById("prov-modal");
    if (!modalEl) return;
    mounted = true;

    modalEl.innerHTML =
      '<div class="mc-shell">' +
        '<header class="mc-head">' +
          '<div class="mc-head-l">' +
            '<div>' +
              '<h2 class="mc-title">模型设置与用量中心</h2>' +
              '<p class="mc-sub">管理自定义模型供应商与能力配置，可视化分析 Token 消耗</p>' +
            '</div>' +
            '<div class="mc-tabs" role="tablist">' +
              '<button type="button" class="mc-tab" data-view="usage" role="tab">模型用量</button>' +
              '<button type="button" class="mc-tab" data-view="providers" role="tab">供应商与模型配置</button>' +
            '</div>' +
          '</div>' +
          '<div class="mc-head-r">' +
            '<div id="mc-usage-controls" class="mc-usage-controls">' +
              '<select id="mc-prov-filter" class="mc-select" title="按供应商筛选"><option value="all">全部供应商</option></select>' +
              '<div class="mc-seg">' +
                '<button type="button" class="mc-range-btn" data-days="today" title="本地今日 00:00 起（与中台自然日对账）">今日</button>' +
                '<button type="button" class="mc-range-btn" data-days="1">近 24h</button>' +
                '<button type="button" class="mc-range-btn" data-days="7">近 7 天</button>' +
                '<button type="button" class="mc-range-btn" data-days="30">近 30 天</button>' +
                '<button type="button" class="mc-range-btn" data-days="0">全部</button>' +
              '</div>' +
              '<button type="button" id="mc-export-csv" class="mc-btn-ghost">导出 CSV</button>' +
            '</div>' +
            '<button type="button" id="prov-close" class="float-twin-icon-btn" title="关闭 (Esc)" aria-label="关闭">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
            '</button>' +
          '</div>' +
        '</header>' +

        '<!-- 视图 1：模型用量看板 -->' +
        '<div id="mc-view-usage" class="mc-usage-body">' +
          '<section class="mc-kpis">' +
            '<div class="mc-kpi-card">' +
              '<div class="mc-kpi-top"><span>总 Token 消耗</span><span id="mc-kpi-scope" class="mc-pill-tag">近 7 天</span></div>' +
              '<div id="mc-kpi-total" class="mc-kpi-val mono">—</div>' +
              '<div id="mc-kpi-total-sub" class="mc-kpi-sub mono">输入 — · 输出 —</div>' +
            '</div>' +
            '<div class="mc-kpi-card">' +
              '<div class="mc-kpi-top"><span>对话回合数</span><span id="mc-kpi-models-cnt" class="mc-kpi-meta mono">—</span></div>' +
              '<div id="mc-kpi-turns" class="mc-kpi-val mono">—</div>' +
              '<div id="mc-kpi-turns-sub" class="mc-kpi-sub mono">均值 — / 回合</div>' +
            '</div>' +
            '<div class="mc-kpi-card">' +
              '<div class="mc-kpi-top"><span>缓存命中率</span><span id="mc-kpi-cache-saved" class="mc-kpi-ok mono">—</span></div>' +
              '<div id="mc-kpi-cache" class="mc-kpi-val mono is-ok">—</div>' +
              '<div class="mc-progress"><div id="mc-kpi-cache-bar" class="mc-progress-fill is-ok" style="width:0%"></div></div>' +
            '</div>' +
            '<div class="mc-kpi-card">' +
              '<div class="mc-kpi-top"><span>主力模型</span></div>' +
              '<div id="mc-kpi-top-model" class="mc-kpi-model mono">—</div>' +
              '<div id="mc-kpi-top-sub" class="mc-kpi-sub mono">—</div>' +
            '</div>' +
          '</section>' +

          '<section class="mc-charts-grid">' +
            '<div class="mc-panel mc-bar-panel">' +
              '<div class="mc-panel-head">' +
                '<div><div class="mc-panel-title">消耗趋势</div><div class="mc-panel-sub">悬停查看拆分明细 · 点击柱子可高亮时段</div></div>' +
                '<div class="mc-seg">' +
                  '<button type="button" class="mc-stack-btn" data-stack="io">按构成</button>' +
                  '<button type="button" class="mc-stack-btn" data-stack="model">按模型</button>' +
                  '<button type="button" class="mc-stack-btn" data-stack="turns">回合数</button>' +
                '</div>' +
              '</div>' +
              '<div id="mc-bar-legend" class="mc-legend"></div>' +
              '<div class="mc-svg-wrap"><svg id="mc-bar-svg" class="mc-bar-svg" viewBox="0 0 560 200"></svg></div>' +
            '</div>' +

            '<div class="mc-panel mc-donut-panel">' +
              '<div class="mc-panel-head">' +
                '<div><div class="mc-panel-title">消耗分布占比</div><div class="mc-panel-sub">点击扇区或图例联动过滤下方明细</div></div>' +
                '<div class="mc-seg">' +
                  '<button type="button" class="mc-pie-btn" data-dim="model">按模型</button>' +
                  '<button type="button" class="mc-pie-btn" data-dim="prov">按供应商</button>' +
                  '<button type="button" class="mc-pie-btn" data-dim="kind">按来源</button>' +
                '</div>' +
              '</div>' +
              '<div class="mc-donut-body">' +
                '<div class="mc-donut-box">' +
                  '<svg id="mc-donut-svg" viewBox="0 0 160 160" class="mc-donut-svg"></svg>' +
                  '<div class="mc-donut-center"><span class="mc-donut-k">总消耗</span><b id="mc-donut-val" class="mono">—</b></div>' +
                '</div>' +
                '<div id="mc-donut-legend" class="mc-donut-legend"></div>' +
              '</div>' +
            '</div>' +
          '</section>' +

          '<section class="mc-panel mc-kinds-panel">' +
            '<div class="mc-kinds-head">' +
              '<span class="mc-panel-title">消耗来源拆解</span>' +
              '<span class="mc-panel-sub">已接通 7 大 LLM 通道（含主对话 / 子代理 / 外部 CLI / 自进化 / 意图守卫 / 数据库 AI / 中断回合，升级后新调用起自动归账）</span>' +
            '</div>' +
            '<div id="mc-kinds-bar" class="mc-kinds-bar"></div>' +
          '</section>' +

          '<section class="mc-panel mc-table-panel">' +
            '<div class="mc-table-head">' +
              '<div class="mc-table-head-l">' +
                '<span class="mc-panel-title">模型消耗明细</span>' +
                '<span id="mc-filter-tag" class="mc-filter-tag hidden"></span>' +
                '<button type="button" id="mc-clear-filter" class="mc-link-btn hidden">清除筛选</button>' +
              '</div>' +
              '<div class="mc-table-head-r">' +
                '<span>排序：</span>' +
                '<button type="button" class="mc-sort-btn" data-sort="total">总消耗</button>' +
                '<button type="button" class="mc-sort-btn" data-sort="turns">回合数</button>' +
                '<button type="button" class="mc-sort-btn" data-sort="cache">缓存命中</button>' +
              '</div>' +
            '</div>' +
            '<div class="mc-table-wrap">' +
              '<table class="mc-table">' +
                '<thead><tr>' +
                  '<th>供应商 / 模型</th>' +
                  '<th class="is-num">回合</th>' +
                  '<th class="is-num">未缓存输入</th>' +
                  '<th class="is-num">输出</th>' +
                  '<th style="width:170px">缓存命中率</th>' +
                  '<th style="width:170px">总消耗占比</th>' +
                '</tr></thead>' +
                '<tbody id="mc-usage-tbody"></tbody>' +
              '</table>' +
            '</div>' +
          '</section>' +
        '</div>' +

        '<!-- 视图 2：供应商与模型配置 -->' +
        '<div id="mc-view-providers" class="mc-prov-body hidden">' +
          '<aside class="mc-prov-side">' +
            '<div class="mc-prov-side-head">' +
              '<span id="mc-prov-count">供应商 (0)</span>' +
              '<button type="button" id="mc-add-prov" class="mc-btn-pri-sm">+ 添加</button>' +
            '</div>' +
            '<div id="mc-prov-list" class="mc-prov-list"></div>' +
          '</aside>' +
          '<section class="mc-prov-main">' +
            '<div class="mc-panel mc-prov-card">' +
              '<div class="mc-prov-card-head">' +
                '<div class="mc-prov-card-head-l">' +
                  '<span id="mc-p-dot" class="mc-dot is-on"></span>' +
                  '<input id="mc-p-name" class="mc-name-input" type="text" placeholder="供应商名称（如：智谱GLM）" />' +
                  '<span id="mc-p-latency" class="mc-pill-tag hidden mono"></span>' +
                  '<span id="mc-p-dirty" class="mc-pill-tag is-warn hidden">未保存</span>' +
                '</div>' +
                '<label class="mc-sw-label"><span>启用供应商</span><button type="button" id="mc-p-enabled" class="mc-sw is-on" aria-label="启用供应商"></button></label>' +
              '</div>' +

              '<div class="mc-form-grid">' +
                '<label class="mc-field"><span>Base URL</span><input id="mc-p-url" class="mono" type="text" placeholder="https://api.deepseek.com/v1" /></label>' +
                '<label class="mc-field"><span>API 格式</span>' +
                  '<select id="mc-p-format">' +
                    '<option value="openai">OpenAI 兼容（/chat/completions）</option>' +
                    '<option value="anthropic">Anthropic Messages（/v1/messages）</option>' +
                  '</select>' +
                '</label>' +
                '<label class="mc-field"><span>API Key（留空保持已保存 Key 不变）</span>' +
                  '<div class="mc-key-row">' +
                    '<input id="mc-p-key" class="mono" type="password" autocomplete="off" placeholder="输入 API Key" />' +
                    '<button type="button" id="mc-toggle-key" class="mc-btn-ghost">显示</button>' +
                  '</div>' +
                '</label>' +
                '<label class="mc-field"><span>默认上下文窗口（token，超 80% 自动压缩）</span><input id="mc-p-win" class="mono" type="number" min="4096" step="1024" placeholder="128000" /></label>' +
              '</div>' +

              '<div id="mc-rr-row" class="mc-rr-row">' +
                '<div>' +
                  '<div class="mc-rr-title">思考推理回传（reasoning_content）</div>' +
                  '<div class="mc-rr-sub">DeepSeek thinking 系列带工具调用时必须开启；其他一般供应商保持关闭（仅 OpenAI 格式生效）。</div>' +
                '</div>' +
                '<button type="button" id="mc-p-rr" class="mc-sw" aria-label="思考推理回传"></button>' +
              '</div>' +

              '<div class="mc-prov-acts">' +
                '<div class="mc-prov-acts-l">' +
                  '<button type="button" id="mc-p-test" class="mc-btn-ghost">测试链接</button>' +
                  '<span id="mc-p-test-msg" class="mc-test-msg"></span>' +
                '</div>' +
                '<div class="mc-prov-acts-r">' +
                  '<button type="button" id="mc-p-delete" class="mc-btn-danger">删除供应商</button>' +
                  '<button type="button" id="mc-p-save" class="mc-btn-pri">保存配置</button>' +
                '</div>' +
              '</div>' +
            '</div>' +

            '<div class="mc-panel mc-models-card">' +
              '<div class="mc-panel-head">' +
                '<div><div class="mc-panel-title">模型列表与能力矩阵</div><div class="mc-panel-sub">启用后出现在聊天工具栏；可单独覆盖上下文窗口、切换视觉能力与测试单模型</div></div>' +
                '<div class="mc-models-tools">' +
                  '<input id="mc-model-search" type="search" class="mc-search" placeholder="过滤模型…" />' +
                  '<button type="button" id="mc-add-model-btn" class="mc-btn-pri-sm">+ 添加模型</button>' +
                '</div>' +
              '</div>' +
              '<form id="mc-add-model-form" class="mc-add-model-form hidden">' +
                '<input id="mc-new-model-name" class="mono" type="text" required placeholder="输入模型 ID，例如 deepseek-chat" />' +
                '<input id="mc-new-model-win" class="mono" type="number" step="1024" placeholder="上下文(如 128000)" />' +
                '<button type="submit" class="mc-btn-pri-sm">确认添加</button>' +
                '<button type="button" id="mc-cancel-add-model" class="mc-btn-ghost">取消</button>' +
              '</form>' +
              '<div id="mc-model-cards" class="mc-model-grid"></div>' +
            '</div>' +
          '</section>' +
        '</div>' +
      '</div>';

    tipEl = document.createElement("div");
    tipEl.id = "mc-chart-tip";
    tipEl.className = "mc-chart-tip";
    document.body.appendChild(tipEl);

    bindEvents();
  }

  function bindEvents() {
    modalEl.addEventListener("click", function (e) {
      if (e.target === modalEl) close();
    });
    modalEl.querySelector("#prov-close").addEventListener("click", close);

    modalEl.querySelectorAll(".mc-tab").forEach(function (b) {
      b.addEventListener("click", function () {
        state.view = b.getAttribute("data-view");
        renderShell();
        if (state.view === "usage") loadUsageData();
      });
    });

    modalEl.querySelectorAll(".mc-range-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        state.days = b.getAttribute("data-days");
        state.selectedBucket = null;
        state.expandedRowKey = null;
        state.sessionCache.clear();
        loadUsageData();
      });
    });

    modalEl.querySelector("#mc-prov-filter").addEventListener("change", function (e) {
      state.provFilter = e.target.value;
      state.filterKey = null;
      state.selectedBucket = null;
      loadTimeseriesOnly();
    });

    modalEl.querySelectorAll(".mc-stack-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        state.stack = b.getAttribute("data-stack");
        renderUsage();
      });
    });

    modalEl.querySelectorAll(".mc-pie-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        state.pieDim = b.getAttribute("data-dim");
        state.filterKey = null;
        renderUsage();
      });
    });

    modalEl.querySelectorAll(".mc-sort-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        state.sortBy = b.getAttribute("data-sort");
        renderUsage();
      });
    });

    modalEl.querySelector("#mc-clear-filter").addEventListener("click", function () {
      var hadBucket = Boolean(state.selectedBucket);
      state.filterKey = null;
      state.selectedBucket = null;
      if (hadBucket) loadSummaryAndKinds();
      else renderUsage();
    });

    modalEl.querySelector("#mc-export-csv").addEventListener("click", exportCsv);

    // 供应商配置事件
    modalEl.querySelector("#mc-add-prov").addEventListener("click", function () {
      state.activeProvId = null;
      state.dirty = true;
      state.editorModels = [{ name: "", context_window: 128000, enabled: true, vision: false }];
      fillProviderForm(null);
      renderProviderList();
      renderModelCards();
      modalEl.querySelector("#mc-p-name").focus();
    });

    ["#mc-p-name", "#mc-p-url", "#mc-p-key", "#mc-p-win", "#mc-p-format"].forEach(function (sel) {
      modalEl.querySelector(sel).addEventListener("input", function () {
        markDirty();
        if (sel === "#mc-p-format") syncFormatUi();
      });
      modalEl.querySelector(sel).addEventListener("change", function () {
        markDirty();
        if (sel === "#mc-p-format") syncFormatUi();
      });
    });

    modalEl.querySelector("#mc-p-enabled").addEventListener("click", function (e) {
      e.currentTarget.classList.toggle("is-on");
      modalEl.querySelector("#mc-p-dot").classList.toggle("is-on", e.currentTarget.classList.contains("is-on"));
      markDirty();
    });

    modalEl.querySelector("#mc-p-rr").addEventListener("click", function (e) {
      if (modalEl.querySelector("#mc-p-format").value !== "openai") return;
      e.currentTarget.classList.toggle("is-on");
      markDirty();
    });

    modalEl.querySelector("#mc-toggle-key").addEventListener("click", function () {
      state.showKey = !state.showKey;
      modalEl.querySelector("#mc-p-key").type = state.showKey ? "text" : "password";
      modalEl.querySelector("#mc-toggle-key").textContent = state.showKey ? "隐藏" : "显示";
    });

    modalEl.querySelector("#mc-p-test").addEventListener("click", testProvider);
    modalEl.querySelector("#mc-p-save").addEventListener("click", saveProvider);
    modalEl.querySelector("#mc-p-delete").addEventListener("click", deleteProvider);

    modalEl.querySelector("#mc-model-search").addEventListener("input", function (e) {
      state.modelSearch = e.target.value || "";
      renderModelCards();
    });
    modalEl.querySelector("#mc-add-model-btn").addEventListener("click", function () {
      modalEl.querySelector("#mc-add-model-form").classList.remove("hidden");
      modalEl.querySelector("#mc-new-model-name").focus();
    });
    modalEl.querySelector("#mc-cancel-add-model").addEventListener("click", function () {
      modalEl.querySelector("#mc-add-model-form").classList.add("hidden");
    });
    modalEl.querySelector("#mc-add-model-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var nameInp = modalEl.querySelector("#mc-new-model-name");
      var winInp = modalEl.querySelector("#mc-new-model-win");
      var nm = (nameInp.value || "").trim();
      if (!nm) return;
      var defWin = parseInt(modalEl.querySelector("#mc-p-win").value, 10) || 128000;
      var win = parseInt(winInp.value, 10) || defWin;
      state.editorModels.push({ name: nm, context_window: win, enabled: true, vision: false });
      nameInp.value = "";
      winInp.value = "";
      modalEl.querySelector("#mc-add-model-form").classList.add("hidden");
      markDirty();
      renderModelCards();
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && state.open) close();
    });
  }

  function markDirty() {
    state.dirty = true;
    var el = modalEl && modalEl.querySelector("#mc-p-dirty");
    if (el) el.classList.remove("hidden");
  }

  function syncFormatUi() {
    var fmt = modalEl.querySelector("#mc-p-format").value;
    modalEl.querySelector("#mc-rr-row").classList.toggle("is-disabled", fmt !== "openai");
  }

  // ---- 数据加载 ----
  async function loadUsageData() {
    var q = "?days=" + encodeURIComponent(state.days);
    var bq = state.selectedBucket ? "&bucket=" + encodeURIComponent(state.selectedBucket) : "";
    var pq = state.provFilter !== "all" ? "&provider_id=" + encodeURIComponent(state.provFilter) : "";
    try {
      var results = await Promise.all([
        reqApi("/api/usage/summary" + q + bq),
        reqApi("/api/usage/timeseries" + q + pq),
        reqApi("/api/usage/kinds" + q + pq + bq),
      ]);
      state.summaryRows = Array.isArray(results[0]) ? results[0] : [];
      state.tsRows = Array.isArray(results[1]) ? results[1] : [];
      state.kindRows = Array.isArray(results[2]) ? results[2] : [];
      if (state.days === "7" && !state.selectedBucket) {
        state.calls7dMap.clear();
        state.summaryRows.forEach(function (r) {
          state.calls7dMap.set((r.provider_id || "") + "|" + (r.model || ""), Number(r.turns) || 0);
        });
      }
      renderUsage();
    } catch (e) {
      showToast("加载模型用量失败：" + e.message, "error");
    }
  }

  async function loadSummaryAndKinds() {
    var q = "?days=" + encodeURIComponent(state.days);
    var bq = state.selectedBucket ? "&bucket=" + encodeURIComponent(state.selectedBucket) : "";
    var pq = state.provFilter !== "all" ? "&provider_id=" + encodeURIComponent(state.provFilter) : "";
    try {
      var results = await Promise.all([
        reqApi("/api/usage/summary" + q + bq),
        reqApi("/api/usage/kinds" + q + pq + bq),
      ]);
      state.summaryRows = Array.isArray(results[0]) ? results[0] : [];
      state.kindRows = Array.isArray(results[1]) ? results[1] : [];
      renderUsage();
    } catch (_) {
      renderUsage();
    }
  }

  async function loadTimeseriesOnly() {
    var q = "?days=" + encodeURIComponent(state.days);
    var pq = state.provFilter !== "all" ? "&provider_id=" + encodeURIComponent(state.provFilter) : "";
    var bq = state.selectedBucket ? "&bucket=" + encodeURIComponent(state.selectedBucket) : "";
    try {
      var results = await Promise.all([
        reqApi("/api/usage/timeseries" + q + pq),
        reqApi("/api/usage/kinds" + q + pq + bq),
      ]);
      state.tsRows = Array.isArray(results[0]) ? results[0] : [];
      state.kindRows = Array.isArray(results[1]) ? results[1] : [];
      renderUsage();
    } catch (_) {
      renderUsage();
    }
  }

  // ---- 用量看板渲染 ----
  function renderUsage() {
    if (!modalEl) return;
    // 更新供应商过滤下拉
    var sel = modalEl.querySelector("#mc-prov-filter");
    var provMap = new Map();
    state.summaryRows.forEach(function (r) {
      provMap.set(r.provider_id || "", r.provider_name || "（已删除）");
    });
    var opts = '<option value="all">全部供应商</option>';
    provMap.forEach(function (name, pid) {
      opts += '<option value="' + esc(pid) + '"' + (state.provFilter === pid ? " selected" : "") + '>' + esc(name) + '</option>';
    });
    sel.innerHTML = opts;

    // 过滤 & 归一化每一行（修正缓存命中率口径）
    var colorByKey = new Map();
    var normalized = state.summaryRows
      .filter(function (r) { return state.provFilter === "all" || (r.provider_id || "") === state.provFilter; })
      .map(function (r, idx) {
        var key = (r.provider_id || "") + "|" + (r.model || "—");
        var cs = calcCacheStats(r.prompt_tokens, r.cached_tokens);
        var outTok = Math.max(0, Number(r.completion_tokens) || 0);
        var total = cs.totalInput + outTok;
        var color = CHART_COLORS[idx % CHART_COLORS.length];
        colorByKey.set(key, color);
        return {
          key: key,
          provider_id: r.provider_id || "",
          provider_name: r.provider_name || "（已删除）",
          model: r.model || "—",
          turns: Number(r.turns) || 0,
          uncached: cs.uncached,
          cached: cs.cached,
          totalInput: cs.totalInput,
          cacheRate: cs.rate,
          out: outTok,
          total: total,
          color: color,
        };
      });

    // 同步顶部按钮高亮
    modalEl.querySelectorAll(".mc-range-btn").forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-days") === state.days);
    });
    modalEl.querySelectorAll(".mc-stack-btn").forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-stack") === state.stack);
    });
    modalEl.querySelectorAll(".mc-pie-btn").forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-dim") === state.pieDim);
    });
    modalEl.querySelectorAll(".mc-sort-btn").forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-sort") === state.sortBy);
    });

    var rangeLabels = { "today": "今日 00:00 起", "1": "近 24h", "7": "近 7 天", "30": "近 30 天", "0": "全部" };
    modalEl.querySelector("#mc-kpi-scope").textContent = rangeLabels[state.days] || "近 7 天";

    var totalIn = normalized.reduce(function (s, r) { return s + r.totalInput; }, 0);
    var totalCached = normalized.reduce(function (s, r) { return s + r.cached; }, 0);
    var totalOut = normalized.reduce(function (s, r) { return s + r.out; }, 0);
    var grandTotal = totalIn + totalOut;
    var totalTurns = normalized.reduce(function (s, r) { return s + r.turns; }, 0);
    var overallCacheRate = totalIn > 0 ? Math.min(100, (totalCached / totalIn) * 100) : 0;
    var top = normalized.slice().sort(function (a, b) { return b.total - a.total; })[0];

    modalEl.querySelector("#mc-kpi-total").textContent = grandTotal ? formatCompactTokens(grandTotal) : "0";
    modalEl.querySelector("#mc-kpi-total-sub").textContent =
      "输入 " + formatCompactTokens(totalIn) + " · 输出 " + formatCompactTokens(totalOut);
    modalEl.querySelector("#mc-kpi-turns").textContent = String(totalTurns);
    modalEl.querySelector("#mc-kpi-models-cnt").textContent = normalized.length + " 个模型";
    modalEl.querySelector("#mc-kpi-turns-sub").textContent =
      totalTurns ? ("均值 " + formatCompactTokens(grandTotal / totalTurns) + " / 回合") : "暂无回合";
    modalEl.querySelector("#mc-kpi-cache").textContent = overallCacheRate.toFixed(1) + "%";
    modalEl.querySelector("#mc-kpi-cache-saved").textContent = totalCached ? ("命中 " + formatCompactTokens(totalCached)) : "无缓存";
    modalEl.querySelector("#mc-kpi-cache-bar").style.width = overallCacheRate.toFixed(1) + "%";
    if (top && grandTotal > 0) {
      modalEl.querySelector("#mc-kpi-top-model").textContent = top.model;
      modalEl.querySelector("#mc-kpi-top-sub").textContent =
        "占总量 " + ((top.total / grandTotal) * 100).toFixed(1) + "% · " + top.turns + " 回合";
    } else {
      modalEl.querySelector("#mc-kpi-top-model").textContent = "—";
      modalEl.querySelector("#mc-kpi-top-sub").textContent = "暂无调用记录";
    }
    modalEl.querySelector("#mc-donut-val").textContent = grandTotal ? formatCompactTokens(grandTotal) : "0";

    renderBarChart(normalized, colorByKey);
    renderDonutChart(normalized, grandTotal);
    renderKindsBar(grandTotal);
    renderUsageTable(normalized, grandTotal);
  }

  function renderBarChart(normalized, colorByKey) {
    var legendEl = modalEl.querySelector("#mc-bar-legend");
    var svg = modalEl.querySelector("#mc-bar-svg");
    var ts = state.tsRows || [];

    var topModels = normalized.slice().sort(function (a, b) { return b.total - a.total; }).slice(0, 4);
    var series = state.stack === "io"
      ? [
          { key: "cached", label: "缓存命中输入", color: "#10b981" },
          { key: "uncached", label: "未缓存输入", color: "#3b82f6" },
          { key: "out", label: "输出 Token", color: "#f59e0b" },
        ]
      : state.stack === "model"
        ? topModels.map(function (m) {
            return { key: m.key, label: m.provider_name + " / " + m.model, color: m.color };
          })
        : [{ key: "turns", label: "对话回合数", color: "#3b82f6" }];

    legendEl.innerHTML = series.map(function (s) {
      return '<span class="mc-leg-item"><i style="background:' + s.color + '"></i>' + esc(s.label) + '</span>';
    }).join("");

    if (!ts.length) {
      svg.innerHTML = '<text x="280" y="105" text-anchor="middle" fill="var(--fg-3)" font-size="12">当前时间范围内暂无趋势数据</text>';
      return;
    }

    var points = ts.map(function (row) {
      var cs = calcCacheStats(row.prompt_tokens, row.cached_tokens);
      var out = Math.max(0, Number(row.completion_tokens) || 0);
      var vals = {};
      if (state.stack === "io") {
        vals.cached = cs.cached;
        vals.uncached = cs.uncached;
        vals.out = out;
      } else if (state.stack === "model") {
        var bm = row.by_model || {};
        series.forEach(function (s) { vals[s.key] = Number(bm[s.key]) || 0; });
      } else {
        vals.turns = Number(row.turns) || 0;
      }
      var sum = series.reduce(function (a, s) { return a + (vals[s.key] || 0); }, 0);
      return { bucket: row.bucket, turns: Number(row.turns) || 0, vals: vals, sum: sum };
    });

    var W = 560, H = 200, padL = 48, padR = 12, padT = 14, padB = 26;
    var chartW = W - padL - padR, chartH = H - padT - padB;
    var maxVal = Math.max(1, Math.max.apply(null, points.map(function (p) { return p.sum; }))) * 1.15;

    var parts = [];
    for (var g = 0; g <= 3; g++) {
      var y = padT + (chartH * g) / 3;
      var tickVal = maxVal * (1 - g / 3);
      var tickTxt = state.stack === "turns" ? Math.round(tickVal) + "次" : formatCompactTokens(tickVal).replace(" ", "");
      parts.push('<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="var(--line)" stroke-dasharray="3 3" />');
      parts.push('<text x="' + (padL - 6) + '" y="' + (y + 4) + '" text-anchor="end" fill="var(--fg-3)" font-size="10.5" class="mono">' + esc(tickTxt) + '</text>');
    }

    var slotW = chartW / points.length;
    var barW = Math.max(8, Math.min(34, slotW * 0.54));
    var labelStep = points.length > 10 ? Math.ceil(points.length / 8) : 1;

    points.forEach(function (pt, idx) {
      var cx = padL + slotW * idx + slotW / 2;
      var x = cx - barW / 2;
      var isSel = state.selectedBucket === pt.bucket;
      parts.push('<g class="mc-bar-col" data-idx="' + idx + '">');
      parts.push('<rect class="mc-bar-bg' + (isSel ? ' is-sel' : '') + '" x="' + (cx - slotW * 0.44) + '" y="' + padT + '" width="' + (slotW * 0.88) + '" height="' + chartH + '" rx="6" />');
      var curY = padT + chartH;
      series.forEach(function (s, si) {
        var v = pt.vals[s.key] || 0;
        var h = (v / maxVal) * chartH;
        if (h <= 0) return;
        curY -= h;
        parts.push('<rect x="' + x + '" y="' + curY + '" width="' + barW + '" height="' + Math.max(1, h) + '" rx="' + (si === series.length - 1 ? 3 : 0) + '" fill="' + s.color + '" />');
      });
      if (idx % labelStep === 0 || idx === points.length - 1) {
        parts.push('<text x="' + cx + '" y="' + (H - 7) + '" text-anchor="middle" fill="' + (isSel ? "var(--accent)" : "var(--fg-3)") + '" font-weight="' + (isSel ? "600" : "400") + '" font-size="10.5" class="mono">' + esc(pt.bucket) + '</text>');
      }
      parts.push('</g>');
    });
    svg.innerHTML = parts.join("");

    svg.querySelectorAll(".mc-bar-col").forEach(function (g) {
      var pt = points[Number(g.getAttribute("data-idx"))];
      g.addEventListener("mousemove", function (e) {
        var rowsHtml = series.map(function (s) {
          var v = pt.vals[s.key] || 0;
          var txt = state.stack === "turns" ? (v + " 次") : formatCompactTokens(v);
          return '<div class="mc-tip-row"><span>' + esc(s.label) + '</span><b class="mono">' + esc(txt) + '</b></div>';
        }).join("");
        var totTxt = state.stack === "turns" ? (pt.sum + " 次") : formatCompactTokens(pt.sum);
        showTip(e,
          '<div class="mc-tip-head"><span>' + esc(pt.bucket) + '</span><b class="mono">' + esc(totTxt) + '</b></div>' +
          rowsHtml +
          '<div class="mc-tip-foot"><span>回合数</span><span class="mono">' + pt.turns + ' 次</span></div>'
        );
      });
      g.addEventListener("mouseleave", hideTip);
      g.addEventListener("click", function () {
        state.selectedBucket = state.selectedBucket === pt.bucket ? null : pt.bucket;
        loadSummaryAndKinds();
      });
    });
  }

  function renderDonutChart(normalized, grandTotal) {
    var svg = modalEl.querySelector("#mc-donut-svg");
    var leg = modalEl.querySelector("#mc-donut-legend");
    if (!normalized.length || grandTotal <= 0) {
      svg.innerHTML = '<circle cx="80" cy="80" r="60" fill="none" stroke="var(--line)" stroke-width="18" />';
      leg.innerHTML = '<div class="mc-empty-sm">暂无占比数据</div>';
      return;
    }

    var items = [];
    if (state.pieDim === "kind") {
      items = (state.kindRows || []).map(function (r, idx) {
        var meta = KIND_META[r.kind] || { label: r.kind || "其他", color: CHART_COLORS[idx % CHART_COLORS.length] };
        var cs = calcCacheStats(r.prompt_tokens, r.cached_tokens);
        var val = cs.totalInput + (Number(r.completion_tokens) || 0);
        return { key: r.kind, title: meta.label, sub: (r.calls || 0) + " 次记账", value: val, color: meta.color };
      }).filter(function (x) { return x.value > 0; });
    } else if (state.pieDim === "model") {
      items = normalized.slice().sort(function (a, b) { return b.total - a.total; }).slice(0, 6).map(function (r) {
        return { key: r.key, title: r.model, sub: r.provider_name, value: r.total, color: r.color };
      });
    } else {
      var pmap = new Map();
      normalized.forEach(function (r) {
        var cur = pmap.get(r.provider_id) || {
          key: r.provider_id, title: r.provider_name, sub: "供应商汇总",
          value: 0, color: CHART_COLORS[pmap.size % CHART_COLORS.length],
        };
        cur.value += r.total;
        pmap.set(r.provider_id, cur);
      });
      items = Array.from(pmap.values()).sort(function (a, b) { return b.value - a.value; });
    }

    var R = 60, C = 2 * Math.PI * R, offset = 0;
    svg.innerHTML = items.map(function (it) {
      var len = (it.value / grandTotal) * C;
      var active = !state.filterKey || state.filterKey === it.key;
      var seg = '<circle class="mc-donut-seg" data-k="' + esc(it.key) + '" cx="80" cy="80" r="' + R + '" fill="none" stroke="' + it.color + '" stroke-width="' + (state.filterKey === it.key ? 22 : 18) + '" stroke-dasharray="' + len + ' ' + C + '" stroke-dashoffset="' + (-offset) + '" opacity="' + (active ? 1 : 0.28) + '" />';
      offset += len;
      return seg;
    }).join("");

    svg.querySelectorAll(".mc-donut-seg").forEach(function (el) {
      el.addEventListener("click", function () {
        var k = el.getAttribute("data-k");
        state.filterKey = state.filterKey === k ? null : k;
        renderUsage();
      });
    });

    leg.innerHTML = items.map(function (it) {
      var pct = ((it.value / grandTotal) * 100).toFixed(1);
      var sel = state.filterKey === it.key;
      return '<button type="button" class="mc-dleg-btn' + (sel ? ' is-sel' : '') + '" data-k="' + esc(it.key) + '">' +
        '<span class="mc-dleg-l"><i style="background:' + it.color + '"></i><span class="mc-dleg-txt"><b class="mono">' + esc(it.title) + '</b><small>' + esc(it.sub) + '</small></span></span>' +
        '<span class="mc-dleg-r mono"><b>' + pct + '%</b><small>' + esc(formatCompactTokens(it.value)) + '</small></span>' +
      '</button>';
    }).join("");

    leg.querySelectorAll(".mc-dleg-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        var k = b.getAttribute("data-k");
        state.filterKey = state.filterKey === k ? null : k;
        renderUsage();
      });
    });
  }

  function renderKindsBar(grandTotal) {
    var box = modalEl.querySelector("#mc-kinds-bar");
    if (!box) return;
    var byKind = new Map();
    (state.kindRows || []).forEach(function (r) {
      var cs = calcCacheStats(r.prompt_tokens, r.cached_tokens);
      var total = cs.totalInput + (Number(r.completion_tokens) || 0);
      byKind.set(r.kind || "turn", { calls: Number(r.calls) || 0, total: total });
    });

    // 固定展示 7 大核心通道 + 任何已有消耗的辅助通道，让用户一眼确认全链路通道状态
    var coreOrder = ["turn", "subagent", "cli", "evolution", "intent_guard", "database_ai", "aborted"];
    var extraKeys = Array.from(byKind.keys()).filter(function (k) {
      return coreOrder.indexOf(k) < 0 && (byKind.get(k).total > 0 || byKind.get(k).calls > 0);
    });
    var keys = coreOrder.concat(extraKeys);
    var sum = 0;
    byKind.forEach(function (v) { sum += v.total; });

    box.innerHTML = keys.map(function (k, idx) {
      var meta = KIND_META[k] || { label: k, color: CHART_COLORS[idx % CHART_COLORS.length] };
      var rec = byKind.get(k) || { calls: 0, total: 0 };
      var hasData = rec.total > 0 || rec.calls > 0;
      var pct = sum > 0 && rec.total > 0 ? ((rec.total / sum) * 100).toFixed(1) + "%" : "0%";
      return '<div class="mc-kind-chip' + (hasData ? '' : ' is-zero') + '">' +
        '<i style="background:' + meta.color + '"></i>' +
        '<span class="mc-kind-name">' + esc(meta.label) + '</span>' +
        (hasData
          ? ('<b class="mono">' + esc(formatCompactTokens(rec.total)) + '</b><span class="mc-kind-meta mono">' + pct + ' · ' + rec.calls + '次</span>')
          : '<span class="mc-kind-meta mono">0 次</span>') +
      '</div>';
    }).join("");
  }

  function renderUsageTable(normalized, grandTotal) {
    var rows = normalized.slice();
    if (state.filterKey && state.pieDim !== "kind") {
      rows = rows.filter(function (r) {
        return state.pieDim === "model" ? r.key === state.filterKey : r.provider_id === state.filterKey;
      });
    }
    rows.sort(function (a, b) {
      if (state.sortBy === "turns") return b.turns - a.turns;
      if (state.sortBy === "cache") return b.cacheRate - a.cacheRate;
      return b.total - a.total;
    });

    var tag = modalEl.querySelector("#mc-filter-tag");
    var clr = modalEl.querySelector("#mc-clear-filter");
    var fParts = [];
    if (state.filterKey) {
      var hit = normalized.find(function (x) { return x.key === state.filterKey || x.provider_id === state.filterKey; });
      if (hit) fParts.push(state.pieDim === "model" ? (hit.provider_name + " / " + hit.model) : hit.provider_name);
    }
    if (state.selectedBucket) fParts.push("时段：" + state.selectedBucket);
    tag.classList.toggle("hidden", !fParts.length);
    clr.classList.toggle("hidden", !fParts.length);
    tag.textContent = "已筛选：" + fParts.join(" · ");

    var tbody = modalEl.querySelector("#mc-usage-tbody");
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="mc-empty-cell">该范围内还没有用量记录' + (state.days !== "0" ? "，试试切到「全部」" : "") + '</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map(function (r) {
      var pct = grandTotal > 0 ? (r.total / grandTotal) * 100 : 0;
      var expanded = state.expandedRowKey === r.key;
      var detailHtml = "";
      if (expanded) {
        var sess = state.sessionCache.get(r.key);
        if (!sess) {
          detailHtml = '<tr class="mc-detail-tr"><td colspan="6"><div class="mc-detail-loading">正在加载高耗会话明细…</div></td></tr>';
        } else if (!sess.length) {
          detailHtml = '<tr class="mc-detail-tr"><td colspan="6"><div class="mc-detail-loading">暂无会话明细</div></td></tr>';
        } else {
          detailHtml = '<tr class="mc-detail-tr"><td colspan="6"><div class="mc-sess-grid">' +
            sess.slice(0, 12).map(function (s) {
              var sc = calcCacheStats(s.prompt_tokens, s.cached_tokens);
              var stot = sc.totalInput + (Number(s.completion_tokens) || 0);
              var proj = s.project ? ('<span class="mc-sess-proj">' + esc(s.project) + '</span>') : "";
              return '<button type="button" class="mc-sess-card" data-sid="' + esc(s.session_id) + '">' +
                '<div class="mc-sess-top"><span class="mc-sess-title">' + esc(s.session_title) + '</span><b class="mono mc-sess-tok">' + esc(formatCompactTokens(stot)) + '</b></div>' +
                '<div class="mc-sess-meta">' + proj + '<span class="mono">' + (s.turns || 0) + ' 回合 · 缓存 ' + sc.rate.toFixed(0) + '%</span></div>' +
              '</button>';
            }).join("") +
          '</div></td></tr>';
        }
      }

      return '<tr class="mc-usage-tr" data-key="' + esc(r.key) + '" data-pid="' + esc(r.provider_id) + '" data-model="' + esc(r.model) + '">' +
        '<td><div class="mc-model-cell"><span class="mc-arrow' + (expanded ? ' is-open' : '') + '">▸</span><i style="background:' + r.color + '"></i><div><div class="mono mc-model-name">' + esc(r.model) + '</div><div class="mc-prov-sub">' + esc(r.provider_name) + '</div></div></div></td>' +
        '<td class="is-num mono">' + r.turns + '</td>' +
        '<td class="is-num mono">' + esc(formatCompactTokens(r.uncached)) + '</td>' +
        '<td class="is-num mono">' + esc(formatCompactTokens(r.out)) + '</td>' +
        '<td><div class="mc-bar-meta mono"><span class="is-ok">' + r.cacheRate.toFixed(1) + '%</span><span>' + esc(formatCompactTokens(r.cached)) + '</span></div><div class="mc-progress"><div class="mc-progress-fill is-ok" style="width:' + r.cacheRate.toFixed(1) + '%"></div></div></td>' +
        '<td><div class="mc-bar-meta mono"><b>' + esc(formatCompactTokens(r.total)) + '</b><span>' + pct.toFixed(1) + '%</span></div><div class="mc-progress"><div class="mc-progress-fill" style="width:' + pct.toFixed(1) + '%;background:' + r.color + '"></div></div></td>' +
      '</tr>' + detailHtml;
    }).join("");

    tbody.querySelectorAll(".mc-usage-tr").forEach(function (tr) {
      tr.addEventListener("click", async function () {
        var key = tr.getAttribute("data-key");
        if (state.expandedRowKey === key) {
          state.expandedRowKey = null;
          renderUsage();
          return;
        }
        state.expandedRowKey = key;
        renderUsage();
        if (!state.sessionCache.has(key)) {
          var pid = tr.getAttribute("data-pid");
          var model = tr.getAttribute("data-model");
          try {
            var q = "?days=" + encodeURIComponent(state.days) +
              "&provider_id=" + encodeURIComponent(pid) +
              "&model=" + encodeURIComponent(model);
            var list = await reqApi("/api/usage/sessions" + q);
            state.sessionCache.set(key, Array.isArray(list) ? list : []);
          } catch (_) {
            state.sessionCache.set(key, []);
          }
          if (state.expandedRowKey === key) renderUsage();
        }
      });
    });

    tbody.querySelectorAll(".mc-sess-card").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var sid = btn.getAttribute("data-sid");
        if (sid && typeof window.switchSession === "function") {
          close();
          window.switchSession(sid);
        }
      });
    });
  }

  function exportCsv() {
    var rows = state.summaryRows || [];
    if (!rows.length) return showToast("当前范围暂无可导出的用量数据");
    var header = ["供应商", "模型", "回合数", "未缓存输入", "缓存命中输入", "输出Token", "缓存命中率(%)"];
    var lines = [header.join(",")].concat(rows.map(function (r) {
      var cs = calcCacheStats(r.prompt_tokens, r.cached_tokens);
      return [
        '"' + String(r.provider_name || "").replace(/"/g, '""') + '"',
        '"' + String(r.model || "").replace(/"/g, '""') + '"',
        r.turns || 0,
        cs.uncached,
        cs.cached,
        r.completion_tokens || 0,
        cs.rate.toFixed(1),
      ].join(",");
    }));
    var blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "model-usage-" + state.days + "d.csv";
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    showToast("已导出用量 CSV");
  }

  // ---- 供应商与模型配置渲染 ----
  function renderProviderList() {
    modalEl.querySelector("#mc-prov-count").textContent = "供应商 (" + state.providers.length + ")";
    var list = modalEl.querySelector("#mc-prov-list");
    list.innerHTML = state.providers.map(function (p) {
      var active = p.id === state.activeProvId;
      var models = Array.isArray(p.models) ? p.models : [];
      var enCnt = models.filter(function (m) { return m.enabled; }).length;
      return '<button type="button" class="mc-prov-item' + (active ? ' is-active' : '') + '" data-pid="' + esc(p.id) + '">' +
        '<span class="mc-prov-item-l"><i class="mc-dot ' + (p.enabled ? 'is-on' : '') + '"></i><span class="mc-prov-item-name">' + esc(p.name) + '</span></span>' +
        '<span class="mc-prov-cnt mono">' + enCnt + '/' + models.length + '</span>' +
      '</button>';
    }).join("");
    list.querySelectorAll(".mc-prov-item").forEach(function (b) {
      b.addEventListener("click", function () {
        selectProvider(b.getAttribute("data-pid"));
      });
    });
  }

  function fillProviderForm(p) {
    modalEl.querySelector("#mc-p-name").value = p ? (p.name || "") : "";
    modalEl.querySelector("#mc-p-url").value = p ? (p.base_url || "") : "";
    modalEl.querySelector("#mc-p-format").value = p ? (p.api_format || "openai") : "openai";
    modalEl.querySelector("#mc-p-win").value = p ? (p.context_window || 128000) : 128000;
    modalEl.querySelector("#mc-p-key").value = "";
    modalEl.querySelector("#mc-p-key").placeholder = (p && p.api_key_masked)
      ? ("已保存（" + p.api_key_masked + "），留空不变")
      : "输入 API Key";
    var enabled = p ? Boolean(p.enabled) : true;
    modalEl.querySelector("#mc-p-enabled").classList.toggle("is-on", enabled);
    modalEl.querySelector("#mc-p-dot").classList.toggle("is-on", enabled);
    modalEl.querySelector("#mc-p-rr").classList.toggle("is-on", Boolean(p && p.reasoning_replay));
    modalEl.querySelector("#mc-p-delete").style.display = (p && p.id === "default") ? "none" : "";
    modalEl.querySelector("#mc-p-test-msg").textContent = "";
    modalEl.querySelector("#mc-p-test-msg").className = "mc-test-msg";
    var lat = p && state.latencyMap.get(p.id);
    var latEl = modalEl.querySelector("#mc-p-latency");
    latEl.classList.toggle("hidden", !lat);
    if (lat) latEl.textContent = "延迟 " + lat;
    modalEl.querySelector("#mc-p-dirty").classList.toggle("hidden", !state.dirty);
    syncFormatUi();
  }

  function selectProvider(pid) {
    state.activeProvId = pid;
    state.dirty = false;
    var p = state.providers.find(function (x) { return x.id === pid; }) || null;
    state.editorModels = p && Array.isArray(p.models) ? p.models.map(function (m) { return Object.assign({}, m); }) : [];
    fillProviderForm(p);
    renderProviderList();
    renderModelCards();
  }

  function renderModelCards() {
    var box = modalEl.querySelector("#mc-model-cards");
    var kw = state.modelSearch.trim().toLowerCase();
    var list = state.editorModels
      .map(function (m, idx) { return { m: m, idx: idx }; })
      .filter(function (x) { return !kw || String(x.m.name || "").toLowerCase().indexOf(kw) >= 0; });

    if (!list.length) {
      box.innerHTML = '<div class="mc-empty-models">暂无匹配模型，点击右上角「+ 添加模型」新增</div>';
      return;
    }

    box.innerHTML = list.map(function (x) {
      var m = x.m, idx = x.idx;
      var calls = state.calls7dMap.get((state.activeProvId || "") + "|" + (m.name || "")) || 0;
      var testRes = state.modelTestMap.get((state.activeProvId || "") + "|" + (m.name || ""));
      var testCls = testRes ? (testRes.ok ? " is-ok" : " is-err") : "";
      var testTxt = testRes ? (testRes.ok ? testRes.msg : "失败") : "测速";
      return '<div class="mc-mcard' + (m.enabled ? '' : ' is-off') + '">' +
        '<div class="mc-mcard-top">' +
          '<div class="mc-mcard-title-wrap">' +
            '<input type="text" class="mc-mname-inp mono" data-idx="' + idx + '" value="' + esc(m.name || "") + '" placeholder="模型 ID" />' +
            '<div class="mc-mcard-meta">' +
              '<span>窗口</span>' +
              '<input type="number" step="1024" class="mc-mwin-inp mono" data-idx="' + idx + '" value="' + esc(m.context_window || 128000) + '" />' +
              '<span class="mono">· 近7天 ' + calls + ' 回合</span>' +
            '</div>' +
          '</div>' +
          '<button type="button" class="mc-sw mc-m-en' + (m.enabled ? ' is-on' : '') + '" data-idx="' + idx + '" title="启用后出现在聊天工具栏"></button>' +
        '</div>' +
        '<div class="mc-mcard-foot">' +
          '<div class="mc-mcard-caps">' +
            '<button type="button" class="mc-cap-chip' + (m.vision ? ' is-vision' : '') + '" data-idx="' + idx + '" title="支持看图识别">视觉 Vision</button>' +
            '<button type="button" class="mc-mtest-btn' + testCls + '" data-idx="' + idx + '" title="' + esc((testRes && testRes.title) || "测试该模型连通性") + '">' + esc(testTxt) + '</button>' +
          '</div>' +
          '<button type="button" class="mc-mdel-btn" data-idx="' + idx + '">删除</button>' +
        '</div>' +
      '</div>';
    }).join("");

    box.querySelectorAll(".mc-mname-inp").forEach(function (inp) {
      inp.addEventListener("input", function () {
        state.editorModels[Number(inp.getAttribute("data-idx"))].name = inp.value;
        markDirty();
      });
    });
    box.querySelectorAll(".mc-mwin-inp").forEach(function (inp) {
      inp.addEventListener("change", function () {
        state.editorModels[Number(inp.getAttribute("data-idx"))].context_window = parseInt(inp.value, 10) || 128000;
        markDirty();
      });
    });
    box.querySelectorAll(".mc-m-en").forEach(function (b) {
      b.addEventListener("click", function () {
        var idx = Number(b.getAttribute("data-idx"));
        state.editorModels[idx].enabled = !state.editorModels[idx].enabled;
        markDirty();
        renderModelCards();
      });
    });
    box.querySelectorAll(".mc-cap-chip").forEach(function (b) {
      b.addEventListener("click", function () {
        var idx = Number(b.getAttribute("data-idx"));
        state.editorModels[idx].vision = !state.editorModels[idx].vision;
        markDirty();
        renderModelCards();
      });
    });
    box.querySelectorAll(".mc-mtest-btn").forEach(function (b) {
      b.addEventListener("click", async function () {
        var idx = Number(b.getAttribute("data-idx"));
        var m = state.editorModels[idx];
        var nm = String(m.name || "").trim();
        if (!nm) return showToast("先填写模型名再测试", "error");
        b.textContent = "…";
        try {
          var r = await reqApi("/api/providers/test", {
            method: "POST",
            body: JSON.stringify({
              provider_id: state.activeProvId,
              base_url: modalEl.querySelector("#mc-p-url").value.trim(),
              api_format: modalEl.querySelector("#mc-p-format").value,
              api_key: modalEl.querySelector("#mc-p-key").value.trim(),
              model: nm,
            }),
          });
          state.modelTestMap.set((state.activeProvId || "") + "|" + nm, {
            ok: Boolean(r.ok),
            msg: r.ok ? (r.latency_ms + "ms") : "失败",
            title: r.ok ? ("连通（" + r.latency_ms + "ms）") : String(r.error || "连接失败").slice(0, 120),
          });
        } catch (e) {
          state.modelTestMap.set((state.activeProvId || "") + "|" + nm, {
            ok: false, msg: "失败", title: e.message,
          });
        }
        renderModelCards();
      });
    });
    box.querySelectorAll(".mc-mdel-btn").forEach(function (b) {
      b.addEventListener("click", async function () {
        var idx = Number(b.getAttribute("data-idx"));
        var m = state.editorModels[idx];
        if (state.activeProvId && m && m.name) {
          try {
            await reqApi("/api/providers/models/delete", {
              method: "POST",
              body: JSON.stringify({ provider_id: state.activeProvId, name: m.name }),
            });
          } catch (_) {}
        }
        state.editorModels.splice(idx, 1);
        markDirty();
        renderModelCards();
      });
    });
  }

  async function testProvider() {
    var msg = modalEl.querySelector("#mc-p-test-msg");
    msg.textContent = "测试中…";
    msg.className = "mc-test-msg";
    var firstModel = (state.editorModels.find(function (m) { return String(m.name || "").trim(); }) || {}).name || "";
    try {
      var r = await reqApi("/api/providers/test", {
        method: "POST",
        body: JSON.stringify({
          provider_id: state.activeProvId,
          base_url: modalEl.querySelector("#mc-p-url").value.trim(),
          api_format: modalEl.querySelector("#mc-p-format").value,
          api_key: modalEl.querySelector("#mc-p-key").value.trim(),
          model: firstModel,
        }),
      });
      if (r.ok) {
        msg.textContent = "✓ 连接成功（" + r.latency_ms + "ms）";
        msg.className = "mc-test-msg is-ok";
        if (state.activeProvId) state.latencyMap.set(state.activeProvId, r.latency_ms + "ms");
        var latEl = modalEl.querySelector("#mc-p-latency");
        latEl.textContent = "延迟 " + r.latency_ms + "ms";
        latEl.classList.remove("hidden");
      } else {
        msg.textContent = String(r.error || "连接失败").slice(0, 90);
        msg.className = "mc-test-msg is-err";
      }
    } catch (e) {
      msg.textContent = e.message;
      msg.className = "mc-test-msg is-err";
    }
  }

  async function saveProvider() {
    var name = modalEl.querySelector("#mc-p-name").value.trim();
    var base = modalEl.querySelector("#mc-p-url").value.trim();
    if (!name) { modalEl.querySelector("#mc-p-name").focus(); return showToast("请填写供应商名称", "error"); }
    if (!base) { modalEl.querySelector("#mc-p-url").focus(); return showToast("请填写 Base URL", "error"); }
    try {
      var r = await reqApi("/api/providers/save", {
        method: "POST",
        body: JSON.stringify({
          id: state.activeProvId,
          name: name,
          base_url: base,
          api_format: modalEl.querySelector("#mc-p-format").value,
          reasoning_replay: modalEl.querySelector("#mc-p-rr").classList.contains("is-on"),
          api_key: modalEl.querySelector("#mc-p-key").value.trim(),
          context_window: parseInt(modalEl.querySelector("#mc-p-win").value, 10) || undefined,
          enabled: modalEl.querySelector("#mc-p-enabled").classList.contains("is-on"),
          models: state.editorModels.filter(function (m) { return String(m.name || "").trim(); }),
        }),
      });
      showToast("✓ 供应商配置已保存");
      state.providers = await reqApi("/api/providers").catch(function () { return []; });
      if (typeof window.loadConfig === "function") window.loadConfig();
      selectProvider(r.id || state.activeProvId);
    } catch (e) {
      showToast("保存失败：" + e.message, "error");
    }
  }

  async function deleteProvider() {
    if (!state.activeProvId) return;
    if (state.activeProvId === "default") return showToast("默认供应商不可删除");
    try {
      await reqApi("/api/providers/delete", {
        method: "POST",
        body: JSON.stringify({ id: state.activeProvId }),
      });
      showToast("已删除供应商");
      state.providers = await reqApi("/api/providers").catch(function () { return []; });
      selectProvider((state.providers[0] && state.providers[0].id) || null);
    } catch (e) {
      showToast(e.message, "error");
    }
  }

  function renderShell() {
    if (!modalEl) return;
    modalEl.querySelector("#mc-view-usage").classList.toggle("hidden", state.view !== "usage");
    modalEl.querySelector("#mc-view-providers").classList.toggle("hidden", state.view !== "providers");
    modalEl.querySelector("#mc-usage-controls").classList.toggle("hidden", state.view !== "usage");
    modalEl.querySelectorAll(".mc-tab").forEach(function (b) {
      var active = b.getAttribute("data-view") === state.view;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-selected", String(active));
    });
  }

  async function open(defaultView) {
    ensureMounted();
    if (!modalEl) return;
    var pop = document.getElementById("model-pop");
    if (pop) pop.classList.add("hidden");
    if (defaultView === "usage" || defaultView === "providers") state.view = defaultView;
    state.open = true;
    modalEl.classList.remove("hidden");
    renderShell();

    state.providers = await reqApi("/api/providers").catch(function () { return []; });
    var valid = state.providers.some(function (p) { return p.id === state.activeProvId; });
    selectProvider(valid ? state.activeProvId : ((state.providers[0] && state.providers[0].id) || null));
    await loadUsageData();
    renderModelCards();
  }

  function close() {
    if (!modalEl) return;
    state.open = false;
    modalEl.classList.add("hidden");
    hideTip();
  }

  window.ModelCenter = {
    open: open,
    close: close,
  };
})();
