/*
 * dual_board.js —— 双路交叉会诊「左右分栏实时状态面板」
 * =====================================================================
 * 实时展示路径 A（内置 Agent）与路径 B（外部 CLI）并行取证、单轮互审与
 * 主 Agent 裁决进度，彻底告别双路黑盒等待。
 *
 * 渲染机制：骨架只建一次 + 局部增量更新，内容签名未变绝不触碰对应栏 DOM，
 * 并维护各栏独立 stickBottom 标记——用户上滑翻阅历史步骤时纹丝不动。
 *
 * 暴露 window.DualBoard = { resetLive, updateLive, finalizeLive, renderBoard }
 */
(function () {
  "use strict";

  let liveWrap = null;
  let liveState = null;
  let liveUserToggled = false;
  let liveCollapsed = false;
  let liveTimer = null;

  const boardMeta = new WeakMap();

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (!v) return "";
    if (v >= 10000) return (v / 10000).toFixed(1) + "万 tok";
    if (v >= 1000) return (v / 1000).toFixed(1) + "k tok";
    return v + " tok";
  }

  function fmtSec(s) {
    const v = Math.max(0, Number(s || 0));
    if (v >= 60) {
      const m = Math.floor(v / 60);
      const r = Math.floor(v % 60);
      return `${m}m${r}s`;
    }
    return v.toFixed(1) + "s";
  }

  function renderStepRow(step) {
    const st = step.status || "done";
    const badgeCls = st === "running" ? "is-run" : st === "error" ? "is-err" : "is-ok";
    const badgeTxt = st === "running" ? "进行中" : st === "error" ? "失败" : "完成";
    const dur = step.dur_s != null && st !== "running" ? `<span class="db-step-dur">${esc(fmtSec(step.dur_s))}</span>` : "";
    const dot = st === "running" ? `<span class="db-dot is-run"></span>` : "";
    const detail = step.detail ? `<div class="db-step-detail">${esc(step.detail)}</div>` : "";
    return `
      <div class="db-step ${badgeCls}">
        <div class="db-step-top">
          <div class="db-step-main">
            ${dot}
            <span class="db-step-ico">${esc(step.icon || "⚙")}</span>
            <span class="db-step-lbl" title="${esc(step.label || "")}">${esc(step.label || "")}</span>
          </div>
          <div class="db-step-meta">
            ${dur}
            <span class="db-step-tag ${badgeCls}">${badgeTxt}</span>
          </div>
        </div>
        ${detail}
      </div>
    `;
  }

  function buildStepsInnerHtml(lane) {
    const st = lane.status || "running";
    const accentCls = lane._accent || "is-a";
    const steps = Array.isArray(lane.steps) ? lane.steps : [];
    const stepsHtml = steps.length
      ? steps.map(renderStepRow).join("")
      : `<div class="db-empty">${st === "running" ? "正在分析问题并准备调用工具…" : "无工具调用记录"}</div>`;
    const thinkHtml = lane.thinking
      ? `<div class="db-think"><span class="db-dot ${st === "running" ? accentCls + " is-pulse" : "is-muted"}"></span><span>${esc(lane.thinking)}</span></div>`
      : "";
    return stepsHtml + thinkHtml;
  }

  function headerTitle(state) {
    if (state.done) return "双路会诊已完成";
    if (state.skipped_peer) return "单路降级 · 主 Agent 补证中";
    if (state.stage === 2) return "单轮交叉互审中";
    if (state.stage === 3) return "主 Agent 实证裁决中";
    return "双路并行取证中";
  }

  function headerSummary(state) {
    const la = state.lane_a || {};
    const lb = state.lane_b || {};
    const aSteps = (la.steps || []).length;
    const bSteps = (lb.steps || []).length;
    if (state.done) {
      const tag = state.skipped_peer ? "单路降级" : "双路互审";
      return `A ${fmtSec(la.elapsed_s)} (${aSteps}步) ⇄ B ${fmtSec(lb.elapsed_s)} (${bSteps}步) · ${tag}`;
    }
    return `A ${aSteps}步 · B ${bSteps}步 · 已耗时 ${fmtSec(state.elapsed_s)}`;
  }

  function stagePillClass(idx, state) {
    const cur = Number(state.stage || 1);
    const done = !!state.done;
    if (idx === 2 && state.skipped_peer) return "db-stg is-skip";
    if (done || idx < cur) return "db-stg is-ok";
    if (idx === cur) return "db-stg is-cur";
    return "db-stg";
  }

  function createSkeleton(container) {
    container.innerHTML = `
      <div class="dual-board" data-role="root">
        <div class="db-hd" role="button" tabindex="0" data-role="hd">
          <div class="db-hd-left">
            <span class="db-hd-badge" data-role="hd-badge">
              <span class="db-dot" data-role="hd-dot"></span>
              <span data-role="hd-title"></span>
            </span>
            <div class="db-stages">
              <span class="db-stg" data-role="stg-1">① 并行取证</span>
              <span class="db-arrow">→</span>
              <span class="db-stg" data-role="stg-2">② 单轮互审</span>
              <span class="db-arrow">→</span>
              <span class="db-stg" data-role="stg-3">③ 主裁决</span>
            </div>
          </div>
          <div class="db-hd-right">
            <span class="db-hd-sum" data-role="hd-sum"></span>
            <span class="db-toggle" data-role="toggle">收起 ▾</span>
          </div>
        </div>
        <div class="db-body">
          <div class="db-grid">
            <div class="db-lane" data-lane="a">
              <div class="db-lane-hd">
                <div class="db-lane-id">
                  <span class="db-dot" data-role="a-dot"></span>
                  <span class="db-lane-title" data-role="a-title"></span>
                  <span class="db-lane-badge" data-role="a-badge"></span>
                </div>
                <div class="db-lane-stat">
                  <span class="db-lane-st" data-role="a-st"></span>
                  <span class="db-lane-time" data-role="a-time"></span>
                </div>
              </div>
              <div class="db-lane-steps" data-role="a-steps"></div>
              <div class="db-lane-ft">
                <span class="db-lane-model" data-role="a-model"></span>
                <span class="db-lane-tok" data-role="a-tok"></span>
              </div>
            </div>
            <div class="db-lane" data-lane="b">
              <div class="db-lane-hd">
                <div class="db-lane-id">
                  <span class="db-dot" data-role="b-dot"></span>
                  <span class="db-lane-title" data-role="b-title"></span>
                  <span class="db-lane-badge" data-role="b-badge"></span>
                </div>
                <div class="db-lane-stat">
                  <span class="db-lane-st" data-role="b-st"></span>
                  <span class="db-lane-time" data-role="b-time"></span>
                </div>
              </div>
              <div class="db-lane-steps" data-role="b-steps"></div>
              <div class="db-lane-ft">
                <span class="db-lane-model" data-role="b-model"></span>
                <span class="db-lane-tok" data-role="b-tok"></span>
              </div>
            </div>
          </div>
          <div class="db-peer" data-role="peer" hidden>
            <div class="db-peer-hd">
              <span>⇄ 单轮交叉互审（只列共识与带证据的分歧点，不私下合稿）</span>
              <span class="db-peer-badge" data-role="peer-badge"></span>
            </div>
            <div class="db-peer-grid">
              <div class="db-peer-col">
                <div class="db-peer-title"><span class="db-dot" data-role="peer-a-dot"></span><span data-role="peer-a-title"></span></div>
                <div class="db-peer-text" data-role="peer-a-text"></div>
              </div>
              <div class="db-peer-col">
                <div class="db-peer-title"><span class="db-dot" data-role="peer-b-dot"></span><span data-role="peer-b-title"></span></div>
                <div class="db-peer-text" data-role="peer-b-text"></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    const refs = {};
    container.querySelectorAll("[data-role]").forEach((el) => {
      refs[el.getAttribute("data-role")] = el;
    });

    const meta = {
      refs,
      stickA: true,
      stickB: true,
      sigA: "",
      sigB: "",
      sigPeer: "",
      onToggle: null,
    };

    const bindScroll = (el, key) => {
      if (!el) return;
      el.addEventListener("scroll", () => {
        meta[key] = (el.scrollHeight - el.scrollTop - el.clientHeight) < 28;
      }, { passive: true });
    };
    bindScroll(refs["a-steps"], "stickA");
    bindScroll(refs["b-steps"], "stickB");

    const hd = refs["hd"];
    if (hd) {
      hd.onclick = () => { if (meta.onToggle) meta.onToggle(); };
      hd.onkeydown = (e) => {
        if ((e.key === "Enter" || e.key === " ") && meta.onToggle) {
          e.preventDefault();
          meta.onToggle();
        }
      };
    }

    boardMeta.set(container, meta);
    return meta;
  }

  function updateLane(meta, key, lane, accentCls, isCollapsed) {
    const refs = meta.refs;
    const st = lane.status || "running";
    const dotCls = st === "running" ? accentCls + " is-pulse" : st === "error" ? "is-err" : "is-ok";
    const stCls = st === "running" ? accentCls : st === "error" ? "is-err" : "is-ok";
    const sigKey = key === "a" ? "sigA" : "sigB";
    const stickKey = key === "a" ? "stickA" : "stickB";

    refs[key + "-dot"].className = "db-dot " + dotCls;
    refs[key + "-title"].textContent = lane.title || "";
    refs[key + "-badge"].textContent = lane.badge || "";
    refs[key + "-badge"].hidden = !lane.badge;
    refs[key + "-st"].className = "db-lane-st " + stCls;
    refs[key + "-st"].textContent = lane.status_text || "";
    refs[key + "-time"].textContent = fmtSec(lane.elapsed_s);
    refs[key + "-model"].textContent = lane.model || "";
    refs[key + "-model"].title = lane.model || "";
    refs[key + "-tok"].textContent = fmtTokens(lane.tokens);

    const stepsEl = refs[key + "-steps"];
    const nextSig = JSON.stringify([st, lane.steps || [], lane.thinking || ""]);
    if (meta[sigKey] !== nextSig) {
      meta[sigKey] = nextSig;
      const prevTop = stepsEl.scrollTop;
      const wasBottom = meta[stickKey];
      const payload = Object.assign({}, lane, { _accent: accentCls });
      stepsEl.innerHTML = buildStepsInnerHtml(payload);
      if (!isCollapsed) {
        if (wasBottom) {
          stepsEl.scrollTop = stepsEl.scrollHeight;
        } else {
          stepsEl.scrollTop = prevTop;
        }
      }
    }
  }

  function updatePeer(meta, state) {
    const refs = meta.refs;
    const peer = state.peer || {};
    if (!peer.active) {
      refs["peer"].hidden = true;
      meta.sigPeer = "";
      return;
    }
    refs["peer"].hidden = false;
    const nextSig = JSON.stringify([!!peer.a_done, !!peer.b_done, peer.a_on_b || "", peer.b_on_a || ""]);
    if (meta.sigPeer === nextSig) return;
    meta.sigPeer = nextSig;

    refs["peer-badge"].textContent = peer.a_done && peer.b_done ? "已完成 · 已移交主 Agent" : "互审中 · 严格限 1 轮";
    refs["peer-a-dot"].className = "db-dot " + (peer.a_done ? "is-ok" : "is-a is-pulse");
    refs["peer-a-title"].textContent = `A 审 B（${peer.a_done ? "已完成" : "生成中…"}）`;
    refs["peer-a-text"].textContent = peer.a_on_b || "正在对照另一路证据核查分歧点…";
    refs["peer-b-dot"].className = "db-dot " + (peer.b_done ? "is-ok" : "is-b is-pulse");
    refs["peer-b-title"].textContent = `B 审 A（${peer.b_done ? "已完成" : "生成中…"}）`;
    refs["peer-b-text"].textContent = peer.b_on_a || "正在对照另一路证据核查分歧点…";
  }

  function renderInto(container, state, isCollapsed, onToggle) {
    let meta = boardMeta.get(container);
    if (!meta || !meta.refs["root"] || !meta.refs["root"].isConnected) {
      meta = createSkeleton(container);
    }
    meta.onToggle = onToggle;
    const refs = meta.refs;

    refs["root"].classList.toggle("is-collapsed", !!isCollapsed);
    const dotCls = state.done ? "is-ok" : state.skipped_peer ? "is-warn is-pulse" : "is-a is-pulse";
    const badgeCls = state.done ? "is-ok" : state.skipped_peer ? "is-warn" : "is-run";
    refs["hd-badge"].className = "db-hd-badge " + badgeCls;
    refs["hd-dot"].className = "db-dot " + dotCls;
    refs["hd-title"].textContent = headerTitle(state);

    refs["stg-1"].className = stagePillClass(1, state);
    refs["stg-2"].className = stagePillClass(2, state);
    refs["stg-2"].textContent = state.skipped_peer ? "② 互审已跳过" : "② 单轮互审";
    refs["stg-3"].className = stagePillClass(3, state);

    refs["hd-sum"].textContent = headerSummary(state);
    refs["toggle"].textContent = isCollapsed ? "展开双路详情 ▸" : "收起 ▾";

    updateLane(meta, "a", state.lane_a || {}, "is-a", isCollapsed);
    updateLane(meta, "b", state.lane_b || {}, "is-b", isCollapsed);
    updatePeer(meta, state);
  }

  function ensureLiveContainer() {
    if (liveWrap && liveWrap.isConnected) return liveWrap;
    const chat = document.getElementById("chat");
    if (!chat) return null;
    liveWrap = document.createElement("div");
    liveWrap.className = "dual-board-wrap";
    const curTrace = typeof traceEl !== "undefined" ? traceEl : null;
    if (curTrace && curTrace.parentNode === chat) {
      chat.insertBefore(liveWrap, curTrace);
    } else {
      chat.appendChild(liveWrap);
    }
    return liveWrap;
  }

  function stopTimer() {
    if (liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
    }
  }

  function resetLive() {
    stopTimer();
    liveWrap = null;
    liveState = null;
    liveUserToggled = false;
    liveCollapsed = false;
  }

  function rerenderLive() {
    if (!liveWrap || !liveState) return;
    renderInto(liveWrap, liveState, liveCollapsed, () => {
      liveUserToggled = true;
      liveCollapsed = !liveCollapsed;
      rerenderLive();
    });
  }

  function updateLive(evt) {
    if (!evt || typeof evt !== "object") return;
    const wrap = ensureLiveContainer();
    if (!wrap) return;
    const chat = document.getElementById("chat");
    const chatNearBottom = !chat || (chat.scrollHeight - chat.scrollTop - chat.clientHeight) < 120;

    liveState = evt;
    // 裁决完成后自动折叠成清爽摘要条（除非用户手动展开过）
    if (evt.done && !liveUserToggled) {
      liveCollapsed = true;
      stopTimer();
    } else if (!evt.done && !liveTimer) {
      liveTimer = setInterval(() => {
        if (!liveState || liveState.done) { stopTimer(); return; }
        const meta = liveWrap ? boardMeta.get(liveWrap) : null;
        if (meta && liveState.started_at) {
          const sec = Math.max(0, Date.now() / 1000 - liveState.started_at);
          liveState.elapsed_s = Math.round(sec * 10) / 10;
          if (liveState.lane_a?.status === "running") {
            liveState.lane_a.elapsed_s = liveState.elapsed_s;
            meta.refs["a-time"].textContent = fmtSec(liveState.elapsed_s);
          }
          if (liveState.lane_b?.status === "running") {
            liveState.lane_b.elapsed_s = liveState.elapsed_s;
            meta.refs["b-time"].textContent = fmtSec(liveState.elapsed_s);
          }
          meta.refs["hd-sum"].textContent = headerSummary(liveState);
        }
      }, 500);
    }
    rerenderLive();
    if (chatNearBottom && typeof scrollChat === "function") scrollChat();
  }

  function finalizeLive() {
    stopTimer();
    if (liveState && !liveState.done) {
      liveState.done = true;
      if (!liveUserToggled) liveCollapsed = true;
      rerenderLive();
    }
  }

  function renderBoard(state, defaultCollapsed = true) {
    const wrap = document.createElement("div");
    wrap.className = "dual-board-wrap";
    let col = !!defaultCollapsed;
    const draw = () => renderInto(wrap, state || {}, col, () => { col = !col; draw(); });
    draw();
    return wrap;
  }

  window.DualBoard = { resetLive, updateLive, finalizeLive, renderBoard };
})();
