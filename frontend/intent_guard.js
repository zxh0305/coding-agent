/* 会话意图识别与偏航监测浮窗（Intent & Drift Guard）
 * ===================================================
 * 严格按 session_id 隔离：每个会话独立维护意图摘要、当前动作、偏航态与忽略标记，
 * 切换会话瞬间切换对应浮窗状态，绝不跨会话串扰。
 * 布局礼让：主区宽 >= 1120px 且右侧 Side Pane 未打开时展开在右侧留白；
 * 窄屏或 Side Pane 打开时自动收起为右上角紧凑状态胶囊（偏航态亮黄呼吸）。
 */
(function () {
  "use strict";

  var STORAGE_COLLAPSED_KEY = "intentGuardCollapsedV1";
  var STORAGE_DISMISSED_KEY = "intentGuardDismissedV1";
  var STORAGE_POS_KEY = "intentGuardPosV1";
  var MAX_PERSISTED_SESSIONS = 120;

  function readStorageMap(storage, key) {
    var out = new Map();
    if (!storage) return out;
    try {
      var raw = storage.getItem(key);
      if (!raw) return out;
      var obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        Object.keys(obj).forEach(function (k) { out.set(k, obj[k]); });
      }
    } catch (_) {}
    return out;
  }

  function writeStorageMap(storage, key, map) {
    if (!storage) return;
    try {
      var entries = Array.from(map.entries());
      if (entries.length > MAX_PERSISTED_SESSIONS) {
        entries = entries.slice(entries.length - MAX_PERSISTED_SESSIONS);
      }
      var obj = {};
      entries.forEach(function (pair) { obj[pair[0]] = pair[1]; });
      storage.setItem(key, JSON.stringify(obj));
    } catch (_) {}
  }

  function createIntentGuardStore(storage) {
    var storeStorage = storage || (typeof localStorage !== "undefined" ? localStorage : null);
    var bySession = new Map();     // sid -> intent_status object
    var dismissed = readStorageMap(storeStorage, STORAGE_DISMISSED_KEY);  // sid -> drift_reason
    var collapsed = readStorageMap(storeStorage, STORAGE_COLLAPSED_KEY);  // sid -> boolean
    var activeSid = null;

    function setSession(sid, initialState) {
      activeSid = sid || null;
      if (activeSid && initialState && typeof initialState === "object") {
        bySession.set(activeSid, Object.assign({}, initialState, { session_id: activeSid }));
      }
      return getActiveState();
    }

    function onEvent(evt) {
      if (!evt || typeof evt !== "object") return null;
      var sid = evt.session_id || activeSid;
      if (!sid) return null;
      var prev = bySession.get(sid) || {};
      var next = Object.assign({}, prev, evt, { session_id: sid });
      // 如果偏航原因变了或恢复对齐，清除该会话旧的忽略标记
      if (next.status !== "drift" || next.drift_reason !== dismissed.get(sid)) {
        if (next.status !== "drift" && dismissed.has(sid)) {
          dismissed.delete(sid);
          writeStorageMap(storeStorage, STORAGE_DISMISSED_KEY, dismissed);
        }
      }
      bySession.set(sid, next);
      return sid === activeSid ? getActiveState() : null;
    }

    function dismissActive() {
      if (!activeSid) return null;
      var st = bySession.get(activeSid);
      if (st && st.drift_reason) {
        dismissed.set(activeSid, st.drift_reason);
        writeStorageMap(storeStorage, STORAGE_DISMISSED_KEY, dismissed);
      }
      return getActiveState();
    }

    function setCollapsed(val) {
      if (!activeSid) return;
      collapsed.set(activeSid, Boolean(val));
      writeStorageMap(storeStorage, STORAGE_COLLAPSED_KEY, collapsed);
    }

    function getCollapsed() {
      if (!activeSid || !collapsed.has(activeSid)) return null;
      return Boolean(collapsed.get(activeSid));
    }

    function getActiveState() {
      if (!activeSid) return null;
      var st = bySession.get(activeSid);
      if (!st) return null;
      // 回合结束后不再持续偏航提醒（running === false 时静默归位，不再弹橙色告警）
      var isRunning = st.running !== false;
      var isDrift = isRunning && st.status === "drift" && dismissed.get(activeSid) !== st.drift_reason;
      return Object.assign({}, st, {
        effectiveStatus: isDrift ? "drift" : "aligned",
        userCollapsed: getCollapsed(),
      });
    }

    return {
      setSession: setSession,
      onEvent: onEvent,
      dismissActive: dismissActive,
      setCollapsed: setCollapsed,
      getCollapsed: getCollapsed,
      getActiveState: getActiveState,
      getActiveSid: function () { return activeSid; },
    };
  }

  if (typeof module === "object" && module.exports) {
    module.exports = { createIntentGuardStore: createIntentGuardStore };
    return;
  }

  var store = createIntentGuardStore();
  var steerHandler = null;
  var autoCompact = false;
  var slotEl = null;
  var cardEl = null;
  var pillEl = null;
  var savedPos = null;
  var suppressPillClickUntil = 0;

  function loadSavedPos() {
    try {
      var raw = localStorage.getItem(STORAGE_POS_KEY);
      if (!raw) return null;
      var p = JSON.parse(raw);
      if (!p || typeof p.top !== "number") return null;
      if (p.side === "right" && typeof p.right === "number") return p;
      if (p.side === "left" && typeof p.left === "number") return p;
      if (typeof p.left === "number") return { side: "left", left: p.left, top: p.top };
    } catch (_) {}
    return null;
  }

  function persistPos(pos) {
    savedPos = pos;
    try {
      if (!pos) localStorage.removeItem(STORAGE_POS_KEY);
      else localStorage.setItem(STORAGE_POS_KEY, JSON.stringify(pos));
    } catch (_) {}
  }

  function applySlotPos(main, pos) {
    if (!slotEl || !main) return;
    if (!pos) {
      slotEl.style.left = "";
      slotEl.style.top = "";
      slotEl.style.right = "";
      return;
    }
    var w = slotEl.offsetWidth || 244;
    var h = slotEl.offsetHeight || 40;
    var maxH = Math.max(8, main.clientWidth - w - 8);
    var maxT = Math.max(56, main.clientHeight - h - 12);
    var top = Math.max(56, Math.min(maxT, Math.round(pos.top)));
    slotEl.style.top = top + "px";
    if (pos.side === "right" && typeof pos.right === "number") {
      var right = Math.max(8, Math.min(maxH, Math.round(pos.right)));
      slotEl.style.right = right + "px";
      slotEl.style.left = "auto";
    } else {
      var left = Math.max(8, Math.min(maxH, Math.round(pos.left || 0)));
      slotEl.style.left = left + "px";
      slotEl.style.right = "auto";
    }
  }

  function bindSlotDrag(main, handleEl, isPill) {
    handleEl.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      if (e.target.closest("button:not(.intent-pill)")) return;
      var startX = e.clientX;
      var startY = e.clientY;
      var mainRect = main.getBoundingClientRect();
      var slotRect = slotEl.getBoundingClientRect();
      var origLeft = slotRect.left - mainRect.left;
      var origTop = slotRect.top - mainRect.top;
      var moved = false;
      var lastPos = null;

      function onMove(ev) {
        var dx = ev.clientX - startX;
        var dy = ev.clientY - startY;
        if (!moved) {
          if (Math.hypot(dx, dy) < 5) return;
          moved = true;
          slotEl.classList.add("is-dragging");
        }
        ev.preventDefault();
        lastPos = { side: "left", left: origLeft + dx, top: origTop + dy };
        applySlotPos(main, lastPos);
      }

      function onUp() {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        slotEl.classList.remove("is-dragging");
        if (moved && lastPos) {
          if (isPill) suppressPillClickUntil = Date.now() + 220;
          var r = slotEl.getBoundingClientRect();
          var mr = main.getBoundingClientRect();
          var centerX = (r.left + r.right) / 2 - mr.left;
          var topVal = Math.round(r.top - mr.top);
          // 右半屏按右边距锚定，左半屏按左边距锚定：这样宽卡片收起成窄胶囊时
          // 会稳稳贴在原侧边缘，不会从右侧向左跳到正文中间。
          var anchored = centerX >= mr.width / 2
            ? { side: "right", right: Math.max(8, Math.round(mr.right - r.right)), top: topVal }
            : { side: "left", left: Math.max(8, Math.round(r.left - mr.left)), top: topVal };
          persistPos(anchored);
          applySlotPos(main, anchored);
        }
      }

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  }

  function ensureMounted() {
    if (slotEl) return;
    var main = document.querySelector("main.main");
    if (!main) return;

    slotEl = document.createElement("div");
    slotEl.id = "intent-guard-slot";
    slotEl.className = "intent-guard-slot hidden";
    slotEl.innerHTML =
      '<aside class="intent-card" aria-label="会话意图与偏航监测">' +
        '<div class="intent-head">' +
          '<div class="intent-head-left">' +
            '<span class="intent-dot"></span>' +
            '<span class="intent-title">方向一致</span>' +
          '</div>' +
          '<button type="button" class="intent-close" title="收起为胶囊" aria-label="收起">✕</button>' +
        '</div>' +
        '<div class="intent-body">' +
          '<div class="intent-sec">' +
            '<div class="intent-k">用户意图</div>' +
            '<div class="intent-goal"></div>' +
            '<div class="intent-tags"></div>' +
          '</div>' +
          '<div class="intent-sec intent-sec-sep">' +
            '<div class="intent-k">智能体当前动作</div>' +
            '<div class="intent-action"></div>' +
          '</div>' +
          '<div class="intent-drift hidden">' +
            '<div class="intent-drift-title">检测到方向偏差</div>' +
            '<div class="intent-drift-reason"></div>' +
            '<div class="intent-drift-acts">' +
              '<button type="button" class="intent-steer-btn">一键纠偏</button>' +
              '<button type="button" class="intent-ignore-btn">忽略</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</aside>' +
      '<button type="button" class="intent-pill hidden" title="展开意图监测浮窗">' +
        '<span class="intent-dot"></span>' +
        '<span class="intent-pill-txt">方向一致</span>' +
      '</button>';

    main.appendChild(slotEl);
    cardEl = slotEl.querySelector(".intent-card");
    pillEl = slotEl.querySelector(".intent-pill");

    slotEl.querySelector(".intent-close").addEventListener("click", function () {
      store.setCollapsed(true);
      render();
    });
    pillEl.addEventListener("click", function () {
      if (Date.now() < suppressPillClickUntil) return;
      store.setCollapsed(false);
      render();
    });
    var headEl = slotEl.querySelector(".intent-head");
    headEl.title = "按住拖动位置；双击复位到右上角";
    bindSlotDrag(main, headEl, false);
    bindSlotDrag(main, pillEl, true);
    headEl.addEventListener("dblclick", function (e) {
      if (e.target.closest("button")) return;
      persistPos(null);
      applySlotPos(main, null);
    });
    savedPos = loadSavedPos();
    slotEl.querySelector(".intent-ignore-btn").addEventListener("click", function () {
      store.dismissActive();
      render();
    });
    slotEl.querySelector(".intent-steer-btn").addEventListener("click", function () {
      var st = store.getActiveState();
      var text = (st && st.suggested_steer) || "请回到我刚才的核心需求，直接完成目标。";
      if (typeof steerHandler === "function") {
        steerHandler(text, store.getActiveSid());
      }
      store.dismissActive();
      render();
    });

    // 响应式礼让：主区宽度不足 1120px 或右侧 Side Pane 展开时自动收起为胶囊，绝不遮挡正文
    function checkWidth() {
      var pane = document.getElementById("side-pane");
      var paneOpen = !!(pane && !pane.classList.contains("hidden"));
      autoCompact = paneOpen || main.clientWidth < 1120;
      render();
      if (savedPos) applySlotPos(main, savedPos);
    }
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(checkWidth).observe(main);
    }
    window.addEventListener("resize", checkWidth);
    checkWidth();
  }

  function render() {
    ensureMounted();
    if (!slotEl || !cardEl || !pillEl) return;
    var st = store.getActiveState();
    if (!st || (!st.goal && !st.current_action)) {
      slotEl.classList.add("hidden");
      return;
    }
    slotEl.classList.remove("hidden");

    var isDrift = st.effectiveStatus === "drift";
    var isRunning = st.running !== false;
    // 记住每个会话上次的展开/收起状态：
    // - 用户显式关过（true）→ 保持收起为胶囊；
    // - 用户显式展开过（false）→ 保持展开（窄屏/侧栏打开仍礼让）；
    // - 从未操作过（null）→ 回合结束后自动收起为安静胶囊，不再一直弹窗提醒。
    var savedCollapsed = st.userCollapsed;
    var showPill = autoCompact || (savedCollapsed === null ? !isRunning : savedCollapsed);

    cardEl.classList.toggle("hidden", showPill);
    cardEl.classList.toggle("is-drift", isDrift);
    pillEl.classList.toggle("hidden", !showPill);
    pillEl.classList.toggle("is-drift", isDrift);

    slotEl.querySelector(".intent-title").textContent = isDrift ? "疑似偏航 · 需关注" : "方向一致";
    slotEl.querySelector(".intent-pill-txt").textContent = isDrift ? "疑似偏航" : "方向一致";
    slotEl.querySelector(".intent-goal").textContent = st.goal || "正在理解任务目标";
    slotEl.querySelector(".intent-action").textContent = st.current_action || "正在处理…";

    var tagsEl = slotEl.querySelector(".intent-tags");
    tagsEl.replaceChildren();
    var tags = Array.isArray(st.constraints) ? st.constraints : [];
    tags.forEach(function (t) {
      var span = document.createElement("span");
      span.className = "intent-tag";
      span.textContent = t;
      tagsEl.appendChild(span);
    });
    tagsEl.classList.toggle("hidden", tags.length === 0);

    var driftEl = slotEl.querySelector(".intent-drift");
    driftEl.classList.toggle("hidden", !isDrift);
    if (isDrift) {
      slotEl.querySelector(".intent-drift-reason").textContent =
        st.drift_reason || "当前执行方向与用户核心意图可能存在偏差。";
    }
    if (savedPos) {
      var main = document.querySelector("main.main");
      if (main) applySlotPos(main, savedPos);
    }
  }

  window.IntentGuardUI = {
    setSession: function (sid, initialState) {
      store.setSession(sid, initialState);
      render();
    },
    onEvent: function (evt) {
      if (store.onEvent(evt)) render();
    },
    setSteerHandler: function (fn) {
      steerHandler = fn;
    },
    getActiveState: function () {
      return store.getActiveState();
    },
  };
})();
