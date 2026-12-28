/* 会话整合浮窗 2.0 + 主体会话宽度弹出面板（Session Inspector v2）
 * ===================================================
 * 1. 顶栏状态胶囊（● 方向一致 / ● 体检正常）：独立仪表盘语义，不进右侧 Tab 栏，0 冲突；
 * 2. 整合浮窗 2.0：紧贴顶栏右下方弹出，支持左缘拉伸宽度（≥580px 自动双列并排）、底缘拉伸高度；
 *    默认点击对话空白处自动收起（阅后即走）；点 📌 钉住后常驻且可按住顶栏自由拖动，双击回正；
 * 3. 主体会话阅读列宽度：顶栏微按钮点击弹出调节面板（紧凑/标准/宽屏/铺满 + 连续滑块微调），
 *    不再在正文左右放常驻拖拽条，避免选字、点左侧导航点或拉滚动条时误触。
 */
(function () {
  "use strict";

  var STORE_KEY = "sessionInspectorV2";
  var COL_KEY = "chatColWidthV1";
  var DEFAULT_W = 420;
  var MIN_W = 340;
  var MAX_W = 840;
  var TWO_COL_THRESHOLD = 580;
  var DEFAULT_H = 540;
  var MIN_H = 280;
  var DEFAULT_COL_W = 800;
  var MIN_COL_W = 560;
  var MAX_SLIDER_COL_W = 1440;

  var state = {
    open: false,
    mode: "split", // "split" | "intent" | "evo"
    pinned: false,
    w: DEFAULT_W,
    h: DEFAULT_H,
    pos: null, // { left, top } when pinned & dragged
    intentCollapsed: false,
    evoCollapsed: false,
  };

  var colWidth = DEFAULT_COL_W; // number or "full"

  var pillState = {
    intent: { visible: false, isDrift: false, label: "方向一致", badge: "", sid: "" },
    evo: { visible: false, level: "ok", label: "体检正常", readyCount: 0, sid: "" },
  };

  var mounted = false;
  var pillGroupEl = null;
  var widthBtnEl = null;
  var widthPopEl = null;
  var widthPopOpen = false;
  var widthReadoutEl = null;
  var widthSliderEl = null;
  var intentPillEl = null;
  var evoPillEl = null;
  var popEl = null;
  var popBodyEl = null;
  var intentMountEl = null;
  var evoMountEl = null;
  var intentSecEl = null;
  var evoSecEl = null;
  var hudEl = null;
  var hudTimer = null;
  var openListeners = [];

  function loadState() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        if (saved && typeof saved === "object") {
          state.pinned = Boolean(saved.pinned);
          state.open = state.pinned ? Boolean(saved.open) : false;
          if (saved.mode === "split" || saved.mode === "intent" || saved.mode === "evo") {
            state.mode = saved.mode;
          }
          if (typeof saved.w === "number" && saved.w >= MIN_W && saved.w <= MAX_W) state.w = Math.round(saved.w);
          if (typeof saved.h === "number" && saved.h >= MIN_H) state.h = Math.round(saved.h);
          if (saved.pos && typeof saved.pos.left === "number" && typeof saved.pos.top === "number") {
            state.pos = { left: Math.round(saved.pos.left), top: Math.round(saved.pos.top) };
          }
          state.intentCollapsed = Boolean(saved.intentCollapsed);
          state.evoCollapsed = Boolean(saved.evoCollapsed);
        }
      }
    } catch (_) {}

    try {
      var colRaw = localStorage.getItem(COL_KEY);
      if (colRaw === "full") colWidth = "full";
      else if (colRaw) {
        var n = Number(colRaw);
        if (Number.isFinite(n) && n >= MIN_COL_W && n <= 2400) colWidth = Math.round(n);
      }
    } catch (_) {}
  }

  function saveState() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (_) {}
  }

  function saveColWidth() {
    try { localStorage.setItem(COL_KEY, String(colWidth)); } catch (_) {}
  }

  function showHud(text) {
    if (!hudEl) return;
    hudEl.textContent = text;
    hudEl.classList.add("show");
    clearTimeout(hudTimer);
    hudTimer = setTimeout(function () { hudEl.classList.remove("show"); }, 950);
  }

  function hasAnySession() {
    return pillState.intent.visible || pillState.evo.visible;
  }

  function notifyOpenChange() {
    var isOpen = state.open && hasAnySession();
    openListeners.forEach(function (fn) {
      try { fn(isOpen, state.mode); } catch (_) {}
    });
  }

  // ---- 主体会话阅读列宽度控制（方案 A：顶栏弹出面板，零误触） ----
  function getColPresetLabel(w) {
    if (w === "full") return "铺满";
    if (w <= 720) return "紧凑";
    if (w >= 980) return "宽屏";
    return "标准";
  }

  function applyColWidth() {
    var val = colWidth === "full" ? "100%" : colWidth + "px";
    var label = getColPresetLabel(colWidth);
    var readout = colWidth === "full" ? "铺满 100%" : colWidth + "px";
    document.documentElement.style.setProperty("--col-w", val);
    if (widthBtnEl) {
      widthBtnEl.setAttribute("data-preset", label);
      widthBtnEl.title = "阅读列宽度：" + readout + "（点击调节）";
      var txtEl = widthBtnEl.querySelector(".si-width-label");
      if (txtEl) txtEl.textContent = label;
    }
    if (widthReadoutEl) widthReadoutEl.textContent = readout;
    if (widthSliderEl) {
      var sliderVal = colWidth === "full" ? MAX_SLIDER_COL_W : Math.min(MAX_SLIDER_COL_W, Math.max(MIN_COL_W, colWidth));
      widthSliderEl.value = String(sliderVal);
    }
    if (widthPopEl) {
      widthPopEl.querySelectorAll(".si-w-preset").forEach(function (btn) {
        var preset = btn.getAttribute("data-preset");
        var active = preset === "full" ? colWidth === "full" : String(colWidth) === preset;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
      });
      var hintEl = widthPopEl.querySelector("#si-w-narrow-hint");
      var mainEl = document.querySelector("main.main");
      if (hintEl && mainEl) {
        var avail = Math.round(mainEl.clientWidth);
        var exceeds = colWidth !== "full" && avail > 0 && avail < colWidth + 24;
        hintEl.classList.toggle("hidden", !exceeds);
        if (exceeds) {
          hintEl.textContent = "当前主区宽 " + avail + "px，已自动铺满；收起侧栏后将按 " + colWidth + "px 展开。";
        }
      }
    }
  }

  function positionWidthPop() {
    if (!widthPopEl || !widthBtnEl || !widthPopOpen) return;
    var r = widthBtnEl.getBoundingClientRect();
    var popW = widthPopEl.offsetWidth || 268;
    var left = Math.round(r.right - popW);
    left = Math.max(12, Math.min(window.innerWidth - popW - 12, left));
    var top = Math.round(r.bottom + 8);
    widthPopEl.style.left = left + "px";
    widthPopEl.style.top = top + "px";
  }

  function setWidthPopOpen(open) {
    widthPopOpen = Boolean(open);
    if (widthPopEl) widthPopEl.classList.toggle("hidden", !widthPopOpen);
    if (widthBtnEl) {
      widthBtnEl.classList.toggle("is-active", widthPopOpen);
      widthBtnEl.setAttribute("aria-expanded", widthPopOpen ? "true" : "false");
    }
    if (widthPopOpen) {
      if (state.open && !state.pinned) setOpen(false);
      positionWidthPop();
    }
  }

  function setColWidthValue(next, persist) {
    if (next === "full") colWidth = "full";
    else {
      var n = Math.round(Number(next));
      if (!Number.isFinite(n)) return;
      colWidth = Math.max(MIN_COL_W, Math.min(2400, n));
    }
    applyColWidth();
    if (persist) saveColWidth();
  }

  // ---- 整合浮窗 2.0 定位 ----
  function clampPopW(w) {
    var maxAllowed = Math.min(MAX_W, Math.max(MIN_W, window.innerWidth - 28));
    return Math.max(MIN_W, Math.min(maxAllowed, Math.round(w)));
  }

  function clampPopH(h) {
    var maxAllowed = Math.max(MIN_H, window.innerHeight - 88);
    return Math.max(MIN_H, Math.min(maxAllowed, Math.round(h)));
  }

  function positionPopover() {
    if (!popEl) return;
    var w = clampPopW(state.w);
    var h = clampPopH(state.h);
    popEl.style.width = w + "px";
    popEl.style.maxHeight = h + "px";
    popEl.style.height = h + "px";

    if (state.pinned && state.pos) {
      var left = Math.max(10, Math.min(window.innerWidth - w - 10, state.pos.left));
      var top = Math.max(54, Math.min(window.innerHeight - 120, state.pos.top));
      popEl.style.left = left + "px";
      popEl.style.top = top + "px";
      popEl.style.right = "auto";
      return;
    }

    var anchorRect = pillGroupEl ? pillGroupEl.getBoundingClientRect() : null;
    var topPos = anchorRect && anchorRect.bottom > 0 ? Math.round(anchorRect.bottom + 8) : 58;
    var rightPos = anchorRect && anchorRect.right > 0
      ? Math.max(12, Math.round(window.innerWidth - anchorRect.right))
      : 16;
    if (window.innerWidth - rightPos - w < 12) {
      rightPos = Math.max(12, window.innerWidth - w - 12);
    }
    popEl.style.top = Math.min(topPos, Math.max(54, window.innerHeight - h - 12)) + "px";
    popEl.style.right = rightPos + "px";
    popEl.style.left = "auto";
  }

  function ensureMounted() {
    if (mounted) return;
    var topBar = document.querySelector(".top-bar");
    var main = document.querySelector("main.main");
    if (!topBar || !main) return;
    mounted = true;
    loadState();

    // 1. 顶栏：主体宽度切换微按钮 + 仪表盘状态胶囊组
    pillGroupEl = document.createElement("div");
    pillGroupEl.id = "session-inspector-pills";
    pillGroupEl.className = "si-pill-group";

    widthBtnEl = document.createElement("button");
    widthBtnEl.id = "chat-width-btn";
    widthBtnEl.type = "button";
    widthBtnEl.className = "git-chip si-width-btn";
    widthBtnEl.setAttribute("aria-label", "调节主体阅读列宽度");
    widthBtnEl.setAttribute("aria-haspopup", "dialog");
    widthBtnEl.setAttribute("aria-expanded", "false");
    widthBtnEl.innerHTML =
      '<span class="git-chip-icon"><svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m7 8-4 4 4 4"/><path d="m17 8 4 4-4 4"/><path d="M3 12h18"/></svg></span>' +
      '<span class="si-width-label chip-label">标准</span>';

    intentPillEl = document.createElement("button");
    intentPillEl.id = "inspector-intent-pill";
    intentPillEl.type = "button";
    intentPillEl.className = "git-chip si-pill si-pill-intent hidden";
    intentPillEl.title = "点击展开/收起意图守卫浮窗";
    intentPillEl.innerHTML =
      '<span class="si-dot is-ok"></span>' +
      '<span class="si-pill-txt">方向一致</span>' +
      '<span class="si-pill-badge is-warn hidden">偏航</span>';

    evoPillEl = document.createElement("button");
    evoPillEl.id = "inspector-evo-pill";
    evoPillEl.type = "button";
    evoPillEl.className = "git-chip si-pill si-pill-evo hidden";
    evoPillEl.title = "点击展开/收起本会话体检浮窗";
    evoPillEl.innerHTML =
      '<span class="si-dot is-ok"></span>' +
      '<span class="si-pill-txt">体检正常</span>' +
      '<span class="si-pill-badge is-ready hidden"></span>';

    pillGroupEl.appendChild(widthBtnEl);
    pillGroupEl.appendChild(intentPillEl);
    pillGroupEl.appendChild(evoPillEl);

    var sideToggle = document.getElementById("side-toggle");
    if (sideToggle && sideToggle.parentNode === topBar) {
      topBar.insertBefore(pillGroupEl, sideToggle);
    } else {
      topBar.appendChild(pillGroupEl);
    }

    // 2. 阅读列宽度弹出面板（挂在 body，避免被顶栏裁剪）
    widthPopEl = document.createElement("div");
    widthPopEl.id = "chat-width-pop";
    widthPopEl.className = "si-width-pop hidden";
    widthPopEl.setAttribute("role", "dialog");
    widthPopEl.setAttribute("aria-label", "阅读列宽度调节");
    widthPopEl.innerHTML =
      '<div class="si-w-head">' +
        '<span class="si-w-title">阅读列宽度</span>' +
        '<span class="si-w-readout mono" id="si-w-readout">800px</span>' +
      '</div>' +
      '<div class="si-w-seg" role="group" aria-label="预设宽度">' +
        '<button type="button" class="si-w-preset" data-preset="700">紧凑</button>' +
        '<button type="button" class="si-w-preset" data-preset="800">标准</button>' +
        '<button type="button" class="si-w-preset" data-preset="1040">宽屏</button>' +
        '<button type="button" class="si-w-preset" data-preset="full">铺满</button>' +
      '</div>' +
      '<div class="si-w-slider-wrap">' +
        '<div class="si-w-slider-meta">' +
          '<span>微调</span>' +
          '<button type="button" class="si-w-reset" id="si-w-reset">恢复默认</button>' +
        '</div>' +
        '<input type="range" class="si-w-slider" id="si-w-slider" min="' + MIN_COL_W + '" max="' + MAX_SLIDER_COL_W + '" step="20" value="' + DEFAULT_COL_W + '" aria-label="阅读列像素宽度">' +
      '</div>' +
      '<div class="si-w-narrow-hint hidden" id="si-w-narrow-hint"></div>';
    document.body.appendChild(widthPopEl);
    widthReadoutEl = widthPopEl.querySelector("#si-w-readout");
    widthSliderEl = widthPopEl.querySelector("#si-w-slider");

    // 3. 实时尺寸指示 HUD
    hudEl = document.createElement("div");
    hudEl.id = "si-size-hud";
    hudEl.className = "si-size-hud mono";
    document.body.appendChild(hudEl);

    // 4. 整合浮窗 2.0（独立挂在 body，与右侧 #side-pane 彻底零冲突）
    popEl = document.createElement("section");
    popEl.id = "session-inspector";
    popEl.className = "si-popover hidden";
    popEl.setAttribute("aria-label", "会话实时监控浮窗");
    popEl.innerHTML =
      '<div class="si-pop-resizer-l" title="向左拖动拉伸浮窗宽度（≥580px 自动双列并排）"></div>' +
      '<div class="si-pop-resizer-b" title="向下拖动调整浮窗高度"></div>' +
      '<div class="pop-edge pop-edge-corner-bl" title="拖动左下角调整大小（双击恢复默认）"></div>' +
      '<div class="pop-edge pop-edge-corner-br" title="拖动右下角调整大小（双击恢复默认）"></div>' +
      '<header class="si-head">' +
        '<div class="si-head-l">' +
          '<div class="si-seg" role="tablist" aria-label="监控视图">' +
            '<button type="button" class="si-seg-btn" data-mode="split" role="tab">同屏</button>' +
            '<button type="button" class="si-seg-btn" data-mode="intent" role="tab">意图</button>' +
            '<button type="button" class="si-seg-btn" data-mode="evo" role="tab">体检</button>' +
          '</div>' +
          '<span class="si-layout-hint mono"></span>' +
        '</div>' +
        '<div class="si-head-r">' +
          '<button type="button" class="si-pin-btn" title="钉住后点空白不自动收起，且可拖动顶栏摆放">' +
            '<svg class="si-pin-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>' +
            '<span class="si-pin-txt">钉住</span>' +
          '</button>' +
          '<button type="button" class="si-close float-twin-icon-btn" title="收起浮窗" aria-label="收起监控浮窗">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
          '</button>' +
        '</div>' +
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
      '</div>' +
      '<footer class="si-pop-foot">' +
        '<span class="si-pop-tip"></span>' +
        '<span class="mono">Esc 收起</span>' +
      '</footer>';

    document.body.appendChild(popEl);

    popBodyEl = popEl.querySelector(".si-body");
    intentSecEl = popEl.querySelector("#si-section-intent");
    evoSecEl = popEl.querySelector("#si-section-evo");
    intentMountEl = popEl.querySelector("#si-mount-intent");
    evoMountEl = popEl.querySelector("#si-mount-evo");

    // 5. 事件绑定
    widthBtnEl.addEventListener("click", function (e) {
      e.stopPropagation();
      setWidthPopOpen(!widthPopOpen);
    });
    widthPopEl.querySelectorAll(".si-w-preset").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var preset = btn.getAttribute("data-preset");
        setColWidthValue(preset === "full" ? "full" : Number(preset), true);
      });
    });
    widthSliderEl.addEventListener("input", function () {
      var v = Number(widthSliderEl.value);
      setColWidthValue(v >= MAX_SLIDER_COL_W ? "full" : v, false);
    });
    widthSliderEl.addEventListener("change", function () {
      saveColWidth();
    });
    widthPopEl.querySelector("#si-w-reset").addEventListener("click", function () {
      setColWidthValue(DEFAULT_COL_W, true);
    });
    intentPillEl.addEventListener("click", function () {
      if (widthPopOpen) setWidthPopOpen(false);
      toggleFromPill("intent");
    });
    evoPillEl.addEventListener("click", function () {
      if (widthPopOpen) setWidthPopOpen(false);
      toggleFromPill("evo");
    });
    popEl.querySelector(".si-close").addEventListener("click", function () { setOpen(false); });

    popEl.querySelector(".si-pin-btn").addEventListener("click", function () {
      state.pinned = !state.pinned;
      if (!state.pinned) state.pos = null;
      saveState();
      render();
      showHud(state.pinned ? "已钉住：可拖动顶栏自由摆放" : "已取消钉住：点对话空白自动收起");
    });

    popEl.querySelectorAll(".si-seg-btn").forEach(function (btn) {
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

    popEl.querySelectorAll(".si-sec-toggle").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var which = btn.getAttribute("data-toggle");
        if (which === "intent") state.intentCollapsed = !state.intentCollapsed;
        if (which === "evo") state.evoCollapsed = !state.evoCollapsed;
        saveState();
        render();
      });
    });

    // 左缘拖拽拉伸宽度（≥580px 自动切左右双列）
    var resizerL = popEl.querySelector(".si-pop-resizer-l");
    resizerL.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      resizerL.classList.add("is-active");
      document.body.classList.add("spane-resizing");
      var startX = e.clientX;
      var startW = popEl.getBoundingClientRect().width;
      var startLeft = popEl.getBoundingClientRect().left;
      function onMove(ev) {
        var nextW = clampPopW(startW + (startX - ev.clientX));
        if (state.pinned && state.pos) {
          state.pos.left = Math.max(10, Math.round(startLeft - (nextW - startW)));
        }
        state.w = nextW;
        render();
        var twoCol = state.mode === "split" && nextW >= TWO_COL_THRESHOLD;
        showHud("浮窗宽度 " + nextW + "px" + (twoCol ? "（双列并排）" : ""));
      }
      function onUp() {
        resizerL.classList.remove("is-active");
        document.body.classList.remove("spane-resizing");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        saveState();
      }
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });

    // 底缘拖拽拉伸高度
    var resizerB = popEl.querySelector(".si-pop-resizer-b");
    resizerB.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      document.body.classList.add("spane-resizing");
      var startY = e.clientY;
      var startH = popEl.getBoundingClientRect().height;
      function onMove(ev) {
        state.h = clampPopH(startH + (ev.clientY - startY));
        positionPopover();
      }
      function onUp() {
        document.body.classList.remove("spane-resizing");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        saveState();
      }
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });

    // 左下角 / 右下角斜向拖拽同时缩放宽高（双击恢复默认）
    function bindSiCorner(sel, isLeft) {
      var el = popEl.querySelector(sel);
      if (!el) return;
      el.addEventListener("pointerdown", function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        document.body.classList.add("spane-resizing");
        var startX = e.clientX, startY = e.clientY;
        var rect = popEl.getBoundingClientRect();
        function onMove(ev) {
          var dx = ev.clientX - startX;
          var dy = ev.clientY - startY;
          var nextW = clampPopW(isLeft ? rect.width - dx : rect.width + dx);
          if (isLeft && state.pinned && state.pos) {
            state.pos.left = Math.max(10, Math.round(rect.right - nextW));
          }
          state.w = nextW;
          state.h = clampPopH(rect.height + dy);
          render();
          showHud("浮窗 " + state.w + " × " + state.h);
        }
        function onUp() {
          document.body.classList.remove("spane-resizing");
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          saveState();
        }
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      });
      el.addEventListener("dblclick", function (e) {
        e.stopPropagation();
        state.w = DEFAULT_W;
        state.h = DEFAULT_H;
        saveState();
        render();
        showHud("浮窗已恢复默认尺寸");
      });
    }
    bindSiCorner(".pop-edge-corner-bl", true);
    bindSiCorner(".pop-edge-corner-br", false);

    // 钉住后可拖动顶栏摆放，双击回正
    var headEl = popEl.querySelector(".si-head");
    headEl.addEventListener("pointerdown", function (e) {
      if (!state.pinned || e.button !== 0 || e.target.closest("button")) return;
      e.preventDefault();
      var r = popEl.getBoundingClientRect();
      var sx = e.clientX, sy = e.clientY;
      var origL = r.left, origT = r.top;
      popEl.classList.add("is-dragging");
      function onMove(ev) {
        var w = popEl.offsetWidth || state.w;
        state.pos = {
          left: Math.round(Math.max(10, Math.min(window.innerWidth - w - 10, origL + ev.clientX - sx))),
          top: Math.round(Math.max(54, Math.min(window.innerHeight - 120, origT + ev.clientY - sy))),
        };
        positionPopover();
      }
      function onUp() {
        popEl.classList.remove("is-dragging");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        saveState();
      }
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
    headEl.addEventListener("dblclick", function (e) {
      if (!state.pinned || e.target.closest("button")) return;
      state.pos = null;
      saveState();
      positionPopover();
      showHud("浮窗已回正到顶栏右下方");
    });

    // 未钉住时：点击页面空白自动收起（元素吸管或自进化弹窗开启时不误收）
    document.addEventListener("pointerdown", function (e) {
      if (widthPopOpen && !e.target.closest("#chat-width-pop") && !e.target.closest("#chat-width-btn")) {
        setWidthPopOpen(false);
      }
      if (!state.open || state.pinned) return;
      if (document.body.classList.contains("evo-picking-el")) return;
      if (e.target.closest("#session-inspector") || e.target.closest("#session-inspector-pills")) return;
      if (e.target.closest("#evo-studio-modal") || e.target.closest("#evo-lightbox") || e.target.closest("#evo-guard-modal")) return;
      setOpen(false);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      if (widthPopOpen) {
        setWidthPopOpen(false);
        return;
      }
      if (!state.open) return;
      if (document.body.classList.contains("evo-picking-el")) return;
      var studio = document.getElementById("evo-studio-modal");
      var lightbox = document.getElementById("evo-lightbox");
      if ((studio && !studio.classList.contains("hidden")) || (lightbox && !lightbox.classList.contains("hidden"))) return;
      setOpen(false);
    });

    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(function () {
        if (widthPopOpen) positionWidthPop();
        if (state.open) positionPopover();
      }).observe(main);
    }
    window.addEventListener("resize", function () {
      if (widthPopOpen) positionWidthPop();
      if (state.open) positionPopover();
    });

    applyColWidth();
    render();
  }

  function toggleFromPill(which) {
    ensureMounted();
    if (!state.open) {
      state.open = true;
      if (which === "intent" && state.mode === "evo") state.mode = "split";
      if (which === "evo" && state.mode === "intent") state.mode = "split";
      if (which === "intent") state.intentCollapsed = false;
      if (which === "evo") state.evoCollapsed = false;
      saveState();
      render();
      notifyOpenChange();
      return;
    }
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
    state.open = Boolean(val);
    if (preferredMode === "split" || preferredMode === "intent" || preferredMode === "evo") {
      state.mode = preferredMode;
    }
    saveState();
    render();
    notifyOpenChange();
  }

  function render() {
    if (!mounted || !popEl) return;

    var anyVisible = hasAnySession();
    var showPop = state.open && anyVisible;
    popEl.classList.toggle("hidden", !showPop);
    popEl.classList.toggle("is-pinned", state.pinned);

    // 顶栏胶囊状态
    var ip = pillState.intent;
    intentPillEl.classList.toggle("hidden", !ip.visible);
    intentPillEl.classList.toggle("is-drift", ip.isDrift);
    var intentActive = showPop && (state.mode === "split" || state.mode === "intent") && !state.intentCollapsed;
    intentPillEl.classList.toggle("is-active", intentActive);
    intentPillEl.setAttribute("aria-expanded", String(intentActive));
    intentPillEl.querySelector(".si-dot").className = "si-dot " + (ip.isDrift ? "is-warn is-pulse" : "is-ok");
    intentPillEl.querySelector(".si-pill-txt").textContent = ip.label || (ip.isDrift ? "疑似偏航" : "方向一致");
    var iBadge = intentPillEl.querySelector(".si-pill-badge");
    iBadge.classList.toggle("hidden", !ip.isDrift);
    if (ip.badge) iBadge.textContent = ip.badge;

    var ep = pillState.evo;
    evoPillEl.classList.toggle("hidden", !ep.visible);
    evoPillEl.classList.toggle("is-warn", ep.level === "warn");
    var evoActive = showPop && (state.mode === "split" || state.mode === "evo") && !state.evoCollapsed;
    evoPillEl.classList.toggle("is-active", evoActive);
    evoPillEl.setAttribute("aria-expanded", String(evoActive));
    evoPillEl.querySelector(".si-dot").className = "si-dot " + (ep.level === "warn" ? "is-warn is-pulse" : (ep.level === "ready" ? "is-ok is-pulse" : "is-ok"));
    evoPillEl.querySelector(".si-pill-txt").textContent = ep.label || "体检正常";
    var eBadge = evoPillEl.querySelector(".si-pill-badge");
    eBadge.classList.toggle("hidden", !ep.readyCount);
    eBadge.textContent = ep.readyCount + " 可合并";

    // 分段切换 + 钉住态
    popEl.querySelectorAll(".si-seg-btn").forEach(function (b) {
      var active = b.getAttribute("data-mode") === state.mode;
      b.classList.toggle("is-active", active);
      b.setAttribute("aria-selected", String(active));
    });
    var pinBtn = popEl.querySelector(".si-pin-btn");
    pinBtn.classList.toggle("is-active", state.pinned);
    popEl.querySelector(".si-pin-txt").textContent = state.pinned ? "已钉住" : "钉住";
    popEl.querySelector(".si-pop-tip").textContent = state.pinned
      ? "已钉住：可按住顶栏拖动 · 双击顶栏回正"
      : "点对话空白自动收起 · 向左拉宽可双列并排";

    // 分区显隐与宽态双列
    var showIntentSec = ip.visible && (state.mode === "split" || state.mode === "intent");
    var showEvoSec = ep.visible && (state.mode === "split" || state.mode === "evo");
    if (state.mode === "intent" && !ip.visible && ep.visible) {
      showIntentSec = false;
      showEvoSec = true;
    }
    intentSecEl.classList.toggle("hidden", !showIntentSec);
    evoSecEl.classList.toggle("hidden", !showEvoSec);

    var isTwoCol = showIntentSec && showEvoSec && state.w >= TWO_COL_THRESHOLD;
    popBodyEl.classList.toggle("is-two-col", isTwoCol);
    var hintEl = popEl.querySelector(".si-layout-hint");
    hintEl.classList.toggle("hidden", state.w < 410);
    hintEl.textContent =
      state.w + "px · " + (isTwoCol ? "双列并排" : (showIntentSec && showEvoSec ? "上下同屏" : "单栏"));

    var intentCol = !isTwoCol && state.mode === "split" && state.intentCollapsed;
    var evoCol = !isTwoCol && state.mode === "split" && state.evoCollapsed;
    intentSecEl.classList.toggle("is-collapsed", intentCol);
    evoSecEl.classList.toggle("is-collapsed", evoCol);
    intentSecEl.querySelector(".si-sec-toggle").setAttribute("aria-expanded", String(!intentCol));
    evoSecEl.querySelector(".si-sec-toggle").setAttribute("aria-expanded", String(!evoCol));

    var iSecDot = popEl.querySelector('[data-sec-dot="intent"]');
    var iSecSid = popEl.querySelector('[data-sec-sid="intent"]');
    var iSecBadge = popEl.querySelector('[data-sec-badge="intent"]');
    if (iSecDot) iSecDot.className = "si-sec-dot " + (ip.isDrift ? "is-warn is-pulse" : "is-ok");
    if (iSecSid) iSecSid.textContent = ip.sid ? ip.sid.slice(0, 8) : "";
    if (iSecBadge) {
      iSecBadge.textContent = ip.isDrift ? "疑似偏航" : "方向一致";
      iSecBadge.className = "si-sec-badge " + (ip.isDrift ? "is-warn" : "is-ok");
    }

    var eSecDot = popEl.querySelector('[data-sec-dot="evo"]');
    var eSecSid = popEl.querySelector('[data-sec-sid="evo"]');
    var eSecBadge = popEl.querySelector('[data-sec-badge="evo"]');
    if (eSecDot) eSecDot.className = "si-sec-dot " + (ep.level === "warn" ? "is-warn is-pulse" : "is-ok");
    if (eSecSid) eSecSid.textContent = ep.sid ? ep.sid.slice(0, 8) : "";
    if (eSecBadge) {
      eSecBadge.textContent = ep.label || "体检正常";
      eSecBadge.className = "si-sec-badge " + (ep.level === "warn" ? "is-warn" : "is-ok");
    }

    if (showPop) positionPopover();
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
    open: function (mode) { setOpen(true, mode); },
    close: function () { setOpen(false); },
    isOpen: function () { return state.open && hasAnySession(); },
    onOpenChange: function (fn) { if (typeof fn === "function") openListeners.push(fn); },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ensureMounted);
  } else {
    ensureMounted();
  }
})();
