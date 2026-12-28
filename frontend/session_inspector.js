/* 会话右侧停靠检查器（Session Inspector）
 * ===================================================
 * 将「意图守卫」与「本会话体检」从悬浮覆盖层升级为：
 * 1. 顶栏状态胶囊（● 方向一致 / ● 体检正常），始终贴合顶栏，0 遮挡正文；
 * 2. 右侧 348px Flex 停靠面板（#session-inspector），支持「同屏 / 意图 / 体检」三种视图
 *    及单区折叠、左缘拖拽调宽；
 * 3. 与右侧栏（#side-pane）自动互斥，避免双栏叠加把对话压窄；
 * 4. 开关、视图模式与宽度全局持久化（localStorage），跨会话保持一致体验。
 */
(function () {
  "use strict";

  var STORE_KEY = "sessionInspectorV1";
  var DEFAULT_W = 348;
  var MIN_W = 280;
  var MAX_W = 520;

  var state = {
    open: false,
    mode: "split", // "split" | "intent" | "evo"
    intentCollapsed: false,
    evoCollapsed: false,
    w: DEFAULT_W,
  };

  var pillState = {
    intent: { visible: false, isDrift: false, label: "方向一致", badge: "", sid: "" },
    evo: { visible: false, level: "ok", label: "体检正常", readyCount: 0, sid: "" },
  };

  var mounted = false;
  var paneEl = null;
  var intentPillEl = null;
  var evoPillEl = null;
  var intentMountEl = null;
  var evoMountEl = null;
  var intentSecEl = null;
  var evoSecEl = null;
  var openListeners = [];

  function loadState() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      var saved = JSON.parse(raw);
      if (!saved || typeof saved !== "object") return;
      state.open = Boolean(saved.open);
      if (saved.mode === "split" || saved.mode === "intent" || saved.mode === "evo") {
        state.mode = saved.mode;
      }
      state.intentCollapsed = Boolean(saved.intentCollapsed);
      state.evoCollapsed = Boolean(saved.evoCollapsed);
      if (typeof saved.w === "number" && saved.w >= MIN_W && saved.w <= MAX_W) {
        state.w = Math.round(saved.w);
      }
    } catch (_) {}
  }

  function saveState() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch (_) {}
  }

  function clampW(w) {
    var maxAllowed = Math.min(MAX_W, Math.max(MIN_W, Math.floor(window.innerWidth * 0.45)));
    return Math.max(MIN_W, Math.min(maxAllowed, Math.round(w)));
  }

  function applyWidth() {
    if (!paneEl) return;
    paneEl.style.width = clampW(state.w) + "px";
  }

  function hasAnySession() {
    return pillState.intent.visible || pillState.evo.visible;
  }

  function closeSidePaneIfOpen() {
    if (window.SidePane && typeof window.SidePane.isOpen === "function" && window.SidePane.isOpen()) {
      window.SidePane.close();
    }
  }

  function notifyOpenChange() {
    var isOpen = state.open && hasAnySession();
    openListeners.forEach(function (fn) {
      try { fn(isOpen, state.mode); } catch (_) {}
    });
  }

  function ensureMounted() {
    if (mounted) return;
    var topBar = document.querySelector(".top-bar");
    var layout = document.getElementById("layout");
    if (!topBar || !layout) return;
    mounted = true;
    loadState();

    // 1. 顶栏状态胶囊组（插在 #side-toggle 之前）
    var pillGroup = document.createElement("div");
    pillGroup.id = "session-inspector-pills";
    pillGroup.className = "si-pill-group";

    intentPillEl = document.createElement("button");
    intentPillEl.id = "inspector-intent-pill";
    intentPillEl.type = "button";
    intentPillEl.className = "git-chip si-pill si-pill-intent hidden";
    intentPillEl.title = "点击打开/收起右侧意图守卫面板";
    intentPillEl.innerHTML =
      '<span class="si-dot is-ok"></span>' +
      '<span class="si-pill-txt">方向一致</span>' +
      '<span class="si-pill-badge is-warn hidden">偏航</span>';

    evoPillEl = document.createElement("button");
    evoPillEl.id = "inspector-evo-pill";
    evoPillEl.type = "button";
    evoPillEl.className = "git-chip si-pill si-pill-evo hidden";
    evoPillEl.title = "点击打开/收起右侧本会话体检面板";
    evoPillEl.innerHTML =
      '<span class="si-dot is-ok"></span>' +
      '<span class="si-pill-txt">体检正常</span>' +
      '<span class="si-pill-badge is-ready hidden"></span>';

    pillGroup.appendChild(intentPillEl);
    pillGroup.appendChild(evoPillEl);

    var sideToggle = document.getElementById("side-toggle");
    if (sideToggle && sideToggle.parentNode === topBar) {
      topBar.insertBefore(pillGroup, sideToggle);
    } else {
      topBar.appendChild(pillGroup);
    }

    // 2. 右侧停靠检查器面板（插在 .layout 内的 #side-pane 或 .docs-panel 之前）
    paneEl = document.createElement("aside");
    paneEl.id = "session-inspector";
    paneEl.className = "session-inspector hidden";
    paneEl.setAttribute("aria-label", "会话实时监控面板");
    paneEl.innerHTML =
      '<div class="si-resizer" title="拖动调整面板宽度"></div>' +
      '<header class="si-head">' +
        '<div class="si-seg" role="tablist" aria-label="监控视图">' +
          '<button type="button" class="si-seg-btn" data-mode="split" role="tab">同屏</button>' +
          '<button type="button" class="si-seg-btn" data-mode="intent" role="tab">意图</button>' +
          '<button type="button" class="si-seg-btn" data-mode="evo" role="tab">体检</button>' +
        '</div>' +
        '<button type="button" class="si-close float-twin-icon-btn" title="收起面板" aria-label="收起监控面板">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
        '</button>' +
      '</header>' +
      '<div class="si-body">' +
        '<section id="si-section-intent" class="si-section" data-sec="intent">' +
          '<button type="button" class="si-sec-toggle" data-toggle="intent" aria-expanded="true">' +
            '<span class="si-sec-toggle-l">' +
              '<span class="si-sec-dot is-ok" data-sec-dot="intent"></span>' +
              '<span class="si-sec-name">意图守卫</span>' +
              '<span class="si-sec-sid mono" data-sec-sid="intent"></span>' +
            '</span>' +
            '<span class="si-sec-toggle-r">' +
              '<span class="si-sec-badge" data-sec-badge="intent">方向一致</span>' +
              '<svg class="si-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>' +
            '</span>' +
          '</button>' +
          '<div class="si-sec-mount" id="si-mount-intent"></div>' +
        '</section>' +
        '<section id="si-section-evo" class="si-section" data-sec="evo">' +
          '<button type="button" class="si-sec-toggle" data-toggle="evo" aria-expanded="true">' +
            '<span class="si-sec-toggle-l">' +
              '<span class="si-sec-dot is-ok" data-sec-dot="evo"></span>' +
              '<span class="si-sec-name">本会话体检</span>' +
              '<span class="si-sec-sid mono" data-sec-sid="evo"></span>' +
            '</span>' +
            '<span class="si-sec-toggle-r">' +
              '<span class="si-sec-badge" data-sec-badge="evo">健康</span>' +
              '<svg class="si-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>' +
            '</span>' +
          '</button>' +
          '<div class="si-sec-mount" id="si-mount-evo"></div>' +
        '</section>' +
      '</div>';

    var sidePane = document.getElementById("side-pane");
    var docsPanel = document.querySelector(".docs-panel");
    if (sidePane && sidePane.parentNode === layout) {
      layout.insertBefore(paneEl, sidePane);
    } else if (docsPanel && docsPanel.parentNode === layout) {
      layout.insertBefore(paneEl, docsPanel);
    } else {
      layout.appendChild(paneEl);
    }

    intentSecEl = paneEl.querySelector("#si-section-intent");
    evoSecEl = paneEl.querySelector("#si-section-evo");
    intentMountEl = paneEl.querySelector("#si-mount-intent");
    evoMountEl = paneEl.querySelector("#si-mount-evo");

    // 3. 事件绑定
    intentPillEl.addEventListener("click", function () { toggleFromPill("intent"); });
    evoPillEl.addEventListener("click", function () { toggleFromPill("evo"); });

    paneEl.querySelector(".si-close").addEventListener("click", function () {
      setOpen(false);
    });

    paneEl.querySelectorAll(".si-seg-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var m = btn.getAttribute("data-mode");
        if (!m) return;
        state.mode = m;
        if (m === "intent") state.intentCollapsed = false;
        if (m === "evo") state.evoCollapsed = false;
        saveState();
        render();
        notifyOpenChange();
      });
    });

    paneEl.querySelectorAll(".si-sec-toggle").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var which = btn.getAttribute("data-toggle");
        if (which === "intent") state.intentCollapsed = !state.intentCollapsed;
        if (which === "evo") state.evoCollapsed = !state.evoCollapsed;
        saveState();
        render();
      });
    });

    // 左缘拖拽调宽
    var resizer = paneEl.querySelector(".si-resizer");
    resizer.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      var startX = e.clientX;
      var startW = paneEl.getBoundingClientRect().width;
      document.body.classList.add("spane-resizing");
      function onMove(ev) {
        state.w = clampW(startW + (startX - ev.clientX));
        applyWidth();
      }
      function onUp() {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        document.body.classList.remove("spane-resizing");
        saveState();
      }
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });

    // 监听 #side-pane 打开 → 自动收起检查器，防止右侧双栏叠加
    if (sidePane && typeof MutationObserver !== "undefined") {
      new MutationObserver(function () {
        if (!sidePane.classList.contains("hidden") && state.open) {
          state.open = false;
          saveState();
          render();
          notifyOpenChange();
        }
      }).observe(sidePane, { attributes: true, attributeFilter: ["class"] });
    }

    window.addEventListener("resize", applyWidth);
    applyWidth();
    render();
  }

  function toggleFromPill(which) {
    ensureMounted();
    if (!state.open) {
      closeSidePaneIfOpen();
      state.open = true;
      // 若之前停留在另一单栏，切回同屏让用户同时看到（或确保点到的区可见）
      if (which === "intent" && state.mode === "evo") state.mode = "split";
      if (which === "evo" && state.mode === "intent") state.mode = "split";
      if (which === "intent") state.intentCollapsed = false;
      if (which === "evo") state.evoCollapsed = false;
      saveState();
      render();
      notifyOpenChange();
      return;
    }
    // 面板已打开
    var isTargetVisible =
      (which === "intent" && (state.mode === "split" || state.mode === "intent") && !state.intentCollapsed) ||
      (which === "evo" && (state.mode === "split" || state.mode === "evo") && !state.evoCollapsed);
    if (!isTargetVisible) {
      if (which === "intent") {
        if (state.mode === "evo") state.mode = "split";
        state.intentCollapsed = false;
      } else {
        if (state.mode === "intent") state.mode = "split";
        state.evoCollapsed = false;
      }
      saveState();
      render();
      notifyOpenChange();
    } else {
      setOpen(false);
    }
  }

  function setOpen(val, preferredMode) {
    ensureMounted();
    var next = Boolean(val);
    if (next) closeSidePaneIfOpen();
    state.open = next;
    if (preferredMode === "split" || preferredMode === "intent" || preferredMode === "evo") {
      state.mode = preferredMode;
    }
    saveState();
    render();
    notifyOpenChange();
  }

  function render() {
    if (!mounted || !paneEl) return;

    var anyVisible = hasAnySession();
    var showPane = state.open && anyVisible;
    paneEl.classList.toggle("hidden", !showPane);

    // 顶栏胶囊状态
    var ip = pillState.intent;
    intentPillEl.classList.toggle("hidden", !ip.visible);
    intentPillEl.classList.toggle("is-drift", ip.isDrift);
    var intentVisibleInPane = showPane && (state.mode === "split" || state.mode === "intent") && !state.intentCollapsed;
    intentPillEl.classList.toggle("is-active", intentVisibleInPane);
    intentPillEl.setAttribute("aria-expanded", String(intentVisibleInPane));
    var iDot = intentPillEl.querySelector(".si-dot");
    iDot.className = "si-dot " + (ip.isDrift ? "is-warn is-pulse" : "is-ok");
    intentPillEl.querySelector(".si-pill-txt").textContent = ip.label || (ip.isDrift ? "疑似偏航" : "方向一致");
    var iBadge = intentPillEl.querySelector(".si-pill-badge");
    iBadge.classList.toggle("hidden", !ip.isDrift);
    if (ip.badge) iBadge.textContent = ip.badge;

    var ep = pillState.evo;
    evoPillEl.classList.toggle("hidden", !ep.visible);
    evoPillEl.classList.toggle("is-warn", ep.level === "warn");
    var evoVisibleInPane = showPane && (state.mode === "split" || state.mode === "evo") && !state.evoCollapsed;
    evoPillEl.classList.toggle("is-active", evoVisibleInPane);
    evoPillEl.setAttribute("aria-expanded", String(evoVisibleInPane));
    var eDot = evoPillEl.querySelector(".si-dot");
    eDot.className = "si-dot " + (ep.level === "warn" ? "is-warn is-pulse" : (ep.level === "ready" ? "is-ok is-pulse" : "is-ok"));
    evoPillEl.querySelector(".si-pill-txt").textContent = ep.label || "体检正常";
    var eBadge = evoPillEl.querySelector(".si-pill-badge");
    eBadge.classList.toggle("hidden", !ep.readyCount);
    eBadge.textContent = ep.readyCount + " 可合并";

    // 面板内分段按钮
    paneEl.querySelectorAll(".si-seg-btn").forEach(function (b) {
      var active = b.getAttribute("data-mode") === state.mode;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-selected", String(active));
    });

    // 面板内分区可见性与折叠态
    var showIntentSec = ip.visible && (state.mode === "split" || state.mode === "intent");
    var showEvoSec = ep.visible && (state.mode === "split" || state.mode === "evo");
    // 如果某个模块当前无数据（如刚进会话还没意图事件），在 split 下只显示有数据的区
    if (state.mode === "intent" && !ip.visible && ep.visible) {
      showIntentSec = false;
      showEvoSec = true;
    }
    intentSecEl.classList.toggle("hidden", !showIntentSec);
    evoSecEl.classList.toggle("hidden", !showEvoSec);

    var intentCol = state.mode === "split" && state.intentCollapsed;
    var evoCol = state.mode === "split" && state.evoCollapsed;
    intentSecEl.classList.toggle("is-collapsed", intentCol);
    evoSecEl.classList.toggle("is-collapsed", evoCol);
    intentSecEl.querySelector(".si-sec-toggle").setAttribute("aria-expanded", String(!intentCol));
    evoSecEl.querySelector(".si-sec-toggle").setAttribute("aria-expanded", String(!evoCol));

    // 同步分区标题栏状态
    var iSecDot = paneEl.querySelector('[data-sec-dot="intent"]');
    var iSecSid = paneEl.querySelector('[data-sec-sid="intent"]');
    var iSecBadge = paneEl.querySelector('[data-sec-badge="intent"]');
    if (iSecDot) iSecDot.className = "si-sec-dot " + (ip.isDrift ? "is-warn is-pulse" : "is-ok");
    if (iSecSid) iSecSid.textContent = ip.sid ? ip.sid.slice(0, 8) : "";
    if (iSecBadge) {
      iSecBadge.textContent = ip.isDrift ? "疑似偏航" : "方向一致";
      iSecBadge.className = "si-sec-badge " + (ip.isDrift ? "is-warn" : "is-ok");
    }

    var eSecDot = paneEl.querySelector('[data-sec-dot="evo"]');
    var eSecSid = paneEl.querySelector('[data-sec-sid="evo"]');
    var eSecBadge = paneEl.querySelector('[data-sec-badge="evo"]');
    if (eSecDot) eSecDot.className = "si-sec-dot " + (ep.level === "warn" ? "is-warn is-pulse" : "is-ok");
    if (eSecSid) eSecSid.textContent = ep.sid ? ep.sid.slice(0, 8) : "";
    if (eSecBadge) {
      eSecBadge.textContent = ep.label || "体检正常";
      eSecBadge.className = "si-sec-badge " + (ep.level === "warn" ? "is-warn" : "is-ok");
    }
  }

  window.SessionInspector = {
    getMount: function (which) {
      ensureMounted();
      return which === "intent" ? intentMountEl : evoMountEl;
    },
    updateIntentPill: function (info) {
      ensureMounted();
      pillState.intent = Object.assign({}, pillState.intent, info || {});
      render();
    },
    updateEvoPill: function (info) {
      ensureMounted();
      pillState.evo = Object.assign({}, pillState.evo, info || {});
      render();
    },
    open: function (mode) {
      setOpen(true, mode);
    },
    close: function () {
      setOpen(false);
    },
    isOpen: function () {
      return state.open && hasAnySession();
    },
    onOpenChange: function (fn) {
      if (typeof fn === "function") openListeners.push(fn);
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ensureMounted);
  } else {
    ensureMounted();
  }
})();
