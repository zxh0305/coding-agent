/* 会话意图识别与偏航监测浮窗（Intent & Drift Guard）
 * ===================================================
 * 严格按 session_id 隔离：每个会话独立维护意图摘要、当前动作、偏航态与忽略标记，
 * 切换会话瞬间切换对应浮窗状态，绝不跨会话串扰。
 * 布局礼让：主区宽 >= 1120px 且右侧 Side Pane 未打开时展开在右侧留白；
 * 窄屏或 Side Pane 打开时自动收起为右上角紧凑状态胶囊（偏航态亮黄呼吸）。
 */
(function () {
  "use strict";

  function createIntentGuardStore() {
    var bySession = new Map();     // sid -> intent_status object
    var dismissed = new Map();     // sid -> drift_reason string dismissed by user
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
        if (next.status !== "drift") dismissed.delete(sid);
      }
      bySession.set(sid, next);
      return sid === activeSid ? getActiveState() : null;
    }

    function dismissActive() {
      if (!activeSid) return null;
      var st = bySession.get(activeSid);
      if (st && st.drift_reason) dismissed.set(activeSid, st.drift_reason);
      return getActiveState();
    }

    function getActiveState() {
      if (!activeSid) return null;
      var st = bySession.get(activeSid);
      if (!st) return null;
      var isDrift = st.status === "drift" && dismissed.get(activeSid) !== st.drift_reason;
      return Object.assign({}, st, { effectiveStatus: isDrift ? "drift" : "aligned" });
    }

    return {
      setSession: setSession,
      onEvent: onEvent,
      dismissActive: dismissActive,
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
  var userCollapsed = false;
  var autoCompact = false;
  var slotEl = null;
  var cardEl = null;
  var pillEl = null;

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
      userCollapsed = true;
      render();
    });
    pillEl.addEventListener("click", function () {
      userCollapsed = false;
      render();
    });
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
    var showPill = userCollapsed || autoCompact;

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
