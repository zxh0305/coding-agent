/* 会话意图守卫 2.0（Intent & Drift Guard — 右侧停靠版）
 * ===================================================
 * 1. 严格按 session_id 隔离内容：切换会话瞬间切换意图/约束/步骤轨迹/偏航态；
 * 2. 挂载在右侧停靠检查器（SessionInspector）内，顶栏显示紧凑状态胶囊，0 遮挡对话正文；
 * 3. 支持在线修正核心意图、Pin/移除硬约束、可编辑偏航纠偏、放行本次，以及高频纠偏一键沉淀为自进化 L1 规则。
 */
(function () {
  "use strict";

  var STORAGE_COLLAPSED_KEY = "intentGuardCollapsedV1";
  var STORAGE_DISMISSED_KEY = "intentGuardDismissedV1";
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
  var cardEl = null;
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

  function ensureMounted() {
    if (cardEl) return;
    var mount = window.SessionInspector && window.SessionInspector.getMount("intent");
    if (!mount) return;

    cardEl = document.createElement("div");
    cardEl.className = "intent-card is-docked";
    cardEl.setAttribute("aria-label", "意图守卫");
    cardEl.innerHTML =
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
      '<div class="intent-foot float-twin-foot hidden">' +
        '<span class="intent-foot-txt"></span>' +
        '<button type="button" class="intent-promote-btn">沉淀为 L1 规则</button>' +
      '</div>';

    mount.appendChild(cardEl);

    // 原地修正核心意图
    var goalForm = cardEl.querySelector(".intent-goal-form");
    var goalInput = cardEl.querySelector(".intent-goal-input");
    cardEl.querySelector(".intent-edit-goal-btn").addEventListener("click", function () {
      editingGoal = !editingGoal;
      render();
      if (editingGoal) setTimeout(function () { goalInput.focus(); }, 30);
    });
    cardEl.querySelector(".intent-goal-cancel").addEventListener("click", function () {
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
    var consForm = cardEl.querySelector(".intent-cons-form");
    var consInput = cardEl.querySelector(".intent-cons-input");
    cardEl.querySelector(".intent-add-cons-btn").addEventListener("click", function () {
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
    cardEl.querySelector(".intent-ignore-btn").addEventListener("click", function () {
      store.dismissActive();
      render();
    });
    cardEl.querySelector(".intent-allow-btn").addEventListener("click", async function () {
      await patchIntent({ allow_once: true });
      store.dismissActive();
      showHint("已放行本次偏离");
      render();
    });
    cardEl.querySelector(".intent-steer-btn").addEventListener("click", function () {
      var st = store.getActiveState();
      var inputEl = cardEl.querySelector(".intent-steer-input");
      var text = (inputEl && inputEl.value.trim()) || (st && st.suggested_steer) || "请回到我刚才的核心需求，直接完成目标。";
      if (typeof steerHandler === "function") {
        steerHandler(text, store.getActiveSid());
      }
      store.dismissActive();
      render();
    });

    // 一键沉淀为自进化 L1 规则
    cardEl.querySelector(".intent-promote-btn").addEventListener("click", async function () {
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
  }

  function render() {
    ensureMounted();
    if (!cardEl) return;
    var st = store.getActiveState();
    var hasData = Boolean(st && (st.goal || st.current_action));
    var sid = store.getActiveSid() || "";

    if (!hasData) {
      if (window.SessionInspector) {
        window.SessionInspector.updateIntentPill({ visible: false, isDrift: false, label: "方向一致", sid: "" });
      }
      return;
    }

    var isDrift = st.effectiveStatus === "drift";
    var isRunning = st.running !== false;
    cardEl.classList.toggle("is-drift", isDrift);

    if (window.SessionInspector) {
      window.SessionInspector.updateIntentPill({
        visible: true,
        isDrift: isDrift,
        label: isDrift ? "疑似偏航" : "方向一致",
        badge: isDrift ? "偏航" : "",
        sid: sid,
      });
    }

    var mStatus = cardEl.querySelector(".intent-m-status");
    mStatus.textContent = isDrift ? "疑似偏航" : "方向一致";
    mStatus.className = "ft-m-v intent-m-status " + (isDrift ? "is-warn" : "is-ok");
    cardEl.querySelector(".intent-m-steps").textContent = (Number(st.steps) || 0) + " 步";
    var tags = Array.isArray(st.constraints) ? st.constraints : [];
    cardEl.querySelector(".intent-m-cons").textContent = tags.length + " 条";

    var goalEl = cardEl.querySelector(".intent-goal");
    var goalForm = cardEl.querySelector(".intent-goal-form");
    var goalInput = cardEl.querySelector(".intent-goal-input");
    goalEl.textContent = st.goal || "正在理解任务目标";
    goalEl.classList.toggle("hidden", editingGoal);
    goalForm.classList.toggle("hidden", !editingGoal);
    if (editingGoal && document.activeElement !== goalInput) {
      goalInput.value = st.goal || "";
    }

    var tagsEl = cardEl.querySelector(".intent-tags");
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
    cardEl.querySelector(".intent-cons-form").classList.toggle("hidden", !addingConstraint);

    var driftEl = cardEl.querySelector(".intent-drift");
    driftEl.classList.toggle("hidden", !isDrift);
    if (isDrift) {
      cardEl.querySelector(".intent-drift-reason").textContent =
        st.drift_reason || "当前执行方向与用户核心意图可能存在偏差。";
      var steerInput = cardEl.querySelector(".intent-steer-input");
      if (steerInput && document.activeElement !== steerInput) {
        steerInput.value = st.suggested_steer || "请回到我刚才的核心需求，直接完成目标。";
      }
    }

    cardEl.querySelector(".intent-running-tag").textContent = isRunning ? "执行中" : "本轮已结束";
    cardEl.querySelector(".intent-action").textContent = st.current_action || "正在处理…";

    var trailEl = cardEl.querySelector(".intent-steps-trail");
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
    var footEl = cardEl.querySelector(".intent-foot");
    var footTxt = cardEl.querySelector(".intent-foot-txt");
    if (steerCnt >= 2) {
      footTxt.textContent = "本会话已纠偏 " + steerCnt + " 次";
      footEl.classList.remove("hidden");
    } else {
      footEl.classList.add("hidden");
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
