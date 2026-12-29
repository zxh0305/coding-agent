/* 会话意图守卫 4.0（Intent & Drift Guard — 独立清爽版 + 一针见血会话结论）
 * ===================================================
 * 1. 严格按 session_id 隔离，独立浮窗展示（与本会话体检彻底分离，0 套娃）；
 * 2. 结束态将「一针见血 · 会话结论」（一句话定性答案 + 硬核 Key-Value 事实 + 复制/重新提炼）置于 C 位；
 * 3. 执行中提供 15s 定时 + 日志监督（现在 + 已发现/重点 + 约束实时校验态 + 偏航插话纠偏 + 巡检时间线）。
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
  var timelineOpen = false;
  var countdownTimer = null;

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

  function fmtClock(epochSec) {
    if (!epochSec) return "";
    var d = new Date(Number(epochSec) * 1000);
    if (isNaN(d.getTime())) return "";
    var p = function (n) { return n < 10 ? "0" + n : String(n); };
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function constraintStateSymbol(st) {
    if (st === "done") return "✓";
    if (st === "doing") return "●";
    if (st === "violated") return "✕";
    return "○";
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

  async function triggerAnalyzeNow(btnEl) {
    var sid = store.getActiveSid();
    if (!sid) return;
    var st = store.getActiveState();
    var isRunning = st && st.running !== false;
    var origText = btnEl ? btnEl.textContent : "";
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = isRunning ? "分析中…" : "提炼中…";
    }
    try {
      var res = await fetch("/api/sessions/" + encodeURIComponent(sid) + "/intent/analyze", {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      if (res.ok) {
        var data = await res.json();
        if (data && data.intent_status) {
          store.onEvent(Object.assign({ session_id: sid }, data.intent_status));
          render();
        }
        showHint(
          data && data.triggered
            ? (isRunning ? "已触发实时意图与日志分析" : "正在提炼一针见血的会话结论…")
            : "当前已在分析中"
        );
      }
    } catch (_) {
      showHint("触发分析失败，请稍后重试");
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = origText || (isRunning ? "立即分析" : "重新提炼");
      }
    }
  }

  function updateCountdownDisplay() {
    if (!cardEl) return;
    var st = store.getActiveState();
    var cdEl = cardEl.querySelector(".intent-countdown-txt");
    if (!cdEl || !st) return;
    var isRunning = st.running !== false;
    if (!isRunning) {
      var tags = Array.isArray(st.constraints) ? st.constraints : [];
      var cStates = (st.constraint_states && typeof st.constraint_states === "object") ? st.constraint_states : {};
      var doneCnt = 0;
      tags.forEach(function (t) { if (cStates[t] === "done") doneCnt += 1; });
      cdEl.textContent = tags.length ? ("本轮已结束 · 约束 " + doneCnt + "/" + tags.length + " 通过") : "本轮已结束";
      return;
    }
    var nextAt = Number(st.next_poll_at) || 0;
    var interval = Math.round(Number(st.poll_interval_s) || 15);
    if (!nextAt) {
      cdEl.textContent = "每 " + interval + "s 自动巡检";
      return;
    }
    var rem = Math.max(0, Math.ceil(nextAt - Date.now() / 1000));
    cdEl.textContent = rem > 0 ? ("下次巡检 " + rem + "s 后") : "巡检中…";
  }

  function ensureCountdownTimer() {
    if (countdownTimer) return;
    countdownTimer = setInterval(updateCountdownDisplay, 1000);
  }

  function ensureMounted() {
    if (cardEl) return;
    var mount = window.SessionInspector && window.SessionInspector.getMount("intent");
    if (!mount) return;

    cardEl = document.createElement("div");
    cardEl.className = "intent-card is-docked";
    cardEl.setAttribute("aria-label", "意图守卫");
    cardEl.innerHTML =
      '<div class="intent-meta-strip">' +
        '<div class="intent-meta-phase">' +
          '<span class="intent-steps-pill mono">0 步</span>' +
          '<span class="intent-type-pill hidden"></span>' +
          '<span class="intent-phase-txt"></span>' +
        '</div>' +
        '<span class="intent-heartbeat mono"></span>' +
      '</div>' +
      '<div class="intent-body">' +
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
        '<div class="intent-tldr-wrap hidden"></div>' +
        '<div class="intent-sec intent-goal-sec">' +
          '<div class="intent-sec-row">' +
            '<span class="intent-k">核心意图</span>' +
            '<button type="button" class="intent-link-btn intent-edit-goal-btn">修正</button>' +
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
            '<span class="intent-k">硬约束 <span class="intent-cons-progress"></span></span>' +
            '<button type="button" class="intent-link-btn intent-add-cons-btn">+ 添加</button>' +
          '</div>' +
          '<div class="intent-tags"></div>' +
          '<form class="intent-cons-form hidden">' +
            '<input type="text" class="intent-cons-input" placeholder="如：只读不改源码、只查测试库…" />' +
            '<button type="submit" class="intent-btn-dark">Pin</button>' +
          '</form>' +
        '</div>' +
        '<div class="intent-sec intent-sec-sep intent-live-sec">' +
          '<div class="intent-sec-row">' +
            '<span class="intent-k intent-live-title">实时监督</span>' +
            '<span class="intent-running-tag"></span>' +
          '</div>' +
          '<div class="intent-planned hidden"></div>' +
          '<div class="intent-brief-box">' +
            '<div class="intent-brief-row"><span class="intent-brief-k">现在</span><span class="intent-action"></span></div>' +
            '<div class="intent-brief-row intent-focus-row hidden"><span class="intent-brief-k is-accent">已发现</span><span class="intent-focus"></span></div>' +
          '</div>' +
          '<div class="intent-steps-trail"></div>' +
        '</div>' +
        '<div class="intent-timeline-drawer hidden">' +
          '<div class="intent-sec-row">' +
            '<span class="intent-k">巡检与结论记录</span>' +
            '<button type="button" class="intent-link-btn intent-timeline-close">收起</button>' +
          '</div>' +
          '<div class="intent-timeline-list"></div>' +
        '</div>' +
      '</div>' +
      '<div class="intent-poll-bar">' +
        '<div class="intent-poll-l">' +
          '<span class="intent-countdown-txt mono">每 15s 自动巡检</span>' +
          '<select class="intent-interval-sel" title="巡检周期">' +
            '<option value="15">15s</option>' +
            '<option value="30">30s</option>' +
            '<option value="60">60s</option>' +
          '</select>' +
          '<button type="button" class="intent-link-btn intent-analyze-btn">立即分析</button>' +
        '</div>' +
        '<button type="button" class="intent-timeline-btn">记录 <span class="intent-timeline-cnt">0</span></button>' +
      '</div>' +
      '<div class="intent-foot float-twin-foot hidden">' +
        '<span class="intent-foot-txt"></span>' +
        '<button type="button" class="intent-promote-btn">沉淀为 L1 规则</button>' +
      '</div>';

    mount.appendChild(cardEl);
    ensureCountdownTimer();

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

    // 偏航操作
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

    // 巡检周期 / 立即分析 / 记录抽屉
    cardEl.querySelector(".intent-interval-sel").addEventListener("change", async function (e) {
      var sec = Number(e.target.value) || 15;
      await patchIntent({ poll_interval_s: sec });
      showHint("巡检周期已设为 " + sec + "s");
    });
    var analyzeBtn = cardEl.querySelector(".intent-analyze-btn");
    analyzeBtn.addEventListener("click", function () { triggerAnalyzeNow(analyzeBtn); });
    cardEl.querySelector(".intent-timeline-btn").addEventListener("click", function () {
      timelineOpen = !timelineOpen;
      render();
    });
    cardEl.querySelector(".intent-timeline-close").addEventListener("click", function () {
      timelineOpen = false;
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

  function buildCopyText(rs) {
    var lines = [];
    var head = rs.headline || rs.summary || "";
    if (head) lines.push(head);
    var facts = Array.isArray(rs.key_facts) ? rs.key_facts : [];
    facts.forEach(function (f) {
      if (f && f.label && f.value) lines.push(f.label + "：" + f.value);
    });
    var highlights = Array.isArray(rs.highlights) ? rs.highlights : [];
    highlights.forEach(function (h) { lines.push("- " + h); });
    return lines.join("\n");
  }

  function renderTldrCard(container, st, isRunning) {
    container.replaceChildren();
    var rs = st.result_summary;
    if (isRunning) {
      container.classList.add("hidden");
      return;
    }
    container.classList.remove("hidden");

    // 回合已结束但尚无提炼结果（如旧会话或收官复盘刚发出）
    if (!rs || typeof rs !== "object") {
      var emptyBox = document.createElement("div");
      emptyBox.className = "intent-tldr-empty";
      var msg = document.createElement("span");
      msg.textContent = st.current_action && st.current_action.indexOf("正在生成") !== -1
        ? "正在提炼一针见血的会话结论…"
        : "尚未提炼本会话核心结论";
      var genBtn = document.createElement("button");
      genBtn.type = "button";
      genBtn.className = "intent-btn-primary";
      genBtn.textContent = "提炼结论";
      genBtn.addEventListener("click", function () { triggerAnalyzeNow(genBtn); });
      emptyBox.appendChild(msg);
      emptyBox.appendChild(genBtn);
      container.appendChild(emptyBox);
      return;
    }

    var verdict = rs.verdict || "achieved";
    var box = document.createElement("div");
    box.className = "intent-tldr-card is-" + verdict;

    var head = document.createElement("div");
    head.className = "intent-tldr-head";
    var title = document.createElement("span");
    title.className = "intent-tldr-title";
    title.textContent = verdict === "achieved"
      ? "一针见血 · 会话结论"
      : (verdict === "partial" ? "会话结论 · 部分达成" : "会话结论 · 中断/异常");

    var acts = document.createElement("div");
    acts.className = "intent-tldr-acts";
    var copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "intent-tldr-act";
    copyBtn.textContent = "复制";
    copyBtn.addEventListener("click", function () {
      var text = buildCopyText(rs);
      if (navigator.clipboard && text) {
        navigator.clipboard.writeText(text).then(function () { showHint("已复制核心结论"); }).catch(function () {});
      }
    });
    var refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "intent-tldr-act is-link";
    refreshBtn.textContent = "重新提炼";
    refreshBtn.addEventListener("click", function () { triggerAnalyzeNow(refreshBtn); });
    acts.appendChild(copyBtn);
    acts.appendChild(refreshBtn);
    head.appendChild(title);
    head.appendChild(acts);
    box.appendChild(head);

    var headlineText = rs.headline || rs.summary || "";
    if (headlineText) {
      var hl = document.createElement("div");
      hl.className = "intent-tldr-headline";
      hl.textContent = headlineText;
      box.appendChild(hl);
    }

    var facts = Array.isArray(rs.key_facts) ? rs.key_facts : [];
    if (facts.length) {
      var tbl = document.createElement("div");
      tbl.className = "intent-facts-table";
      facts.forEach(function (f) {
        if (!f || !f.label || !f.value) return;
        var row = document.createElement("div");
        row.className = "intent-fact-row";
        var k = document.createElement("span");
        k.className = "intent-fact-k";
        k.textContent = f.label;
        var v = document.createElement("span");
        v.className = "intent-fact-v";
        v.textContent = f.value;
        row.appendChild(k);
        row.appendChild(v);
        tbl.appendChild(row);
      });
      box.appendChild(tbl);
    }

    var highlights = Array.isArray(rs.highlights) ? rs.highlights : [];
    var pending = Array.isArray(rs.pending_items) ? rs.pending_items : [];
    if (highlights.length || pending.length) {
      var list = document.createElement("div");
      list.className = "intent-res-list";
      highlights.forEach(function (h) {
        var row = document.createElement("div");
        row.className = "intent-res-item";
        row.textContent = "• " + h;
        list.appendChild(row);
      });
      pending.forEach(function (p) {
        var row = document.createElement("div");
        row.className = "intent-res-item is-pending";
        row.textContent = "⚠ 下一步：" + p;
        list.appendChild(row);
      });
      box.appendChild(list);
    }

    container.appendChild(box);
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
    var hasSummary = Boolean(st.result_summary && (st.result_summary.headline || st.result_summary.summary));
    var stepsCount = Number(st.steps) || 0;
    cardEl.classList.toggle("is-drift", isDrift);

    var pillLabel = isDrift ? "疑似偏航" : (isRunning ? "方向一致" : (hasSummary ? "已有结论" : "已完成"));
    if (window.SessionInspector) {
      window.SessionInspector.updateIntentPill({
        visible: true,
        isDrift: isDrift,
        label: pillLabel,
        badge: isDrift ? "偏航" : "",
        sid: sid,
      });
    }

    // 极简元信息条（步数 + 类型 + 阶段 | 心跳）
    cardEl.querySelector(".intent-steps-pill").textContent = stepsCount + " 步";
    var typeEl = cardEl.querySelector(".intent-type-pill");
    if (st.task_type) {
      typeEl.textContent = st.task_type;
      typeEl.classList.remove("hidden");
    } else {
      typeEl.classList.add("hidden");
    }
    cardEl.querySelector(".intent-phase-txt").textContent = st.phase || (isRunning ? "执行中" : "已结束");

    var hbEl = cardEl.querySelector(".intent-heartbeat");
    var aCnt = Number(st.analysis_count) || 0;
    if (aCnt > 0) {
      var parts = ["#" + aCnt + (st.last_trigger ? (" " + st.last_trigger) : "")];
      var clk = fmtClock(st.last_analysis_at);
      if (clk) parts.push(clk);
      if (st.last_analysis_duration_s) parts.push(Number(st.last_analysis_duration_s).toFixed(1) + "s");
      hbEl.textContent = parts.join(" · ");
    } else {
      hbEl.textContent = isRunning ? "识别中…" : "";
    }

    // 结束态：一针见血会话结论卡置顶 C 位
    renderTldrCard(cardEl.querySelector(".intent-tldr-wrap"), st, isRunning);

    // 核心意图
    var goalEl = cardEl.querySelector(".intent-goal");
    var goalForm = cardEl.querySelector(".intent-goal-form");
    var goalInput = cardEl.querySelector(".intent-goal-input");
    goalEl.textContent = st.goal || "正在理解任务目标";
    goalEl.classList.toggle("hidden", editingGoal);
    goalForm.classList.toggle("hidden", !editingGoal);
    if (editingGoal && document.activeElement !== goalInput) {
      goalInput.value = st.goal || "";
    }

    // 硬约束（带实时校验状态图标）
    var tags = Array.isArray(st.constraints) ? st.constraints : [];
    var cStates = (st.constraint_states && typeof st.constraint_states === "object") ? st.constraint_states : {};
    var doneCnt = 0;
    tags.forEach(function (t) { if (cStates[t] === "done") doneCnt += 1; });
    cardEl.querySelector(".intent-cons-progress").textContent = tags.length ? ("(" + doneCnt + "/" + tags.length + ")") : "";

    var tagsEl = cardEl.querySelector(".intent-tags");
    tagsEl.replaceChildren();
    if (!tags.length) {
      var emptyTag = document.createElement("span");
      emptyTag.className = "intent-tag-empty";
      emptyTag.textContent = "暂未固定约束";
      tagsEl.appendChild(emptyTag);
    } else {
      tags.forEach(function (t) {
        var cst = cStates[t] || "pending";
        var span = document.createElement("span");
        span.className = "intent-tag is-st-" + cst;
        var ic = document.createElement("span");
        ic.className = "intent-tag-st";
        ic.textContent = constraintStateSymbol(cst);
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
        span.appendChild(ic);
        span.appendChild(txt);
        span.appendChild(rm);
        tagsEl.appendChild(span);
      });
    }
    cardEl.querySelector(".intent-cons-form").classList.toggle("hidden", !addingConstraint);

    // 偏航干预卡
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

    // 实时监督区（仅运行中显示，结束态由顶部「一针见血结论卡」接管，避免重复啰嗦）
    var liveSec = cardEl.querySelector(".intent-live-sec");
    liveSec.classList.toggle("hidden", !isRunning);
    if (isRunning) {
      var liveTitle = cardEl.querySelector(".intent-live-title");
      var runTag = cardEl.querySelector(".intent-running-tag");
      var plannedEl = cardEl.querySelector(".intent-planned");
      var focusRow = cardEl.querySelector(".intent-focus-row");

      liveTitle.textContent = stepsCount === 0 ? "意图定调与计划" : "实时监督";
      runTag.textContent = "执行中";

      var planned = Array.isArray(st.planned_phases) ? st.planned_phases : [];
      if (stepsCount === 0 && planned.length) {
        plannedEl.classList.remove("hidden");
        plannedEl.replaceChildren();
        planned.forEach(function (p, i) {
          var row = document.createElement("div");
          row.className = "intent-plan-row";
          var num = document.createElement("span");
          num.className = "intent-plan-num mono";
          num.textContent = String(i + 1);
          var txt = document.createElement("span");
          txt.textContent = p;
          row.appendChild(num);
          row.appendChild(txt);
          plannedEl.appendChild(row);
        });
      } else {
        plannedEl.classList.add("hidden");
      }

      cardEl.querySelector(".intent-action").textContent = st.current_action || "正在处理…";
      if (st.key_focus) {
        focusRow.classList.remove("hidden");
        cardEl.querySelector(".intent-focus").textContent = st.key_focus;
      } else {
        focusRow.classList.add("hidden");
      }

      var trailEl = cardEl.querySelector(".intent-steps-trail");
      trailEl.replaceChildren();
      var trail = Array.isArray(st.steps_trail) ? st.steps_trail.slice(-3) : [];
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
    }

    // 巡检与结论记录抽屉
    var timeline = Array.isArray(st.timeline) ? st.timeline : [];
    cardEl.querySelector(".intent-timeline-cnt").textContent = String(timeline.length);
    var tlDrawer = cardEl.querySelector(".intent-timeline-drawer");
    tlDrawer.classList.toggle("hidden", !timelineOpen);
    if (timelineOpen) {
      var tlList = cardEl.querySelector(".intent-timeline-list");
      tlList.replaceChildren();
      if (!timeline.length) {
        var emptyTl = document.createElement("div");
        emptyTl.className = "intent-tag-empty";
        emptyTl.textContent = "暂无巡检记录";
        tlList.appendChild(emptyTl);
      } else {
        timeline.slice(0, 12).forEach(function (item) {
          var row = document.createElement("div");
          row.className = "intent-tl-row is-" + (item.status || "ok");
          var meta = document.createElement("div");
          meta.className = "intent-tl-meta mono";
          meta.textContent = (fmtClock(item.at) || "--:--:--") + " · " + (item.kind || "巡检");
          var txt = document.createElement("div");
          txt.className = "intent-tl-txt";
          txt.textContent = item.text || "";
          row.appendChild(meta);
          row.appendChild(txt);
          tlList.appendChild(row);
        });
      }
    }

    // 底部巡检条：运行中显示倒计时/周期切换/立即分析；结束态只保留简洁状态+记录入口
    var sel = cardEl.querySelector(".intent-interval-sel");
    var curInt = String(Math.round(Number(st.poll_interval_s) || 15));
    if (sel) {
      sel.classList.toggle("hidden", !isRunning);
      if (sel.value !== curInt && (curInt === "15" || curInt === "30" || curInt === "60")) {
        sel.value = curInt;
      }
    }
    var analyzeBtn = cardEl.querySelector(".intent-analyze-btn");
    if (analyzeBtn) {
      analyzeBtn.classList.toggle("hidden", !isRunning);
      analyzeBtn.textContent = "立即分析";
    }
    updateCountdownDisplay();

    // 高频纠偏沉淀底栏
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
      timelineOpen = false;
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
