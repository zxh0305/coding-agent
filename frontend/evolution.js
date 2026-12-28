/* 自进化中心与本会话体检浮窗（Self-Evolution UI）
 * ===================================================
 * 1. 内容严格按 session_id 隔离（本会话体检仅看当前会话命中项，全局共享指纹去重修复）；
 * 2. 位置与展开态全局持久化（evolutionPosV1 / evolutionOpenV1），跨会话保持同一位置，与意图守卫独立可同时展开；
 * 3. 常驻底部多图提报框（支持 ⌘V 贴图 / 拖放 / 多选上传 / 截屏 / 页面元素吸管 + 前端环形日志自动打包）；
 * 4. 完整自进化中心弹窗：L1/L2 0重启热生效、L3 evolve/next 批量修复与合并、活跃会话保护、发布历史与一键回滚。
 */
(function () {
  "use strict";

  var POS_KEY = "evolutionPosV1";
  var OPEN_KEY = "evolutionOpenV1";
  var MAX_SHOTS = 4;

  var CAT_META = {
    bug:      { name: "Bug 崩溃",   cls: "is-bug" },
    latency:  { name: "进度拖慢",   cls: "is-latency" },
    token:    { name: "Token 浪费", cls: "is-token" },
    friction: { name: "体验与视觉", cls: "is-friction" },
  };

  function formatTokens(n) {
    var v = Number(n) || 0;
    if (v >= 10000) return (v / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    if (v >= 1000) return (v / 1000).toFixed(1) + "k";
    return String(v);
  }

  function formatLatency(sec) {
    var v = Number(sec) || 0;
    if (v <= 0) return "0s";
    return v >= 10 ? v.toFixed(1) + "s" : v.toFixed(2) + "s";
  }

  function filterStudioItems(items, nav) {
    var list = Array.isArray(items) ? items : [];
    var active = list.filter(function (x) {
      return x.status !== "merged" && x.status !== "applied" && x.status !== "ignored";
    });
    if (nav === "ready") return active.filter(function (x) { return x.status === "ready"; });
    if (nav === "hot") return active.filter(function (x) { return x.status === "hot_ready"; });
    if (nav === "pending") {
      return active.filter(function (x) {
        return x.status === "pending" || x.status === "failed" || x.status === "conflict" || x.status === "fixing";
      });
    }
    if (nav === "ignored") return list.filter(function (x) { return x.status === "ignored"; });
    if (nav && nav.indexOf("cat:") === 0) {
      var cat = nav.slice(4);
      return active.filter(function (x) { return x.category === cat; });
    }
    return active;
  }

  if (typeof module === "object" && module.exports) {
    module.exports = {
      formatTokens: formatTokens,
      formatLatency: formatLatency,
      filterStudioItems: filterStudioItems,
    };
    return;
  }

  // ---- 运行态 ----
  var activeSid = null;
  var evoOpen = false;
  var composerFocused = false;
  var composerCat = "friction";
  var draftShots = []; // [{ id, name, data_url }]
  var draftEl = null;
  var sessionData = { metrics: {}, items: [], global_ready_count: 0, active_runs: 0, branch: {} };
  var studioData = { items: [], releases: [], rules: [], active_runs: 0, branch: {} };
  var studioOpen = false;
  var studioScope = "session";
  var studioNav = "ready";
  var studioSelected = null;
  var checkedIds = new Set();
  var pendingMergeIds = null;
  var pollTimer = null;

  var slotEl = null;
  var pillEl = null;
  var popEl = null;
  var studioEl = null;
  var guardEl = null;
  var lightboxEl = null;
  var pickerBoxEl = null;
  var pickerBannerEl = null;
  var savedPos = null;
  var slotDragging = false;
  var suppressClickUntil = 0;
  var picking = false;

  // ---- 前端 4 类环形日志缓冲 ----
  var feLogs = [];
  var feBreadcrumbs = [];
  var reportedErrors = new Set();

  function pushRing(arr, val, max) {
    arr.push(val);
    if (arr.length > max) arr.shift();
  }

  function installTelemetry() {
    var origErr = console.error;
    console.error = function () {
      try {
        var msg = Array.prototype.slice.call(arguments).map(function (a) {
          return typeof a === "string" ? a : (a && a.message) || String(a);
        }).join(" ").slice(0, 240);
        pushRing(feLogs, new Date().toTimeString().slice(0, 8) + " [console.error] " + msg, 50);
      } catch (_) {}
      return origErr.apply(console, arguments);
    };

    window.addEventListener("error", function (e) {
      var msg = (e && e.message) || "Script error";
      var src = (e && e.filename ? e.filename + ":" + e.lineno : "");
      pushRing(feLogs, new Date().toTimeString().slice(0, 8) + " [window.error] " + msg + " " + src, 50);
      reportFrontendError(msg, e && e.error && e.error.stack ? String(e.error.stack) : "", src);
    });

    window.addEventListener("unhandledrejection", function (e) {
      var reason = e && e.reason;
      var msg = reason && reason.message ? reason.message : String(reason || "Unhandled rejection");
      pushRing(feLogs, new Date().toTimeString().slice(0, 8) + " [rejection] " + msg.slice(0, 200), 50);
      reportFrontendError(msg, reason && reason.stack ? String(reason.stack) : "", "promise");
    });

    document.addEventListener("click", function (e) {
      if (picking) return;
      var t = e.target && e.target.closest ? e.target.closest("button, a, input, textarea, [id]") : null;
      if (!t || t.closest("#evo-picker-banner")) return;
      var desc = t.tagName.toLowerCase() + (t.id ? "#" + t.id : "");
      pushRing(feBreadcrumbs, new Date().toTimeString().slice(0, 8) + " click " + desc, 15);
    }, true);
  }

  function getEnvSnapshot() {
    var pane = document.getElementById("side-pane");
    return {
      theme: document.documentElement.getAttribute("data-theme") || "light",
      viewport: window.innerWidth + "x" + window.innerHeight,
      drawer: pane && !pane.classList.contains("hidden") ? "open" : "closed",
    };
  }

  function authToken() {
    return localStorage.getItem("auth_token") || "";
  }

  function authHeaders() {
    var tok = authToken();
    var h = { "Content-Type": "application/json" };
    if (tok) h.Authorization = "Bearer " + tok;
    return h;
  }

  function withTokenUrl(url) {
    if (!url || url.indexOf("data:") === 0) return url;
    var tok = authToken();
    if (!tok) return url;
    return url + (url.indexOf("?") >= 0 ? "&" : "?") + "token=" + encodeURIComponent(tok);
  }

  function showHint(msg) {
    if (typeof window.showToast === "function") {
      window.showToast(msg);
      return;
    }
    var el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.classList.add("hidden"); }, 2800);
  }

  function esc(s) {
    return String(s || "").replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function reportFrontendError(message, stack, source) {
    if (!authToken() || !message) return;
    var key = message.slice(0, 80) + "|" + source;
    if (reportedErrors.has(key)) return;
    reportedErrors.add(key);
    fetch("/api/evolution/frontend-error", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        session_id: activeSid,
        message: message,
        stack: stack,
        source: source,
        breadcrumbs: feBreadcrumbs.slice(-12),
        env: getEnvSnapshot(),
      }),
    }).then(function (r) {
      if (r.ok && activeSid) fetchSessionView();
    }).catch(function () {});
  }

  async function apiJson(path, opts) {
    var o = Object.assign({ headers: authHeaders() }, opts || {});
    var res = await fetch(path, o);
    var data = {};
    try { data = await res.json(); } catch (_) {}
    return { ok: res.ok, status: res.status, data: data };
  }

  async function fetchSessionView() {
    if (!activeSid || !authToken()) return;
    try {
      var r = await apiJson("/api/evolution/session/" + encodeURIComponent(activeSid));
      if (r.ok && r.data) {
        sessionData = r.data;
        renderFloating();
      }
    } catch (_) {}
  }

  async function fetchStudioData() {
    if (!authToken()) return;
    var qs = "?scope=" + encodeURIComponent(studioScope) + (activeSid ? "&session_id=" + encodeURIComponent(activeSid) : "");
    try {
      var r = await apiJson("/api/evolution/items" + qs);
      if (r.ok && r.data) {
        studioData = r.data;
        renderStudio();
        var hasFixing = (studioData.items || []).some(function (x) { return x.status === "fixing"; });
        if (hasFixing && !pollTimer) {
          pollTimer = setInterval(function () {
            if (studioOpen) fetchStudioData();
            if (activeSid) fetchSessionView();
          }, 2500);
        } else if (!hasFixing && pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }
    } catch (_) {}
  }

  // ---- 拖拽与全局位置持久化 ----
  function loadJson(k, fb) {
    try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : fb; } catch (_) { return fb; }
  }
  function saveJson(k, v) {
    try {
      if (v === null || v === undefined) localStorage.removeItem(k);
      else localStorage.setItem(k, JSON.stringify(v));
    } catch (_) {}
  }

  function applySlotPos(main, pos, preserveAlign) {
    if (!slotEl || !main) return;
    if (!pos) {
      slotEl.style.left = "";
      slotEl.style.top = "";
      slotEl.style.right = "";
      slotEl.classList.remove("is-left-anchor");
      return;
    }
    var w = slotEl.offsetWidth || 180;
    var h = slotEl.offsetHeight || 36;
    var maxX = Math.max(10, main.clientWidth - w - 10);
    var maxT = Math.max(56, main.clientHeight - h - 12);
    slotEl.style.top = Math.max(56, Math.min(maxT, Math.round(pos.top))) + "px";
    if (pos.side === "right" && typeof pos.right === "number") {
      slotEl.style.right = Math.max(10, Math.min(maxX, Math.round(pos.right))) + "px";
      slotEl.style.left = "auto";
      if (!preserveAlign) slotEl.classList.remove("is-left-anchor");
    } else {
      slotEl.style.left = Math.max(10, Math.min(maxX, Math.round(pos.left || 0))) + "px";
      slotEl.style.right = "auto";
      if (!preserveAlign) slotEl.classList.add("is-left-anchor");
    }
  }

  function bindSlotDrag(main, handleEl, isPill) {
    handleEl.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      if (e.target.closest("button:not(.evo-pill), input, textarea")) return;
      var sx = e.clientX, sy = e.clientY;
      var mr = main.getBoundingClientRect(), sr = slotEl.getBoundingClientRect();
      var ox = sr.left - mr.left, oy = sr.top - mr.top;
      var moved = false, lastPos = null;

      function onMove(ev) {
        var dx = ev.clientX - sx, dy = ev.clientY - sy;
        if (!moved) {
          if (Math.hypot(dx, dy) < 5) return;
          moved = true;
          slotDragging = true;
          slotEl.classList.add("is-dragging");
        }
        ev.preventDefault();
        lastPos = { side: "left", left: ox + dx, top: oy + dy };
        applySlotPos(main, lastPos, true);
      }
      function onUp() {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        slotDragging = false;
        slotEl.classList.remove("is-dragging");
        if (moved && lastPos) {
          if (isPill) suppressClickUntil = Date.now() + 220;
          var r = slotEl.getBoundingClientRect(), m = main.getBoundingClientRect();
          var cx = (r.left + r.right) / 2 - m.left;
          var top = Math.round(r.top - m.top);
          savedPos = cx >= m.width / 2
            ? { side: "right", right: Math.max(10, Math.round(m.right - r.right)), top: top }
            : { side: "left", left: Math.max(10, Math.round(r.left - m.left)), top: top };
          saveJson(POS_KEY, savedPos);
          applySlotPos(main, savedPos);
        }
      }
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  }

  // ---- 多图读取 & 屏幕截图 & 元素吸管 ----
  function addImageFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []).filter(function (f) {
      return f && f.type && f.type.indexOf("image/") === 0;
    });
    if (!files.length) return;
    files.forEach(function (f) {
      if (draftShots.length >= MAX_SHOTS) {
        showHint("单条问题最多附带 4 张图片");
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        if (draftShots.length < MAX_SHOTS) {
          draftShots.push({
            id: "s" + Date.now() + Math.random().toString(16).slice(2, 5),
            name: f.name || "粘贴截图",
            data_url: reader.result,
          });
          renderComposer();
        }
      };
      reader.readAsDataURL(f);
    });
  }

  async function captureViewportShot() {
    if (draftShots.length >= MAX_SHOTS) {
      showHint("单条问题最多附带 4 张图片");
      return;
    }
    if (navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) {
      try {
        var stream = await navigator.mediaDevices.getDisplayMedia({ video: { preferCurrentTab: true } });
        var video = document.createElement("video");
        video.srcObject = stream;
        await video.play();
        var canvas = document.createElement("canvas");
        canvas.width = video.videoWidth || 1280;
        canvas.height = video.videoHeight || 720;
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        stream.getTracks().forEach(function (t) { t.stop(); });
        var dataUrl = canvas.toDataURL("image/png");
        draftShots.push({ id: "s" + Date.now(), name: "页面截屏.png", data_url: dataUrl });
        renderComposer();
        showHint("已截取当前画面");
        return;
      } catch (_) {
        showHint("已取消截屏，你也可以直接 ⌘V 粘贴系统截图");
        return;
      }
    }
    showHint("当前浏览器不支持直截屏，请直接 ⌘V 粘贴截图或点击「图片」上传");
  }

  function getCssSelector(el) {
    if (!el || el === document.body) return "body";
    if (el.id) return "#" + el.id;
    var cls = Array.prototype.slice.call(el.classList || []).filter(function (c) {
      return c && c.indexOf(":") < 0 && c.indexOf("[") < 0;
    }).slice(0, 2).join(".");
    return el.tagName.toLowerCase() + (cls ? "." + cls : "");
  }

  function stopPicker() {
    picking = false;
    document.body.classList.remove("evo-picking-el");
    if (pickerBoxEl) pickerBoxEl.classList.add("hidden");
    if (pickerBannerEl) pickerBannerEl.classList.add("hidden");
  }

  function startPicker() {
    picking = true;
    document.body.classList.add("evo-picking-el");
    if (pickerBannerEl) pickerBannerEl.classList.remove("hidden");
  }

  function openLightbox(src) {
    if (!lightboxEl) return;
    lightboxEl.querySelector("img").src = withTokenUrl(src);
    lightboxEl.classList.remove("hidden");
  }

  // ---- DOM 挂载 ----
  function ensureMounted() {
    if (slotEl) return;
    var main = document.querySelector("main.main");
    if (!main) return;

    evoOpen = Boolean(loadJson(OPEN_KEY, false));
    savedPos = loadJson(POS_KEY, null);

    // 1. 悬浮槽（独立于意图守卫）
    slotEl = document.createElement("div");
    slotEl.id = "evolution-slot";
    slotEl.className = "evo-slot float-twin-slot hidden";
    slotEl.innerHTML =
      '<button type="button" class="evo-pill float-twin-pill" title="点击展开 · 按住拖动位置">' +
        '<span class="evo-dot float-twin-dot"></span>' +
        '<span class="evo-pill-txt">本会话健康</span>' +
        '<span class="evo-pill-ready hidden"></span>' +
      '</button>' +
      '<section class="evo-card float-twin-card hidden" aria-label="本会话体检">' +
        '<div class="evo-head float-twin-head" title="按住拖动位置（全局同步）· 双击复位">' +
          '<div class="float-twin-head-left">' +
            '<svg class="evo-head-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48 2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48 2.83-2.83"/></svg>' +
            '<span class="evo-title">本会话体检</span>' +
            '<span class="evo-sid-badge mono"></span>' +
          '</div>' +
          '<button type="button" class="evo-close float-twin-icon-btn" title="收起为胶囊">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
          '</button>' +
        '</div>' +
        '<div class="evo-metrics float-twin-metrics">' +
          '<div><div class="ft-m-k">平均耗时</div><div class="ft-m-v mono evo-m-lat">0s</div></div>' +
          '<div><div class="ft-m-k">累计 Token</div><div class="ft-m-v mono evo-m-tok">0</div></div>' +
          '<div><div class="ft-m-k">用户摩擦</div><div class="ft-m-v mono evo-m-fri">0 次</div></div>' +
        '</div>' +
        '<div class="evo-pop-list"></div>' +
        '<form class="evo-composer">' +
          '<div class="evo-drop-mask hidden">松开即可添加到问题截图</div>' +
          '<div class="evo-media-tray hidden">' +
            '<div class="evo-shots-grid"></div>' +
            '<div class="evo-el-chip hidden"></div>' +
          '</div>' +
          '<div class="evo-comp-box">' +
            '<textarea class="evo-comp-input" rows="1" placeholder="记一条问题（可直接 ⌘V 贴图 / 拖入截图）"></textarea>' +
            '<div class="evo-comp-bar">' +
              '<div class="evo-comp-tools">' +
                '<button type="button" class="evo-tool-btn evo-btn-img" title="上传本地图片（最多 4 张）">' +
                  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>' +
                  '<span>图片</span>' +
                '</button>' +
                '<button type="button" class="evo-tool-btn evo-btn-shot" title="一键截取当前画面">' +
                  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>' +
                  '<span>截屏</span>' +
                '</button>' +
                '<button type="button" class="evo-tool-btn evo-btn-pick" title="点选页面元素定位">' +
                  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 3v3m0 12v3M3 12h3m12 0h3"/><circle cx="12" cy="12" r="2"/></svg>' +
                  '<span>选元素</span>' +
                '</button>' +
                '<input type="file" class="evo-file-input hidden" accept="image/*" multiple />' +
              '</div>' +
              '<button type="submit" class="evo-comp-submit">记入</button>' +
            '</div>' +
          '</div>' +
          '<div class="evo-comp-extra hidden">' +
            '<div class="evo-comp-cats-row">' +
              '<div class="evo-comp-cats"></div>' +
              '<span class="evo-shot-cnt mono">0/4 图</span>' +
            '</div>' +
            '<div class="evo-comp-ctx">自动附带前端日志、操作轨迹与最近 3 轮上下文</div>' +
          '</div>' +
        '</form>' +
        '<div class="evo-foot float-twin-foot">' +
          '<span class="evo-global-ready">evolve/next 与 main 同步</span>' +
          '<button type="button" class="evo-open-studio-btn">自进化中心 →</button>' +
        '</div>' +
      '</section>';

    main.appendChild(slotEl);
    pillEl = slotEl.querySelector(".evo-pill");
    popEl = slotEl.querySelector(".evo-card");

    // 2. 自进化中心弹窗 + 活跃保护弹窗 + Lightbox + 元素吸管层
    studioEl = document.createElement("div");
    studioEl.id = "evo-studio-modal";
    studioEl.className = "evo-backdrop hidden";
    studioEl.innerHTML =
      '<div class="evo-studio-shell">' +
        '<header class="evo-studio-head">' +
          '<div class="evo-studio-head-l">' +
            '<span class="evo-studio-title">自进化中心</span>' +
            '<div class="evo-scope-seg">' +
              '<button type="button" data-scope="session" class="evo-scope-btn">仅当前会话</button>' +
              '<button type="button" data-scope="all" class="evo-scope-btn">全部会话</button>' +
            '</div>' +
            '<span class="evo-branch-pill mono">main :8000 ← evolve/next</span>' +
          '</div>' +
          '<div class="evo-studio-head-r">' +
            '<button type="button" class="evo-diag-btn" title="用大模型深度复盘近期会话，挖掘绕弯/隐性摩擦/工具缺陷">AI 深度诊断</button>' +
            '<button type="button" class="evo-scan-btn" title="0-Token 立即扫描后端日志堆栈（后台已每 5 分钟自动扫描）">扫描日志</button>' +
            '<button type="button" class="evo-merge-all-btn hidden"></button>' +
            '<button type="button" class="evo-studio-close float-twin-icon-btn" aria-label="关闭">' +
              '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
            '</button>' +
          '</div>' +
        '</header>' +
        '<div class="evo-studio-banner hidden"><span class="evo-banner-txt"></span><div class="evo-banner-acts"><button type="button" class="evo-banner-reload hidden">立即刷新页面</button><button type="button" class="evo-banner-close">✕</button></div></div>' +
        '<div class="evo-studio-body">' +
          '<nav class="evo-studio-nav">' +
            '<div class="evo-nav-sec">处理队列</div>' +
            '<button type="button" data-nav="ready" class="evo-nav-btn"><span>L3 待合并</span><span class="mono" data-cnt="ready">0</span></button>' +
            '<button type="button" data-nav="hot" class="evo-nav-btn"><span>L1/L2 热生效</span><span class="mono" data-cnt="hot">0</span></button>' +
            '<button type="button" data-nav="pending" class="evo-nav-btn"><span>待修复 / 异常</span><span class="mono" data-cnt="pending">0</span></button>' +
            '<div class="evo-nav-sep"></div>' +
            '<div class="evo-nav-sec">问题维度</div>' +
            '<button type="button" data-nav="cat:bug" class="evo-nav-btn"><span>Bug 崩溃</span><span class="mono" data-cnt="bug">0</span></button>' +
            '<button type="button" data-nav="cat:latency" class="evo-nav-btn"><span>进度拖慢</span><span class="mono" data-cnt="latency">0</span></button>' +
            '<button type="button" data-nav="cat:token" class="evo-nav-btn"><span>Token 浪费</span><span class="mono" data-cnt="token">0</span></button>' +
            '<button type="button" data-nav="cat:friction" class="evo-nav-btn"><span>体验与视觉</span><span class="mono" data-cnt="friction">0</span></button>' +
            '<div class="evo-nav-sep"></div>' +
            '<button type="button" data-nav="rules" class="evo-nav-btn"><span>生效规则管理</span><span class="mono" data-cnt="rules">0</span></button>' +
            '<button type="button" data-nav="releases" class="evo-nav-btn"><span>发布历史与回滚</span><span class="mono" data-cnt="releases">0</span></button>' +
            '<button type="button" data-nav="ignored" class="evo-nav-btn"><span>已忽略指纹</span><span class="mono" data-cnt="ignored">0</span></button>' +
          '</nav>' +
          '<section class="evo-studio-mid">' +
            '<div class="evo-studio-list"></div>' +
            '<div class="evo-studio-batch hidden">' +
              '<span class="evo-batch-txt"></span>' +
              '<div class="evo-batch-acts">' +
                '<button type="button" class="evo-batch-fix hidden">批量修复</button>' +
                '<button type="button" class="evo-batch-merge hidden">合并选中</button>' +
              '</div>' +
            '</div>' +
          '</section>' +
          '<section class="evo-studio-detail"></section>' +
        '</div>' +
      '</div>';
    document.body.appendChild(studioEl);

    guardEl = document.createElement("div");
    guardEl.id = "evo-guard-modal";
    guardEl.className = "evo-backdrop hidden";
    guardEl.innerHTML =
      '<div class="evo-guard-card">' +
        '<div class="evo-guard-title">检测到活跃会话正在运行</div>' +
        '<p class="evo-guard-desc">当前有进行中的流式对话，直接重启 :8000 会中断正在生成的回答。</p>' +
        '<div class="evo-guard-acts">' +
          '<button type="button" class="evo-guard-force">立即强制合并并重启 :8000</button>' +
          '<button type="button" class="evo-guard-cancel">暂不合并，稍后再试</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(guardEl);

    lightboxEl = document.createElement("div");
    lightboxEl.id = "evo-lightbox";
    lightboxEl.className = "evo-lightbox hidden";
    lightboxEl.innerHTML = '<img alt="截图预览" />';
    lightboxEl.addEventListener("click", function () { lightboxEl.classList.add("hidden"); });
    document.body.appendChild(lightboxEl);

    pickerBoxEl = document.createElement("div");
    pickerBoxEl.id = "evo-picker-box";
    pickerBoxEl.className = "evo-picker-box hidden";
    pickerBoxEl.innerHTML = '<div class="evo-picker-label mono"></div>';
    document.body.appendChild(pickerBoxEl);

    pickerBannerEl = document.createElement("div");
    pickerBannerEl.id = "evo-picker-banner";
    pickerBannerEl.className = "evo-picker-banner hidden";
    pickerBannerEl.innerHTML = '<span>点击页面上需要定位的元素（按 Esc 取消）</span><button type="button" class="evo-picker-cancel">取消</button>';
    pickerBannerEl.querySelector(".evo-picker-cancel").addEventListener("click", stopPicker);
    document.body.appendChild(pickerBannerEl);

    // 绑定拖拽 & 开关事件
    var headEl = slotEl.querySelector(".evo-head");
    bindSlotDrag(main, headEl, false);
    bindSlotDrag(main, pillEl, true);
    headEl.addEventListener("dblclick", function (e) {
      if (e.target.closest("button")) return;
      savedPos = null;
      saveJson(POS_KEY, null);
      applySlotPos(main, null);
      showHint("本会话体检浮窗已复位到右上角");
    });

    pillEl.addEventListener("click", function () {
      if (Date.now() < suppressClickUntil) return;
      evoOpen = !evoOpen;
      saveJson(OPEN_KEY, evoOpen);
      renderFloating();
      if (evoOpen) fetchSessionView();
      if (savedPos) applySlotPos(main, savedPos);
    });
    slotEl.querySelector(".evo-close").addEventListener("click", function () {
      evoOpen = false;
      saveJson(OPEN_KEY, false);
      renderFloating();
      if (savedPos) applySlotPos(main, savedPos);
    });

    // 常驻提报框事件
    var compForm = slotEl.querySelector(".evo-composer");
    var compInput = slotEl.querySelector(".evo-comp-input");
    var fileInput = slotEl.querySelector(".evo-file-input");
    var dropMask = slotEl.querySelector(".evo-drop-mask");

    compInput.addEventListener("focus", function () { composerFocused = true; renderComposer(); });
    compInput.addEventListener("input", function () { renderComposer(); });
    compInput.addEventListener("paste", function (e) {
      var items = Array.prototype.slice.call((e.clipboardData && e.clipboardData.items) || []);
      var imgs = items.filter(function (i) { return i.type && i.type.indexOf("image/") === 0; })
        .map(function (i) { return i.getAsFile(); }).filter(Boolean);
      if (imgs.length) { e.preventDefault(); addImageFiles(imgs); }
    });
    compForm.addEventListener("dragover", function (e) { e.preventDefault(); dropMask.classList.remove("hidden"); });
    compForm.addEventListener("dragleave", function (e) { if (!compForm.contains(e.relatedTarget)) dropMask.classList.add("hidden"); });
    compForm.addEventListener("drop", function (e) {
      e.preventDefault();
      dropMask.classList.add("hidden");
      if (e.dataTransfer && e.dataTransfer.files) addImageFiles(e.dataTransfer.files);
    });
    slotEl.querySelector(".evo-btn-img").addEventListener("click", function () { fileInput.click(); });
    fileInput.addEventListener("change", function (e) { addImageFiles(e.target.files); e.target.value = ""; });
    slotEl.querySelector(".evo-btn-shot").addEventListener("click", captureViewportShot);
    slotEl.querySelector(".evo-btn-pick").addEventListener("click", startPicker);

    compForm.addEventListener("submit", async function (e) {
      e.preventDefault();
      var title = (compInput.value || "").trim();
      if (!title && !draftShots.length) {
        showHint("请输入问题描述或附带截图");
        return;
      }
      var res = await apiJson("/api/evolution/report", {
        method: "POST",
        body: JSON.stringify({
          session_id: activeSid,
          title: title,
          category: composerCat,
          screenshots: draftShots.map(function (s, i) { return { label: s.name || ("截图 #" + (i + 1)), data_url: s.data_url }; }),
          element_capture: draftEl,
          frontend_logs: feLogs.slice(-15),
          breadcrumbs: feBreadcrumbs.slice(-15),
          env: getEnvSnapshot(),
        }),
      });
      if (res.ok) {
        compInput.value = "";
        draftShots = [];
        draftEl = null;
        composerFocused = false;
        showHint("已记入自进化队列");
        fetchSessionView();
        if (studioOpen) fetchStudioData();
      } else {
        showHint((res.data && res.data.error) || "提报失败");
      }
    });

    slotEl.querySelector(".evo-open-studio-btn").addEventListener("click", function () { openStudio("session"); });

    // Studio 事件
    studioEl.addEventListener("click", function (e) { if (e.target === studioEl) closeStudio(); });
    studioEl.querySelector(".evo-studio-close").addEventListener("click", closeStudio);
    studioEl.querySelectorAll(".evo-scope-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        studioScope = b.getAttribute("data-scope");
        fetchStudioData();
      });
    });
    studioEl.querySelectorAll(".evo-nav-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        studioNav = b.getAttribute("data-nav");
        renderStudio();
      });
    });
    studioEl.querySelector(".evo-diag-btn").addEventListener("click", async function (e) {
      var btn = e.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      var oldTxt = btn.textContent;
      btn.textContent = "诊断中…";
      try {
        var r = await apiJson("/api/evolution/diagnose", {
          method: "POST",
          body: JSON.stringify({ scope: studioScope, session_id: activeSid }),
        });
        if (r.ok && r.data && r.data.ok) {
          showHint("AI 深度诊断完成（" + (r.data.model || "模型") + "），发现 " + (r.data.found || 0) + " 条隐性改进项");
          fetchStudioData();
          fetchSessionView();
        } else {
          showHint((r.data && (r.data.message || r.data.error)) || "AI 深度诊断失败");
        }
      } finally {
        btn.disabled = false;
        btn.textContent = oldTxt;
      }
    });
    studioEl.querySelector(".evo-scan-btn").addEventListener("click", async function () {
      var r = await apiJson("/api/evolution/scan", {
        method: "POST",
        body: JSON.stringify({ session_id: activeSid }),
      });
      showHint(r.ok ? ("日志扫描完成，发现 " + (r.data.found || 0) + " 条异常") : "日志扫描失败");
      fetchStudioData();
      fetchSessionView();
    });
    studioEl.querySelector(".evo-banner-close").addEventListener("click", function () {
      studioEl.querySelector(".evo-studio-banner").classList.add("hidden");
    });
    studioEl.querySelector(".evo-banner-reload").addEventListener("click", function () {
      window.location.reload();
    });
    studioEl.querySelector(".evo-merge-all-btn").addEventListener("click", function () {
      requestMerge(null);
    });

    guardEl.querySelector(".evo-guard-force").addEventListener("click", function () {
      guardEl.classList.add("hidden");
      executeMerge(pendingMergeIds, true);
    });
    guardEl.querySelector(".evo-guard-cancel").addEventListener("click", function () {
      guardEl.classList.add("hidden");
    });

    // 全局吸管监听
    document.addEventListener("mousemove", function (e) {
      if (!picking) return;
      var el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || el.closest("#evo-picker-banner")) return;
      var r = el.getBoundingClientRect();
      pickerBoxEl.classList.remove("hidden");
      pickerBoxEl.style.left = r.left + "px";
      pickerBoxEl.style.top = r.top + "px";
      pickerBoxEl.style.width = r.width + "px";
      pickerBoxEl.style.height = r.height + "px";
      pickerBoxEl.querySelector(".evo-picker-label").textContent =
        getCssSelector(el) + " (" + Math.round(r.width) + "×" + Math.round(r.height) + ")";
    });
    document.addEventListener("click", function (e) {
      if (!picking || (e.target && e.target.closest("#evo-picker-banner"))) return;
      e.preventDefault();
      e.stopPropagation();
      var el = e.target;
      var r = el.getBoundingClientRect();
      var cs = getComputedStyle(el);
      draftEl = {
        selector: getCssSelector(el),
        rect: Math.round(r.width) + "×" + Math.round(r.height) + " @ (" + Math.round(r.left) + ", " + Math.round(r.top) + ")",
        styles: "display:" + cs.display + "; font-size:" + cs.fontSize + "; overflow:" + cs.overflow + "; z-index:" + cs.zIndex,
        html: (el.outerHTML || "").slice(0, 400),
      };
      stopPicker();
      renderComposer();
      showHint("已捕获元素：" + draftEl.selector);
    }, true);
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        if (picking) stopPicker();
        else if (!lightboxEl.classList.contains("hidden")) lightboxEl.classList.add("hidden");
        else if (!guardEl.classList.contains("hidden")) guardEl.classList.add("hidden");
        else if (studioOpen) closeStudio();
      }
    });

    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(function () {
        // 拖拽中不要回写旧位置，否则每帧会被拉回 savedPos 造成跳动
        if (savedPos && !slotDragging) applySlotPos(main, savedPos);
      }).observe(main);
    }
    if (savedPos) applySlotPos(main, savedPos);
  }

  function renderComposer() {
    if (!slotEl) return;
    var inp = slotEl.querySelector(".evo-comp-input");
    var showExtra = composerFocused || draftShots.length > 0 || Boolean(draftEl) || Boolean((inp.value || "").trim());
    slotEl.querySelector(".evo-comp-extra").classList.toggle("hidden", !showExtra);
    inp.rows = showExtra ? 2 : 1;

    var catsBox = slotEl.querySelector(".evo-comp-cats");
    catsBox.replaceChildren();
    ["friction", "bug", "latency", "token"].forEach(function (k) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "evo-cat-chip" + (composerCat === k ? " is-active" : "");
      b.textContent = CAT_META[k].name;
      b.addEventListener("click", function () { composerCat = k; renderComposer(); });
      catsBox.appendChild(b);
    });
    slotEl.querySelector(".evo-shot-cnt").textContent = draftShots.length + "/" + MAX_SHOTS + " 图";
    slotEl.querySelector(".evo-comp-ctx").textContent =
      "自动附带 · 前端日志 " + feLogs.length + " 条 · 操作轨迹 " + feBreadcrumbs.length + " 步 · 最近 3 轮";

    var tray = slotEl.querySelector(".evo-media-tray");
    var grid = slotEl.querySelector(".evo-shots-grid");
    var elChip = slotEl.querySelector(".evo-el-chip");
    tray.classList.toggle("hidden", !(draftShots.length || draftEl));

    grid.replaceChildren();
    draftShots.forEach(function (sh) {
      var item = document.createElement("div");
      item.className = "evo-shot-thumb";
      item.innerHTML = '<img src="' + esc(sh.data_url) + '" alt="' + esc(sh.name) + '" /><button type="button" class="evo-shot-rm" title="移除">×</button>';
      item.querySelector("img").addEventListener("click", function () { openLightbox(sh.data_url); });
      item.querySelector(".evo-shot-rm").addEventListener("click", function (e) {
        e.stopPropagation();
        draftShots = draftShots.filter(function (x) { return x.id !== sh.id; });
        renderComposer();
      });
      grid.appendChild(item);
    });

    if (draftEl) {
      elChip.classList.remove("hidden");
      elChip.innerHTML = '<span class="mono">' + esc(draftEl.selector) + '</span><button type="button" class="evo-el-rm">×</button>';
      elChip.querySelector(".evo-el-rm").addEventListener("click", function () { draftEl = null; renderComposer(); });
    } else {
      elChip.classList.add("hidden");
    }
  }

  function renderFloating() {
    ensureMounted();
    if (!slotEl) return;
    if (!activeSid) {
      slotEl.classList.add("hidden");
      return;
    }
    slotEl.classList.remove("hidden");

    var items = sessionData.items || [];
    var warnCnt = items.filter(function (x) {
      return x.status === "pending" || x.status === "failed" || x.status === "conflict" || x.status === "fixing";
    }).length;
    var globalReady = Number(sessionData.global_ready_count) || 0;

    var dot = slotEl.querySelector(".evo-dot");
    var txt = slotEl.querySelector(".evo-pill-txt");
    var badge = slotEl.querySelector(".evo-pill-ready");
    if (!items.length) {
      dot.className = "evo-dot float-twin-dot is-ok";
      txt.textContent = "本会话健康";
    } else if (warnCnt) {
      dot.className = "evo-dot float-twin-dot is-warn is-pulse";
      txt.textContent = "本会话 " + items.length + " 项待处理";
    } else {
      dot.className = "evo-dot float-twin-dot is-ok is-pulse";
      txt.textContent = "本会话 " + items.length + " 项就绪";
    }
    badge.classList.toggle("hidden", !globalReady);
    badge.textContent = globalReady + " 可合并";

    popEl.classList.toggle("hidden", !evoOpen);
    if (!evoOpen) return;

    slotEl.querySelector(".evo-sid-badge").textContent = activeSid.slice(0, 8);
    var m = sessionData.metrics || {};
    slotEl.querySelector(".evo-m-lat").textContent = formatLatency(m.avg_latency_s);
    slotEl.querySelector(".evo-m-tok").textContent = formatTokens(m.total_tokens);
    slotEl.querySelector(".evo-m-fri").textContent = (Number(m.friction_count) || 0) + " 次";

    var listBox = slotEl.querySelector(".evo-pop-list");
    listBox.replaceChildren();
    if (!items.length) {
      listBox.innerHTML = '<div class="evo-pop-empty">当前会话运行顺畅，暂未发现异常</div>';
    } else {
      items.forEach(function (it) {
        var row = document.createElement("div");
        row.className = "evo-pop-row";
        var cat = CAT_META[it.category] || CAT_META.friction;
        var actHtml = "";
        if (it.status === "hot_ready") actHtml = '<button type="button" class="evo-mini-btn is-pri evo-act-hot">热生效</button>';
        else if (it.status === "pending" || it.status === "failed") actHtml = '<button type="button" class="evo-mini-btn is-pri evo-act-fix">' + (it.status === "failed" ? "重试" : "修复") + '</button>';
        else if (it.status === "fixing") actHtml = '<span class="evo-st-txt is-warn">修复中…</span>';
        else if (it.status === "conflict") actHtml = '<span class="evo-st-txt is-err">需 Rebase</span>';
        else actHtml = '<span class="evo-st-txt is-ok">已就绪</span>';

        var shotBadge = (it.shots && it.shots.length) ? ' · ' + it.shots.length + ' 图' : '';
        row.innerHTML =
          '<div class="evo-pop-row-top">' +
            '<span class="evo-cat-label ' + cat.cls + '"><i></i>' + esc(cat.name) + ' · ' + esc(it.level) + shotBadge + '</span>' +
            '<div class="evo-pop-row-acts">' + actHtml + '<button type="button" class="evo-mini-btn evo-act-ign">忽略</button></div>' +
          '</div>' +
          '<div class="evo-pop-row-title">' + esc(it.title) + '</div>' +
          '<div class="evo-pop-row-sub">' + esc(it.metric) + '</div>';

        var bHot = row.querySelector(".evo-act-hot");
        if (bHot) bHot.addEventListener("click", function (e) { e.stopPropagation(); doHotApply(it.id); });
        var bFix = row.querySelector(".evo-act-fix");
        if (bFix) bFix.addEventListener("click", function (e) { e.stopPropagation(); doFix([it.id]); });
        row.querySelector(".evo-act-ign").addEventListener("click", function (e) { e.stopPropagation(); doIgnore(it.id); });
        row.addEventListener("click", function () { openStudio("session", it.id); });
        listBox.appendChild(row);
      });
    }

    renderComposer();
    slotEl.querySelector(".evo-global-ready").textContent =
      globalReady ? ("全局 " + globalReady + " 项 L3 可批量合并") : "evolve/next 与 main 同步";
  }

  function openStudio(scope, focusId) {
    ensureMounted();
    studioScope = scope || "session";
    if (focusId) studioSelected = focusId;
    studioOpen = true;
    studioEl.classList.remove("hidden");
    fetchStudioData();
  }

  function closeStudio() {
    studioOpen = false;
    if (studioEl) studioEl.classList.add("hidden");
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function renderStudio() {
    if (!studioEl || !studioOpen) return;
    var items = studioData.items || [];
    var releases = studioData.releases || [];
    var active = items.filter(function (x) {
      return x.status !== "merged" && x.status !== "applied" && x.status !== "ignored";
    });
    var readyItems = active.filter(function (x) { return x.status === "ready"; });

    studioEl.querySelectorAll(".evo-scope-btn").forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-scope") === studioScope);
    });
    var mergeAllBtn = studioEl.querySelector(".evo-merge-all-btn");
    mergeAllBtn.classList.toggle("hidden", !readyItems.length);
    mergeAllBtn.textContent = "一键合并全部 L3 (" + readyItems.length + ") 并重启 :8000";

    var rules = studioData.rules || [];
    var enabledRulesCnt = rules.filter(function (x) { return Number(x.enabled) === 1; }).length;
    var cnts = {
      ready: readyItems.length,
      hot: active.filter(function (x) { return x.status === "hot_ready"; }).length,
      pending: active.filter(function (x) { return x.status === "pending" || x.status === "failed" || x.status === "conflict" || x.status === "fixing"; }).length,
      bug: active.filter(function (x) { return x.category === "bug"; }).length,
      latency: active.filter(function (x) { return x.category === "latency"; }).length,
      token: active.filter(function (x) { return x.category === "token"; }).length,
      friction: active.filter(function (x) { return x.category === "friction"; }).length,
      rules: enabledRulesCnt,
      releases: releases.length,
      ignored: items.filter(function (x) { return x.status === "ignored"; }).length,
    };
    Object.keys(cnts).forEach(function (k) {
      var el = studioEl.querySelector('[data-cnt="' + k + '"]');
      if (el) el.textContent = String(cnts[k]);
    });
    studioEl.querySelectorAll(".evo-nav-btn").forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-nav") === studioNav);
    });

    var midEl = studioEl.querySelector(".evo-studio-mid");
    if (studioNav === "rules") {
      midEl.classList.add("hidden");
      renderRulesManager(rules);
      return;
    }
    if (studioNav === "releases") {
      midEl.classList.add("hidden");
      renderReleases(releases);
      return;
    }
    midEl.classList.remove("hidden");

    var list = filterStudioItems(items, studioNav);
    var lb = studioEl.querySelector(".evo-studio-list");
    lb.replaceChildren();
    if (!list.length) {
      lb.innerHTML = '<div class="evo-pop-empty">当前范围与分类下暂无记录</div>';
    } else {
      if (!list.some(function (x) { return x.id === studioSelected; })) studioSelected = list[0].id;
      list.forEach(function (it) {
        var row = document.createElement("div");
        row.className = "evo-list-row" + (it.id === studioSelected ? " is-selected" : "");
        var cat = CAT_META[it.category] || CAT_META.friction;
        var canCheck = it.status === "ready" || it.status === "pending" || it.status === "failed";
        var stText = { ready: "已就绪", hot_ready: "热生效", fixing: "修复中", failed: "失败", conflict: "冲突", pending: "待修", ignored: "已忽略" }[it.status] || it.status;
        row.innerHTML =
          (canCheck ? '<input type="checkbox" class="evo-row-chk" ' + (checkedIds.has(it.id) ? 'checked' : '') + ' />' : '<span class="evo-chk-ph"></span>') +
          '<div class="evo-list-row-body">' +
            '<div class="evo-list-row-meta"><span>' + esc(cat.name) + ' · ' + esc(it.level) + '</span><span>' + esc(stText) + '</span></div>' +
            '<div class="evo-list-row-title">' + esc(it.title) + '</div>' +
            '<div class="evo-list-row-sub">' + esc(it.metric) + '</div>' +
          '</div>';
        var chk = row.querySelector(".evo-row-chk");
        if (chk) chk.addEventListener("click", function (e) {
          e.stopPropagation();
          if (e.target.checked) checkedIds.add(it.id); else checkedIds.delete(it.id);
          renderBatchBar(list);
        });
        row.addEventListener("click", function () { studioSelected = it.id; renderStudio(); });
        lb.appendChild(row);
      });
    }
    renderBatchBar(list);
    renderDetail(list.find(function (x) { return x.id === studioSelected; }));
  }

  function renderBatchBar(list) {
    var sel = list.filter(function (x) { return checkedIds.has(x.id); });
    var selR = sel.filter(function (x) { return x.status === "ready"; });
    var selP = sel.filter(function (x) { return x.status === "pending" || x.status === "failed"; });
    var bar = studioEl.querySelector(".evo-studio-batch");
    bar.classList.toggle("hidden", !sel.length);
    if (!sel.length) return;
    bar.querySelector(".evo-batch-txt").textContent = "已选 " + sel.length + " 项";
    var bf = bar.querySelector(".evo-batch-fix");
    bf.classList.toggle("hidden", !selP.length);
    bf.onclick = function () { doFix(selP.map(function (x) { return x.id; })); };
    var bm = bar.querySelector(".evo-batch-merge");
    bm.classList.toggle("hidden", !selR.length);
    bm.textContent = "合并选中 (" + selR.length + ")";
    bm.onclick = function () { requestMerge(selR.map(function (x) { return x.id; })); };
  }

  function renderDetail(cur) {
    var det = studioEl.querySelector(".evo-studio-detail");
    if (!cur) {
      det.innerHTML = '<div class="evo-detail-empty">选择一条记录查看截图证据、元素定位与验证门禁</div>';
      return;
    }
    var cat = CAT_META[cur.category] || CAT_META.friction;
    var actHtml = "";
    if (cur.status === "hot_ready") actHtml = '<button type="button" class="evo-btn-pri" data-act="hot">立即热生效（0 重启）</button>';
    else if (cur.status === "ready") actHtml = '<button type="button" class="evo-btn-ok" data-act="merge-one">合并此项到 main</button>';
    else if (cur.status === "failed") actHtml = '<button type="button" class="evo-btn-pri" data-act="fix">重试修复</button><button type="button" class="evo-btn-ghost" data-act="discard">丢弃变更</button>';
    else if (cur.status === "conflict") actHtml = '<button type="button" class="evo-btn-warn" data-act="rebase">一键 Rebase 并重跑单测</button>';
    else if (cur.status === "ignored") actHtml = '<button type="button" class="evo-btn-ghost" data-act="restore">恢复跟踪</button>';
    else if (cur.status === "pending") actHtml = '<button type="button" class="evo-btn-pri" data-act="fix">加入 evolve/next 修复</button>';

    var shotsHtml = "";
    if (cur.shots && cur.shots.length) {
      shotsHtml = '<div class="evo-det-sec"><div class="evo-det-sec-t">视觉截图证据（' + cur.shots.length + ' 张 · 点击放大）</div><div class="evo-shots-gallery">' +
        cur.shots.map(function (sh) {
          var src = withTokenUrl(sh.url || sh.data_url || "");
          return '<figure class="evo-gallery-card ' + (sh.type === "after" ? "is-after" : "") + '">' +
            '<img src="' + esc(src) + '" alt="' + esc(sh.label || "截图") + '" data-zoom="' + esc(src) + '" />' +
            '<figcaption>' + esc(sh.label || "现场截图") + '</figcaption></figure>';
        }).join("") + '</div></div>';
    }

    var elHtml = "";
    if (cur.element_capture && cur.element_capture.selector) {
      var ec = cur.element_capture;
      elHtml = '<div class="evo-det-card"><div class="evo-det-card-h"><span>捕获的前端元素定位</span><span class="mono">' + esc(ec.rect || "") + '</span></div>' +
        '<div class="evo-el-sel mono">' + esc(ec.selector) + '</div>' +
        (ec.styles ? '<div class="evo-el-sty mono">' + esc(ec.styles) + '</div>' : '') +
        (ec.html ? '<pre class="evo-pre mono">' + esc(ec.html) + '</pre>' : '') + '</div>';
    }

    var gateHtml = "";
    if (cur.gate) {
      gateHtml = '<div class="evo-det-card"><div class="evo-det-card-h"><span>隔离分支验证门禁</span><span class="' + (cur.gate.ok ? "is-ok" : "is-err") + '">' +
        (cur.gate.ok ? "全部通过" : "门禁未通过") + ' · ' + (cur.gate.files || 0) + ' 文件 · ' + esc(cur.gate.py || "") + ' · ' + esc(cur.gate.js || "") + '</span></div>' +
        '<pre class="evo-pre mono">' + esc(cur.gate.log || "") + '</pre></div>';
    }

    var diffLines = String(cur.diff_text || "").split("\n").filter(Boolean);
    var diffHtml = diffLines.length ? '<div class="evo-det-sec"><div class="evo-det-sec-t">' + (cur.level === "L3" ? "分支 Diff 预览（evolve/next → main）" : "热更新变更预览（0 重启生效）") + '</div><div class="evo-diff-box mono">' +
      diffLines.map(function (ln) {
        var c = ln.indexOf("+") === 0 ? "is-add" : (ln.indexOf("-") === 0 ? "is-del" : "");
        return '<div class="evo-diff-ln ' + c + '">' + esc(ln) + '</div>';
      }).join("") + '</div></div>' : "";

    var sessList = (cur.sessions || []).map(function (s) { return s.slice(0, 8); }).join(", ");
    det.innerHTML =
      '<div class="evo-det-wrap">' +
        '<div class="evo-det-top">' +
          '<div class="evo-det-tags"><span class="evo-cat-label ' + cat.cls + '"><i></i>' + esc(cat.name) + ' · ' + esc(cur.level) + '</span>' +
          '<span class="mono evo-fp">' + esc(cur.fingerprint) + '</span>' +
          (sessList ? '<span class="evo-sess-pill">影响 ' + cur.sessions.length + ' 会话: ' + esc(sessList) + '</span>' : '') + '</div>' +
          '<div class="evo-det-acts">' + actHtml + (cur.status !== "ignored" ? '<button type="button" class="evo-btn-ghost" data-act="ignore">忽略</button>' : '') + '</div>' +
        '</div>' +
        '<h3 class="evo-det-title">' + esc(cur.title) + '</h3>' +
        '<p class="evo-det-sum">' + esc(cur.summary) + '</p>' +
        shotsHtml + elHtml +
        '<details open class="evo-det-card"><summary class="evo-det-card-h"><span>原始触发证据（堆栈 / 前端日志 / 操作轨迹）</span><span>折叠</span></summary>' +
          '<pre class="evo-pre mono">' + esc(cur.evidence || "暂无原始证据") + '</pre></details>' +
        gateHtml + diffHtml +
      '</div>';

    det.querySelectorAll("[data-zoom]").forEach(function (img) {
      img.addEventListener("click", function () { openLightbox(img.getAttribute("data-zoom")); });
    });
    det.querySelectorAll("[data-act]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var a = btn.getAttribute("data-act");
        if (a === "hot") doHotApply(cur.id);
        else if (a === "fix") doFix([cur.id]);
        else if (a === "merge-one") requestMerge([cur.id]);
        else if (a === "ignore") doIgnore(cur.id);
        else if (a === "restore") doRestore(cur.id);
        else if (a === "discard") doDiscard(cur.id);
        else if (a === "rebase") doRebase(cur.id);
      });
    });
  }

  function renderRulesManager(rules) {
    var det = studioEl.querySelector(".evo-studio-detail");
    var list = Array.isArray(rules) ? rules : [];
    var l1Enabled = list.filter(function (r) { return r.level === "L1" && Number(r.enabled) === 1; }).length;
    var warnBloat = l1Enabled > 10;

    det.innerHTML =
      '<div class="evo-det-wrap">' +
        '<div class="evo-det-top">' +
          '<div>' +
            '<h3 class="evo-det-title">L1 / L2 生效规则管理（0 重启即时生效）</h3>' +
            '<p class="evo-det-sum">当前生效 <strong>' + l1Enabled + '</strong> 条 L1 行为规则' +
              (warnBloat ? '（<span class="is-warn">已超过 10 条，建议精简合并以防提示词稀释</span>）' : '（建议保持 ≤ 10 条高密度规则以防提示词稀释）') +
            '</p>' +
          '</div>' +
          '<button type="button" class="evo-btn-pri evo-compact-rules-btn"' + (l1Enabled < 2 ? ' disabled' : '') + '>AI 一键精简合并 L1 规则</button>' +
        '</div>' +
        (!list.length
          ? '<div class="evo-detail-empty" style="height:220px;">暂未启用任何 L1/L2 热生效规则</div>'
          : '<div class="evo-rules-list">' + list.map(function (r) {
              var on = Number(r.enabled) === 1;
              return '<div class="evo-det-card evo-rule-card ' + (on ? '' : 'is-disabled') + '" data-rid="' + esc(r.id) + '">' +
                '<div class="evo-rule-top">' +
                  '<div class="evo-det-tags">' +
                    '<span class="evo-rule-badge ' + (r.level === "L1" ? "is-l1" : "is-l2") + '">' + esc(r.level) + (r.level === "L1" ? " 行为规则" : " 参数阈值") + '</span>' +
                    '<span class="mono evo-fp">' + esc(r.rule_key) + '</span>' +
                  '</div>' +
                  '<div class="evo-det-acts">' +
                    '<label class="evo-rule-toggle"><input type="checkbox" class="evo-rule-en" ' + (on ? 'checked' : '') + ' /><span>' + (on ? '已启用' : '已停用') + '</span></label>' +
                    '<button type="button" class="evo-btn-ghost evo-rule-save">保存</button>' +
                    '<button type="button" class="evo-btn-err evo-rule-del">删除</button>' +
                  '</div>' +
                '</div>' +
                '<textarea class="evo-rule-input" rows="2">' + esc(r.rule_value) + '</textarea>' +
              '</div>';
            }).join("") + '</div>') +
      '</div>';

    var cmpBtn = det.querySelector(".evo-compact-rules-btn");
    if (cmpBtn) {
      cmpBtn.addEventListener("click", async function () {
        cmpBtn.disabled = true;
        cmpBtn.textContent = "合并精简中…";
        try {
          var res = await apiJson("/api/evolution/rules/compact", { method: "POST" });
          if (res.ok && res.data && res.data.ok) {
            showHint("规则已精简：" + res.data.before_count + " 条 → " + res.data.after_count + " 条");
            fetchStudioData();
          } else {
            showHint((res.data && res.data.message) || "精简失败");
          }
        } finally {
          cmpBtn.disabled = false;
          cmpBtn.textContent = "AI 一键精简合并 L1 规则";
        }
      });
    }

    det.querySelectorAll(".evo-rule-card").forEach(function (card) {
      var rid = card.getAttribute("data-rid");
      var enChk = card.querySelector(".evo-rule-en");
      var txtEl = card.querySelector(".evo-rule-input");
      enChk.addEventListener("change", async function () {
        var r = await apiJson("/api/evolution/rules/" + encodeURIComponent(rid), {
          method: "PATCH",
          body: JSON.stringify({ enabled: enChk.checked }),
        });
        showHint(r.ok ? (enChk.checked ? "规则已启用（即时生效）" : "规则已停用") : "更新失败");
        fetchStudioData();
      });
      card.querySelector(".evo-rule-save").addEventListener("click", async function () {
        var val = (txtEl.value || "").trim();
        if (!val) { showHint("规则内容不能为空"); return; }
        var r = await apiJson("/api/evolution/rules/" + encodeURIComponent(rid), {
          method: "PATCH",
          body: JSON.stringify({ rule_value: val }),
        });
        showHint(r.ok ? "规则已保存并即时生效" : "保存失败");
        fetchStudioData();
      });
      card.querySelector(".evo-rule-del").addEventListener("click", async function () {
        var r = await apiJson("/api/evolution/rules/" + encodeURIComponent(rid), { method: "DELETE" });
        showHint(r.ok ? "规则已删除" : "删除失败");
        fetchStudioData();
      });
    });
  }

  function renderReleases(releases) {
    var det = studioEl.querySelector(".evo-studio-detail");
    if (!releases.length) {
      det.innerHTML = '<div class="evo-detail-empty">暂无从 evolve/next 合并到 main 的发布记录</div>';
      return;
    }
    det.innerHTML = '<div class="evo-det-wrap"><h3 class="evo-det-title">发布历史与一键批次回滚</h3>' +
      '<p class="evo-det-sum">每次批量合并都会记录批次 Commit，可随时展开查看完整代码 Diff 与现场截图，出现回归可一键 git revert 并重启 :8000。</p>' +
      '<div class="evo-rel-list">' + releases.map(function (r) {
        return '<div class="evo-det-card evo-rel-wrap" data-rel-id="' + esc(r.id) + '">' +
          '<div class="evo-rel-card"><div>' +
            '<div class="evo-rel-meta"><strong>' + esc(r.id) + '</strong><span class="mono">' + esc((r.commits || []).join(", ")) + '</span>' +
            '<span class="' + (r.status === "reverted" ? "is-warn" : "is-ok") + '">' + (r.status === "reverted" ? "已回滚" : "运行中") + '</span></div>' +
            '<ul class="evo-rel-items">' + (r.titles || []).map(function (t) { return '<li>' + esc(t) + '</li>'; }).join("") + '</ul></div>' +
            '<div class="evo-det-acts">' +
              '<button type="button" class="evo-btn-ghost" data-view-rel="' + esc(r.id) + '">查看修改</button>' +
              (r.status === "active" ? '<button type="button" class="evo-btn-err" data-rev="' + esc(r.id) + '">回滚该批次并重启</button>' : '') +
            '</div>' +
          '</div>' +
          '<div class="evo-rel-detail hidden"></div>' +
        '</div>';
      }).join("") + '</div></div>';

    det.querySelectorAll("[data-view-rel]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        var rid = btn.getAttribute("data-view-rel");
        var wrap = det.querySelector('[data-rel-id="' + rid + '"]');
        var box = wrap && wrap.querySelector(".evo-rel-detail");
        if (!box) return;
        if (!box.classList.contains("hidden")) {
          box.classList.add("hidden");
          btn.textContent = "查看修改";
          return;
        }
        box.classList.remove("hidden");
        btn.textContent = "收起修改";
        if (box.getAttribute("data-loaded") === "1") return;
        box.innerHTML = '<div class="evo-pop-empty">正在读取 Git 改动详情…</div>';
        var res = await apiJson("/api/evolution/releases/" + encodeURIComponent(rid) + "/detail");
        if (!res.ok || !res.data || !res.data.ok) {
          box.innerHTML = '<div class="evo-pop-empty">读取改动详情失败</div>';
          return;
        }
        box.setAttribute("data-loaded", "1");
        var commits = res.data.commits || [];
        var items = res.data.items || [];
        var html = "";
        commits.forEach(function (c) {
          var diffLines = String(c.diff || "").split("\n");
          html += '<div class="evo-rel-commit">' +
            '<div class="evo-rel-commit-h"><span class="mono">' + esc(c.hash) + '</span><span>' + esc(c.subject) + '</span><span class="mono evo-fp">' + esc(c.date) + '</span></div>' +
            (c.stat ? '<pre class="evo-pre mono">' + esc(c.stat) + '</pre>' : '') +
            '<div class="evo-diff-box mono">' + diffLines.map(function (ln) {
              var cls = ln.indexOf("+++") === 0 || ln.indexOf("---") === 0 ? "" :
                (ln.indexOf("+") === 0 ? "is-add" : (ln.indexOf("-") === 0 ? "is-del" : (ln.indexOf("@@") === 0 ? "is-hunk" : "")));
              return '<div class="evo-diff-ln ' + cls + '">' + esc(ln) + '</div>';
            }).join("") + '</div></div>';
        });
        items.forEach(function (it) {
          if (it.gate && it.gate.log) {
            html += '<details class="evo-det-card"><summary class="evo-det-card-h"><span>修复说明与门禁日志（' + esc(it.title) + '）</span><span>展开</span></summary>' +
              '<pre class="evo-pre mono">' + esc(it.gate.log) + '</pre></details>';
          }
          if (it.shots && it.shots.length) {
            html += '<div class="evo-shots-gallery">' + it.shots.map(function (sh) {
              var src = withTokenUrl(sh.url || "");
              return '<figure class="evo-gallery-card"><img src="' + esc(src) + '" alt="' + esc(sh.label || "截图") + '" data-zoom="' + esc(src) + '" /><figcaption>' + esc(sh.label || "现场截图") + '</figcaption></figure>';
            }).join("") + '</div>';
          }
        });
        box.innerHTML = html || '<div class="evo-pop-empty">暂无可展示的 Diff 内容</div>';
        box.querySelectorAll("[data-zoom]").forEach(function (img) {
          img.addEventListener("click", function () { openLightbox(img.getAttribute("data-zoom")); });
        });
      });
    });
    det.querySelectorAll("[data-rev]").forEach(function (b) {
      b.addEventListener("click", async function () {
        var rid = b.getAttribute("data-rev");
        var res = await apiJson("/api/evolution/releases/" + encodeURIComponent(rid) + "/rollback", {
          method: "POST",
          body: JSON.stringify({ restart: true }),
        });
        if (res.ok) {
          showStudioBanner("正在回滚 " + rid + " 并重启 :8000 服务…", "warn", false);
          waitForServerRestart("✓ 已回滚 " + rid + "，:8000 服务已重启就绪");
        } else {
          showStudioBanner((res.data && res.data.message) || "回滚失败", "err", false);
        }
        fetchStudioData();
      });
    });
  }

  // ---- 动作调用 ----
  async function doHotApply(id) {
    var r = await apiJson("/api/evolution/items/" + encodeURIComponent(id) + "/hot-apply", { method: "POST" });
    showHint(r.ok ? "已热生效（0 重启，不影响当前对话）" : ((r.data && r.data.error) || "热生效失败"));
    fetchSessionView();
    if (studioOpen) fetchStudioData();
  }
  async function doIgnore(id) {
    var r = await apiJson("/api/evolution/items/" + encodeURIComponent(id) + "/ignore", { method: "POST" });
    if (r.ok) { checkedIds.delete(id); showHint("已忽略该指纹"); fetchSessionView(); if (studioOpen) fetchStudioData(); }
  }
  async function doRestore(id) {
    var r = await apiJson("/api/evolution/items/" + encodeURIComponent(id) + "/restore", { method: "POST" });
    if (r.ok) { showHint("已恢复跟踪"); fetchSessionView(); if (studioOpen) fetchStudioData(); }
  }
  async function doDiscard(id) {
    var r = await apiJson("/api/evolution/items/" + encodeURIComponent(id) + "/discard", { method: "POST" });
    if (r.ok) { showHint("已丢弃变更"); fetchSessionView(); if (studioOpen) fetchStudioData(); }
  }
  async function doFix(ids) {
    var r = await apiJson("/api/evolution/fix", { method: "POST", body: JSON.stringify({ item_ids: ids }) });
    showHint(r.ok ? ("已派发 " + (r.data.queued || []).length + " 项到 evolve/next 隔离分支") : "派发失败");
    fetchSessionView();
    if (studioOpen) fetchStudioData();
  }
  async function doRebase(id) {
    var r = await apiJson("/api/evolution/items/" + encodeURIComponent(id) + "/rebase", { method: "POST" });
    showHint(r.ok && r.data.ok ? "Rebase 完成并通过单测" : "Rebase 仍有冲突或单测未通过");
    fetchStudioData();
  }
  async function requestMerge(ids) {
    pendingMergeIds = ids;
    await executeMerge(ids, false);
  }
  function showStudioBanner(msg, tone, showReload) {
    if (!studioEl) return;
    var bar = studioEl.querySelector(".evo-studio-banner");
    bar.className = "evo-studio-banner is-" + (tone || "ok");
    bar.querySelector(".evo-banner-txt").textContent = msg;
    bar.querySelector(".evo-banner-reload").classList.toggle("hidden", !showReload);
  }

  function waitForServerRestart(doneMsg) {
    var attempts = 0;
    setTimeout(function poll() {
      attempts += 1;
      fetch("/api/evolution/items?scope=all", { headers: authHeaders(), cache: "no-store" })
        .then(function (r) {
          if (r.ok) {
            showStudioBanner(doneMsg, "ok", true);
            showHint(doneMsg);
            fetchStudioData();
            fetchSessionView();
            return;
          }
          if (attempts < 18) setTimeout(poll, 1000);
          else showStudioBanner("重启等待超时，请手动刷新页面确认 :8000 状态", "warn", true);
        })
        .catch(function () {
          if (attempts < 18) setTimeout(poll, 1000);
          else showStudioBanner("重启等待超时，请手动刷新页面确认 :8000 状态", "warn", true);
        });
    }, 1800);
  }

  async function executeMerge(ids, force) {
    var r = await apiJson("/api/evolution/merge", {
      method: "POST",
      body: JSON.stringify({ item_ids: ids, force: force, restart: true }),
    });
    if (r.data && r.data.needs_confirm) {
      guardEl.classList.remove("hidden");
      return;
    }
    if (r.ok && r.data && r.data.ok) {
      checkedIds.clear();
      var cnt = r.data.merged_count;
      showStudioBanner("已一次性合并 " + cnt + " 项到 main，正在重启 :8000 服务…", "warn", false);
      showHint("已合并 " + cnt + " 项到 main，正在重启 :8000…");
      waitForServerRestart("✓ :8000 服务已重启完成（已合入 " + cnt + " 项修复），刷新页面即可生效");
    } else {
      var errMsg = (r.data && r.data.message) || "合并失败";
      showStudioBanner(errMsg, "err", false);
      showHint(errMsg);
      if (studioOpen) fetchStudioData();
    }
  }

  installTelemetry();

  window.EvolutionUI = {
    setSession: function (sid) {
      activeSid = sid || null;
      ensureMounted();
      renderFloating();
      if (activeSid) fetchSessionView();
      if (studioOpen) fetchStudioData();
    },
    refresh: function (openPopover) {
      ensureMounted();
      if (openPopover) {
        evoOpen = true;
        saveJson(OPEN_KEY, true);
      }
      fetchSessionView();
      if (studioOpen) fetchStudioData();
    },
    openStudio: openStudio,
  };
})();
