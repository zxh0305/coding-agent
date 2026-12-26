/* 会话意图守卫 2.0（Intent & Drift Guard）
 * ===================================================
 * 1. 严格按 session_id 隔离内容：切换会话瞬间切换意图/约束/步骤轨迹/偏航态；
 * 2. 位置全局持久化（intentGuardPosV1）：任意会话拖动后，所有会话保持同一位置，双击顶栏复位；
 * 3. 与自进化浮窗（evolution.js）共享统一玻璃拟态、32px 胶囊与 360px 浮卡设计，独立开关可同时展开；
 * 4. 支持在线修正核心意图、Pin/移除硬约束、可编辑偏航纠偏、放行本次，以及高频纠偏一键沉淀为自进化 L1 规则。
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
    var bySession = new Map();
    var dismissed = readStorageMap(storeStorage, STORAGE_DISMISSED_KEY);
    var collapsed = readStorageMap(storeStorage, STORAGE_COLLAPSED_KEY);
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
  var editingGoal = false;
  var addingConstraint = false;

  function authHeaders() {
    var tok = localStorage.getItem("auth_token") || "";
    var h = { "Content-Type": "application/json" };
    if (tok) h.Authorization = "Bearer " + tok;
    return h;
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
    el._t = setTimeout(function () { el.classList.add("hidden"); }, 2600);
  }

  async function patchIntent(payload) {
    var sid = store.getActiveSid();
    if (!sid) return null;
    try {
      var res = await fetch("/api/sessions/" + encodeURIComponent(sid) + "/intent", {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify(payload),
      });
      if (!res.ok) return null;
      var data = await res.json();
      if (data && data.intent_status) {
        store.onEvent(Object.assign({ session_id: sid }, data.intent_status));
        render();
      }
      return data;
    } catch (_) {
      return null;
    }
  }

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

  function applySlotPos(main, pos, preserveAlign) {
    if (!slotEl || !main) return;
    if (!pos) {
      slotEl.style.left = "";
      slotEl.style.top = "";
      slotEl.style.right = "";
      slotEl.classList.remove("is-left-anchor");
      return;
    }
    var w = slotEl.offsetWidth || 244;
    var h = slotEl.offsetHeight || 36;
    var maxH = Math.max(10, main.clientWidth - w - 10);
    var maxT = Math.max(56, main.clientHeight - h - 12);
    var top = Math.max(56, Math.min(maxT, Math.round(pos.top)));
    slotEl.style.top = top + "px";
    if (pos.side === "right" && typeof pos.right === "number") {
      var right = Math.max(10, Math.min(maxH, Math.round(pos.right)));
      slotEl.style.right = right + "px";
      slotEl.style.left = "auto";
      if (!preserveAlign) slotEl.classList.remove("is-left-anchor");
    } else {
      var left = Math.max(10, Math.min(maxH, Math.round(pos.left || 0)));
      slotEl.style.left = left + "px";
      slotEl.style.right = "auto";
      if (!preserveAlign) slotEl.classList.add("is-left-anchor");
    }
  }

  function bindSlotDrag(main, handleEl, isPill) {
    handleEl.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      if (e.target.closest("button:not(.intent-pill), input, textarea")) return;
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
        applySlotPos(main, lastPos, true);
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
          var anchored = centerX >= mr.width / 2
            ? { side: "right", right: Math.max(10, Math.round(mr.right - r.right)), top: topVal }
            : { side: "left", left: Math.max(10, Math.round(r.left - mr.left)), top: topVal };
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
    slotEl.className = "intent-guard-slot float-twin-slot hidden";
    slotEl.innerHTML =
      '<button type="button" class="intent-pill float-twin-pill hidden" title="点击展开 · 按住拖动位置">' +
        '<span class="intent-dot float-twin-dot"></span>' +
        '<span class="intent-pill-txt">方向一致</span>' +
        '<span class="intent-pill-badge hidden">偏航</span>' +
      '</button>' +
      '<aside class="intent-card float-twin-card hidden" aria-label="意图守卫">' +
        '<div class="intent-head float-twin-head" title="按住拖动位置（全局同步）· 双击复位">' +
          '<div class="intent-head-left float-twin-head-left">' +
            '<svg class="intent-head-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>' +
            '<span class="intent-title">意图守卫</span>' +
            '<span class="intent-sid-badge mono"></span>' +
          '</div>' +
          '<button type="button" class="intent-close float-twin-icon-btn" title="收起为胶囊" aria-label="收起">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
          '</button>' +
        '</div>' +
        '<div class="intent-metrics float-twin-metrics">' +
          '<div><div class="ft-m-k">对齐状态</div><div class="ft-m-v intent-m-status">方向一致</div></div>' +
          '<div><div class="ft-m-k">执行步数</div><div class="ft-m-v mono intent-m-steps">0 步</div></div>' +
          '<div><div class="ft-m-k">硬约束</div><div class="ft-m-v mono intent-m-cons">0 条</div></div>' +
        '</div>' +
        '<div class="intent-body">' +
          '<div class="intent-sec">' +
            '<div class="intent-sec-row">' +
              '<span class="intent-k">当前核心意图</span>' +
              '<button type="button" class="intent-link-btn intent-edit-goal-btn">修正意图</button>' +
            '</div>' +
            '<div class="intent-goal"></div>' +
            '<form class="intent-goal-form hidden">' +
              '<textarea class="intent-goal-input" rows="2" placeholder="输入你希望智能体坚持的核心目标…"></textarea>' +
              '<div class="intent-inline-acts">' +
                '<button type="button" class="intent-btn-ghost intent-goal-cancel">取消</button>' +
                '<button type="submit" class="intent-btn-primary">保存并同步</button>' +
              '</div>' +
            '</form>' +
          '</div>' +
          '<div class="intent-sec">' +
            '<div class="intent-sec-row">' +
              '<span class="intent-k">生效中的硬约束</span>' +
              '<button type="button" class="intent-link-btn intent-add-cons-btn">+ 添加约束</button>' +
            '</div>' +
            '<div class="intent-tags"></div>' +
            '<form class="intent-cons-form hidden">' +
              '<input type="text" class="intent-cons-input" placeholder="如：只读不改源码、只查测试库…" />' +
              '<button type="submit" class="intent-btn-dark">Pin</button>' +
            '</form>' +
          '</div>' +
          '<div class="intent-drift hidden">' +
            '<div class="intent-drift-head">' +
              '<span class="intent-drift-title">检测到偏离约束</span>' +
              '<button type="button" class="intent-ignore-btn">忽略</button>' +
            '</div>' +
            '<div class="intent-drift-reason"></div>' +
            '<input type="text" class="intent-steer-input" placeholder="可微调纠偏话术…" />' +
            '<div class="intent-drift-acts">' +
              '<button type="button" class="intent-steer-btn">发送插话纠偏</button>' +
              '<button type="button" class="intent-allow-btn">允许本次</button>' +
            '</div>' +
          '</div>' +
          '<div class="intent-sec intent-sec-sep">' +
            '<div class="intent-sec-row">' +
              '<span class="intent-k">智能体最近动作</span>' +
              '<span class="intent-running-tag"></span>' +
            '</div>' +
            '<div class="intent-action"></div>' +
            '<div class="intent-steps-trail"></div>' +
          '</div>' +
        '</div>' +
        '<div class="intent-foot float-twin-foot">' +
          '<span class="intent-foot-txt">双击顶栏可复位到右上角</span>' +
          '<button type="button" class="intent-promote-btn hidden">沉淀为 L1 规则</button>' +
        '</div>' +
      '</aside>';

    main.appendChild(slotEl);
    cardEl = slotEl.querySelector(".intent-card");
    pillEl = slotEl.querySelector(".intent-pill");

    slotEl.querySelector(".intent-close").addEventListener("click", function () {
      store.setCollapsed(true);
      render();
    });
    pillEl.addEventListener("click", function () {
      if (Date.now() < suppressPillClickUntil) return;
      var st = store.getActiveState();
      var currentlyClosed = cardEl.classList.contains("hidden");
      store.setCollapsed(!currentlyClosed);
      render();
      if (savedPos) applySlotPos(main, savedPos);
    });

    var headEl = slotEl.querySelector(".intent-head");
    bindSlotDrag(main, headEl, false);
    bindSlotDrag(main, pillEl, true);
    headEl.addEventListener("dblclick", function (e) {
      if (e.target.closest("button")) return;
      persistPos(null);
      applySlotPos(main, null);
      showHint("意图守卫浮窗已复位到右上角");
    });
    savedPos = loadSavedPos();

    // 原地修正核心意图
    var goalForm = slotEl.querySelector(".intent-goal-form");
    var goalInput = slotEl.querySelector(".intent-goal-input");
    slotEl.querySelector(".intent-edit-goal-btn").addEventListener("click", function () {
      editingGoal = !editingGoal;
      render();
      if (editingGoal) setTimeout(function () { goalInput.focus(); }, 30);
    });
    slotEl.querySelector(".intent-goal-cancel").addEventListener("click", function () {
      editingGoal = false;
      render();
    });
    goalForm.addEventListener("submit", async function (e) {
      e.preventDefault();
      var val = (goalInput.value || "").trim();
      editingGoal = false;
      if (val) {
        await patchIntent({ goal: val });
        showHint("已更新核心意图并同步");
      } else {
        render();
      }
    });

    // Pin / 移除硬约束
    var consForm = slotEl.querySelector(".intent-cons-form");
    var consInput = slotEl.querySelector(".intent-cons-input");
    slotEl.querySelector(".intent-add-cons-btn").addEventListener("click", function () {
      addingConstraint = !addingConstraint;
      render();
      if (addingConstraint) setTimeout(function () { consInput.focus(); }, 30);
    });
    consForm.addEventListener("submit", async function (e) {
      e.preventDefault();
      var val = (consInput.value || "").trim();
      consInput.value = "";
      addingConstraint = false;
      if (val) {
        var st = store.getActiveState() || {};
        var list = Array.isArray(st.constraints) ? st.constraints.slice() : [];
        if (list.indexOf(val) === -1) list.push(val);
        await patchIntent({ constraints: list });
        showHint("已固定硬约束：" + val);
      } else {
        render();
      }
    });

    // 偏航操作：忽略 / 允许本次 / 发送可编辑插话纠偏
    slotEl.querySelector(".intent-ignore-btn").addEventListener("click", function () {
      store.dismissActive();
      render();
    });
    slotEl.querySelector(".intent-allow-btn").addEventListener("click", async function () {
      await patchIntent({ allow_once: true });
      store.dismissActive();
      showHint("已放行本次偏离");
      render();
    });
    slotEl.querySelector(".intent-steer-btn").addEventListener("click", function () {
      var st = store.getActiveState();
      var inputEl = slotEl.querySelector(".intent-steer-input");
      var text = (inputEl && inputEl.value.trim()) || (st && st.suggested_steer) || "请回到我刚才的核心需求，直接完成目标。";
      if (typeof steerHandler === "function") {
        steerHandler(text, store.getActiveSid());
      }
      store.dismissActive();
      render();
    });

    // 一键沉淀为自进化 L1 规则
    slotEl.querySelector(".intent-promote-btn").addEventListener("click", async function () {
      var sid = store.getActiveSid();
      var st = store.getActiveState() || {};
      if (!sid) return;
      var ruleText = (Array.isArray(st.constraints) && st.constraints[0]) || st.goal || "遵循用户约束";
      try {
        var res = await fetch("/api/sessions/" + encodeURIComponent(sid) + "/intent/promote", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ rule_text: ruleText, steer_count: st.steer_count || 2 }),
        });
        if (res.ok) {
          showHint("已推送至自进化队列，可在「本会话体检」直接热生效");
          if (window.EvolutionUI && typeof window.EvolutionUI.refresh === "function") {
            window.EvolutionUI.refresh(true);
          }
        }
      } catch (_) {}
    });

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
    var savedCollapsed = st.userCollapsed;
    var showPillOnly = autoCompact || (savedCollapsed === null ? !isRunning : savedCollapsed);

    // 胶囊始终保持显示，点击胶囊切换下方卡片展开/收起（与本会话体检浮窗完全一致）
    pillEl.classList.remove("hidden");
    pillEl.classList.toggle("is-drift", isDrift);
    cardEl.classList.toggle("hidden", showPillOnly);
    cardEl.classList.toggle("is-drift", isDrift);

    var badgeEl = slotEl.querySelector(".intent-pill-badge");
    if (badgeEl) badgeEl.classList.toggle("hidden", !isDrift);

    slotEl.querySelector(".intent-title").textContent = isDrift ? "疑似偏航 · 需关注" : "意图守卫";
    slotEl.querySelector(".intent-pill-txt").textContent = isDrift ? "疑似偏航" : "方向一致";
    var sid = store.getActiveSid() || "";
    slotEl.querySelector(".intent-sid-badge").textContent = sid.slice(0, 8);

    var mStatus = slotEl.querySelector(".intent-m-status");
    mStatus.textContent = isDrift ? "疑似偏航" : "方向一致";
    mStatus.className = "ft-m-v intent-m-status " + (isDrift ? "is-warn" : "is-ok");
    slotEl.querySelector(".intent-m-steps").textContent = (Number(st.steps) || 0) + " 步";
    var tags = Array.isArray(st.constraints) ? st.constraints : [];
    slotEl.querySelector(".intent-m-cons").textContent = tags.length + " 条";

    var goalEl = slotEl.querySelector(".intent-goal");
    var goalForm = slotEl.querySelector(".intent-goal-form");
    var goalInput = slotEl.querySelector(".intent-goal-input");
    goalEl.textContent = st.goal || "正在理解任务目标";
    goalEl.classList.toggle("hidden", editingGoal);
    goalForm.classList.toggle("hidden", !editingGoal);
    if (editingGoal && document.activeElement !== goalInput) {
      goalInput.value = st.goal || "";
    }

    var tagsEl = slotEl.querySelector(".intent-tags");
    tagsEl.replaceChildren();
    if (!tags.length) {
      var emptyTag = document.createElement("span");
      emptyTag.className = "intent-tag-empty";
      emptyTag.textContent = "暂未固定约束";
      tagsEl.appendChild(emptyTag);
    } else {
      tags.forEach(function (t) {
        var span = document.createElement("span");
        span.className = "intent-tag";
        var txt = document.createElement("span");
        txt.textContent = t;
        var rm = document.createElement("button");
        rm.type = "button";
        rm.className = "intent-tag-rm";
        rm.title = "移除约束";
        rm.textContent = "×";
        rm.addEventListener("click", function () {
          var nextList = tags.filter(function (x) { return x !== t; });
          patchIntent({ constraints: nextList });
        });
        span.appendChild(txt);
        span.appendChild(rm);
        tagsEl.appendChild(span);
      });
    }
    slotEl.querySelector(".intent-cons-form").classList.toggle("hidden", !addingConstraint);

    var driftEl = slotEl.querySelector(".intent-drift");
    driftEl.classList.toggle("hidden", !isDrift);
    if (isDrift) {
      slotEl.querySelector(".intent-drift-reason").textContent =
        st.drift_reason || "当前执行方向与用户核心意图可能存在偏差。";
      var steerInput = slotEl.querySelector(".intent-steer-input");
      if (steerInput && document.activeElement !== steerInput) {
        steerInput.value = st.suggested_steer || "请回到我刚才的核心需求，直接完成目标。";
      }
    }

    slotEl.querySelector(".intent-running-tag").textContent = isRunning ? "执行中" : "本轮已结束";
    slotEl.querySelector(".intent-action").textContent = st.current_action || "正在处理…";

    var trailEl = slotEl.querySelector(".intent-steps-trail");
    trailEl.replaceChildren();
    var trail = Array.isArray(st.steps_trail) ? st.steps_trail.slice(-4) : [];
    trail.forEach(function (item) {
      var row = document.createElement("div");
      row.className = "intent-step-row" + (item.ok === false ? " is-warn" : "");
      var dot = document.createElement("span");
      dot.className = "intent-step-dot";
      var label = document.createElement("span");
      label.className = "intent-step-txt";
      label.textContent = item.text || "";
      row.appendChild(dot);
      row.appendChild(label);
      trailEl.appendChild(row);
    });

    var steerCnt = Number(st.steer_count) || 0;
    var promoteBtn = slotEl.querySelector(".intent-promote-btn");
    var footTxt = slotEl.querySelector(".intent-foot-txt");
    if (steerCnt >= 2) {
      footTxt.textContent = "本会话已纠偏 " + steerCnt + " 次";
      promoteBtn.classList.remove("hidden");
    } else {
      footTxt.textContent = "双击顶栏可复位到右上角";
      promoteBtn.classList.add("hidden");
    }

    if (savedPos) {
      var main = document.querySelector("main.main");
      if (main) applySlotPos(main, savedPos);
    }
  }

  window.IntentGuardUI = {
    setSession: function (sid, initialState) {
      editingGoal = false;
      addingConstraint = false;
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
