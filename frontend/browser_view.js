/* 内置沙箱浏览器（Side Pane · 实时交互画布 + 最近访问 + 视口切换 + 元素拾取 + 控制台）
 * ========================================================================================
 * 通过 /ws/browser/<sid>?token=<token> 连接后端独立 headless Playwright 沙箱：
 *   - 永不弹窗、永不碰用户本机 Chrome，且零 iframe CSP 拦截；
 *   - 鼠标点击/双击/滚轮/键盘/中文输入直接转发到沙箱页面，Agent 与用户共享同一画面。
 */
(function () {
  "use strict";

  var RECENT_KEY = "browserRecentV1";
  var MAX_RECENT = 20;

  var panelEl = null;
  var addrEl = null;
  var homeEl = null;
  var recentListEl = null;
  var liveEl = null;
  var stageEl = null;
  var canvasEl = null;
  var ctx2d = null;
  var loadingEl = null;
  var ctrlBarEl = null;
  var ctrlDotEl = null;
  var ctrlTextEl = null;
  var ctrlBtnEl = null;
  var deviceBtnEl = null;
  var inspectBtnEl = null;
  var inspectBoxEl = null;
  var inspectLabelEl = null;
  var menuEl = null;
  var consoleEl = null;
  var consoleLinesEl = null;
  var somBtnEl = null;
  var somLayerEl = null;
  var inspectorBtnEl = null;
  var cursorEl = null;
  var cursorLabelEl = null;
  var sidebarDotEl = null;

  var ws = null;
  var wsSid = null;
  var wsOpened = false;
  var pendingMsgs = [];
  var reconnectTimer = null;
  var frameW = 1280;
  var frameH = 800;
  var currentUrl = "";
  var currentTitle = "";
  var currentScope = "session";
  var currentWsName = "";
  var takeoverReason = "";
  var transportMode = "";
  var isOpen = false;
  var isManual = false;
  var mobileMode = false;
  var inspectMode = false;
  var showSom = false;
  var insTab = "timeline";
  var lastTimeline = [];
  var lastNetwork = [];
  var lastLogs = [];
  var lastRefs = [];
  var lastActionTs = 0;
  var lastRecordedUrl = "";
  var imgDecoding = false;
  var queuedFrame = null;
  var wheelAccumY = 0;
  var wheelPt = null;
  var wheelTimer = null;
  var resizeTimer = null;
  var lastSyncedVp = "";
  var cursorHideTimer = null;
  var lastHoverSent = 0;
  var pendingImg = new Image();

  function $(id) { return document.getElementById(id); }

  function activeSid() {
    return typeof currentSession !== "undefined" ? currentSession : null;
  }

  function activeToken() {
    try { return (typeof authToken !== "undefined" && authToken) || localStorage.getItem("auth_token") || ""; }
    catch (_) { return ""; }
  }

  function panelVisible() {
    if (!panelEl || panelEl.classList.contains("hidden")) return false;
    var sp = $("side-pane");
    if (panelEl.classList.contains("hosted") && sp && sp.classList.contains("hidden")) return false;
    return true;
  }

  // ---------- 最近访问（按工作区共享，无工作区则按会话隔离） ----------
  function activeWorkspace() {
    try {
      var sid = activeSid();
      if (!sid) return "";
      if (typeof sessionList !== "undefined" && sessionList && Array.isArray(sessionList.cache)) {
        var meta = sessionList.cache.find(function (s) { return s.id === sid; });
        if (meta && meta.workspace) return String(meta.workspace);
      }
    } catch (_) {}
    return "";
  }

  function recentKey() {
    var ws = activeWorkspace();
    if (ws) return RECENT_KEY + ":ws:" + ws;
    var sid = activeSid();
    return sid ? (RECENT_KEY + ":" + sid) : RECENT_KEY;
  }

  function readRecent() {
    try {
      var raw = localStorage.getItem(recentKey());
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_) { return []; }
  }

  function writeRecent(list) {
    try { localStorage.setItem(recentKey(), JSON.stringify(list.slice(0, MAX_RECENT))); } catch (_) {}
  }

  function recordVisit(url, title) {
    if (!url || url === "about:blank") return;
    var list = readRecent().filter(function (x) { return x.url !== url; });
    var now = new Date();
    var ts = now.getFullYear() + "/" +
      String(now.getMonth() + 1).padStart(2, "0") + "/" +
      String(now.getDate()).padStart(2, "0") + " " +
      String(now.getHours()).padStart(2, "0") + ":" +
      String(now.getMinutes()).padStart(2, "0");
    list.unshift({
      url: url,
      title: (title || url.replace(/^https?:\/\//, "")).slice(0, 60),
      time: ts,
    });
    writeRecent(list);
    renderRecent();
  }

  function renderRecent() {
    if (!recentListEl) return;
    var list = readRecent();
    if (!list.length) {
      list = [
        { title: "本地开发服务 (localhost:3000)", url: "http://localhost:3000", time: "快捷入口", preset: true },
        { title: "前端 Vite 预览 (localhost:5173)", url: "http://localhost:5173", time: "快捷入口", preset: true },
        { title: "豆沙包 Coding (127.0.0.1:8010)", url: "http://127.0.0.1:8010", time: "快捷入口", preset: true },
      ];
    }
    recentListEl.replaceChildren();
    list.forEach(function (item, idx) {
      var row = document.createElement("div");
      row.className = "bv-recent-item";
      var main = document.createElement("div");
      main.className = "bv-recent-main";
      var t = document.createElement("div");
      t.className = "bv-recent-title";
      t.textContent = item.title || item.url;
      var u = document.createElement("div");
      u.className = "bv-recent-url";
      u.textContent = item.url;
      main.append(t, u);

      var right = document.createElement("div");
      right.className = "bv-recent-right";
      var tm = document.createElement("span");
      tm.className = "bv-recent-time";
      tm.textContent = item.time || "";
      right.appendChild(tm);
      if (!item.preset) {
        var del = document.createElement("button");
        del.type = "button";
        del.className = "bv-recent-del";
        del.textContent = "×";
        del.title = "移除记录";
        del.addEventListener("click", function (e) {
          e.stopPropagation();
          var cur = readRecent();
          cur.splice(idx, 1);
          writeRecent(cur);
          renderRecent();
        });
        right.appendChild(del);
      }
      row.append(main, right);
      row.addEventListener("click", function () { navigateTo(item.url); });
      recentListEl.appendChild(row);
    });
  }

  // ---------- WebSocket 通道 ----------
  function showLoading(text) {
    if (!loadingEl) return;
    loadingEl.textContent = text || "正在启动沙箱浏览器…";
    loadingEl.classList.remove("hidden");
  }

  function hideLoading() {
    if (loadingEl) loadingEl.classList.add("hidden");
  }

  function clearCanvas() {
    pendingImg.onload = null;
    if (canvasEl && ctx2d) {
      ctx2d.clearRect(0, 0, canvasEl.width, canvasEl.height);
      canvasEl.width = 0;
      canvasEl.height = 0;
    }
  }

  function closeWs() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    wsOpened = false;
    pendingMsgs = [];
    if (ws) {
      try { ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.onerror = null; ws.close(); } catch (_) {}
      ws = null;
    }
    wsSid = null;
  }

  function sendWs(payload) {
    if (!ws) return false;
    if (ws.readyState === 1) {
      try { ws.send(JSON.stringify(payload)); return true; } catch (_) { return false; }
    }
    if (ws.readyState === 0) {
      pendingMsgs.push(payload);
      return true;
    }
    return false;
  }

  function ensureWs() {
    var sid = activeSid();
    var tok = activeToken();
    if (!sid || !tok || !panelVisible()) {
      closeWs();
      return;
    }
    if (ws && wsSid === sid && (ws.readyState === 0 || ws.readyState === 1)) return;
    closeWs();
    wsSid = sid;
    wsOpened = false;
    var connSid = sid;
    var proto = location.protocol === "https:" ? "wss:" : "ws:";
    var url = proto + "//" + location.host + "/ws/browser/" + encodeURIComponent(sid) + "?token=" + encodeURIComponent(tok);
    try {
      ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
    } catch (_) { return; }

    ws.onopen = function () {
      if (connSid !== activeSid() || !ws || ws.readyState !== 1) return;
      wsOpened = true;
      var q = pendingMsgs.slice();
      pendingMsgs = [];
      q.forEach(function (m) {
        try { ws.send(JSON.stringify(m)); } catch (_) {}
      });
      scheduleViewportSync();
    };

    ws.onmessage = function (ev) {
      if (connSid !== activeSid()) return;
      if (ev.data instanceof ArrayBuffer) {
        handleBinaryFrame(ev.data, connSid);
        return;
      }
      var msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "frame") {
        handleFrame(msg, connSid);
      } else if (msg.type === "state") {
        handleState(msg);
      } else if (msg.type === "inspect_hit") {
        renderInspectBox(msg);
      } else if (msg.type === "inspect_picked") {
        applyPickedElement(msg);
      } else if (msg.type === "error") {
        hideLoading();
        if (typeof toast === "function") toast(msg.message || "浏览器操作失败", "error");
      }
    };
    ws.onclose = function () {
      var wasOpen = wsOpened;
      ws = null;
      wsOpened = false;
      if (!wasOpen && isOpen && connSid === activeSid()) {
        showLoading("实时画面通道未就绪（若刚更新代码，请重启后端服务后刷新页面）");
      }
      if (panelVisible() && activeSid() === connSid) {
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(ensureWs, 1500);
      }
    };
  }

  function handleState(st) {
    isOpen = !!st.open;
    isManual = !!st.manual;
    takeoverReason = typeof st.takeover_reason === "string" ? st.takeover_reason : "";
    if (st.transport) transportMode = String(st.transport);
    if (st.scope) currentScope = st.scope;
    if (typeof st.workspace_name === "string") currentWsName = st.workspace_name;
    if (st.url) {
      currentUrl = st.url;
      if (document.activeElement !== addrEl && addrEl) addrEl.value = st.url;
    }
    if (st.title) currentTitle = st.title;
    if (isOpen && st.url && st.url !== "about:blank" && st.url !== lastRecordedUrl) {
      lastRecordedUrl = st.url;
      recordVisit(st.url, st.title);
    }
    if (!isOpen) {
      lastRecordedUrl = "";
      hideLoading();
    }
    if (Array.isArray(st.timeline)) lastTimeline = st.timeline;
    if (Array.isArray(st.network)) lastNetwork = st.network;
    if (Array.isArray(st.logs)) lastLogs = st.logs;
    if (Array.isArray(st.refs)) lastRefs = st.refs;
    if (st.action_event && st.action_event.ts && st.action_event.ts !== lastActionTs) {
      lastActionTs = st.action_event.ts;
      renderAgentCursor(st.action_event);
    }
    syncViews();
    renderSomBadges();
    renderInspector();
  }

  function handleBinaryFrame(buf, connSid) {
    if (!buf || buf.byteLength < 10 || !canvasEl || !ctx2d) return;
    // 5 字节头：[flags(1B: 0=jpeg, 1=png), width(2B BE), height(2B BE)] + 原始图像字节
    var dv = new DataView(buf, 0, 5);
    var flags = dv.getUint8(0);
    var w = dv.getUint16(1, false) || 1280;
    var h = dv.getUint16(3, false) || 800;
    var mime = (flags === 1) ? "image/png" : "image/jpeg";
    if (!isOpen) {
      isOpen = true;
      transportMode = "async-cdp";
      syncViews();
      scheduleViewportSync();
    }
    if (imgDecoding) {
      // 无损 PNG 静帧优先保留，不被旧 JPEG 挤掉
      if (!queuedFrame || flags === 1 || queuedFrame.flags !== 1) {
        queuedFrame = { bin: buf, connSid: connSid, flags: flags };
      }
      return;
    }
    imgDecoding = true;
    frameW = w;
    frameH = h;
    var blob = new Blob([buf.slice(5)], { type: mime });
    if (typeof createImageBitmap === "function") {
      createImageBitmap(blob).then(function (bmp) {
        imgDecoding = false;
        if (!connSid || connSid === activeSid()) {
          if (canvasEl.width !== bmp.width || canvasEl.height !== bmp.height) {
            canvasEl.width = bmp.width;
            canvasEl.height = bmp.height;
          }
          ctx2d.drawImage(bmp, 0, 0);
          hideLoading();
        }
        try { bmp.close(); } catch (_) {}
        if (queuedFrame) {
          var next = queuedFrame;
          queuedFrame = null;
          if (next.bin) handleBinaryFrame(next.bin, next.connSid);
          else handleFrame(next.msg, next.connSid);
        }
      }).catch(function () {
        imgDecoding = false;
        queuedFrame = null;
      });
    } else {
      var objUrl = URL.createObjectURL(blob);
      pendingImg.onload = function () {
        URL.revokeObjectURL(objUrl);
        imgDecoding = false;
        if (!connSid || connSid === activeSid()) {
          var drawW = pendingImg.naturalWidth || frameW;
          var drawH = pendingImg.naturalHeight || frameH;
          if (canvasEl.width !== drawW || canvasEl.height !== drawH) {
            canvasEl.width = drawW;
            canvasEl.height = drawH;
          }
          ctx2d.drawImage(pendingImg, 0, 0, drawW, drawH);
          hideLoading();
        }
        if (queuedFrame) {
          var next = queuedFrame;
          queuedFrame = null;
          if (next.bin) handleBinaryFrame(next.bin, next.connSid);
          else handleFrame(next.msg, next.connSid);
        }
      };
      pendingImg.src = objUrl;
    }
  }

  function scheduleViewportSync() {
    if (mobileMode || !liveEl || !wsOpened || !isOpen) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      if (mobileMode || !liveEl || !wsOpened || !isOpen) return;
      var r = liveEl.getBoundingClientRect();
      var w = Math.max(480, Math.min(1920, Math.round(r.width)));
      var h = Math.max(360, Math.min(1400, Math.round(r.height)));
      if (w < 100 || h < 100) return;
      var key = w + "x" + h;
      if (key === lastSyncedVp) return;
      lastSyncedVp = key;
      sendWs({ type: "viewport", width: w, height: h });
    }, 140);
  }

  function handleFrame(msg, connSid) {
    // 轻量视频帧路径：如果只带 b64/width/height（CDP 零阻塞推帧），绝不触发昂贵的 state/DOM 重建
    if (msg.url !== undefined || msg.logs !== undefined || msg.timeline !== undefined || msg.manual !== undefined) {
      handleState(msg);
    } else if (!isOpen) {
      isOpen = true;
      if (msg.transport) transportMode = String(msg.transport);
      syncViews();
    }
    if (!msg.b64 || !canvasEl || !ctx2d) return;
    if (imgDecoding) {
      queuedFrame = { msg: msg, connSid: connSid };
      return;
    }
    imgDecoding = true;
    frameW = msg.width || 1280;
    frameH = msg.height || 800;
    pendingImg.onload = function () {
      imgDecoding = false;
      if (!connSid || connSid === activeSid()) {
        var drawW = pendingImg.naturalWidth || frameW;
        var drawH = pendingImg.naturalHeight || frameH;
        if (canvasEl.width !== drawW || canvasEl.height !== drawH) {
          canvasEl.width = drawW;
          canvasEl.height = drawH;
        }
        ctx2d.drawImage(pendingImg, 0, 0, drawW, drawH);
        hideLoading();
      }
      if (queuedFrame) {
        var next = queuedFrame;
        queuedFrame = null;
        handleFrame(next.msg, next.connSid);
      }
    };
    pendingImg.onerror = function () {
      imgDecoding = false;
      queuedFrame = null;
    };
    pendingImg.src = "data:image/jpeg;base64," + msg.b64;
  }

  function renderAgentCursor(ev) {
    if (!cursorEl || !canvasEl || !isOpen) return;
    var r = canvasEl.getBoundingClientRect();
    if (!r.width || !r.height) return;
    var sx = r.width / frameW;
    var sy = r.height / frameH;
    var cx = r.width * 0.5;
    var cy = 44;
    if (ev.rect && typeof ev.rect.x === "number") {
      cx = Math.max(12, Math.min(r.width - 12, (ev.rect.x + (ev.rect.w || 0) / 2) * sx));
      cy = Math.max(12, Math.min(r.height - 12, (ev.rect.y + (ev.rect.h || 0) / 2) * sy));
    }
    cursorEl.style.left = Math.round(cx) + "px";
    cursorEl.style.top = Math.round(cy) + "px";
    if (cursorLabelEl) cursorLabelEl.textContent = ev.label || ev.action || "";
    cursorEl.classList.remove("hidden", "clicking");
    void cursorEl.offsetWidth;
    cursorEl.classList.add("clicking");
    clearTimeout(cursorHideTimer);
    cursorHideTimer = setTimeout(function () {
      cursorEl?.classList.add("hidden");
    }, 3200);
  }

  function renderSomBadges() {
    if (!somLayerEl || !canvasEl) return;
    if (!showSom || !isOpen || !lastRefs.length) {
      somLayerEl.classList.add("hidden");
      somLayerEl.replaceChildren();
      return;
    }
    var r = canvasEl.getBoundingClientRect();
    if (!r.width || !r.height) return;
    var sx = r.width / frameW;
    var sy = r.height / frameH;
    somLayerEl.classList.remove("hidden");
    somLayerEl.replaceChildren();
    lastRefs.forEach(function (item) {
      if (!item || !item.rect || !item.ref) return;
      var tag = document.createElement("span");
      tag.className = "bv-som-tag";
      tag.textContent = item.ref;
      tag.style.left = Math.max(2, Math.round(item.rect.x * sx)) + "px";
      tag.style.top = Math.max(2, Math.round(item.rect.y * sy)) + "px";
      somLayerEl.appendChild(tag);
    });
  }

  function syncViews() {
    if (!homeEl || !liveEl || !ctrlBarEl) return;
    homeEl.classList.toggle("hidden", isOpen);
    liveEl.classList.toggle("hidden", !isOpen);
    ctrlBarEl.classList.toggle("hidden", !isOpen);
    if (sidebarDotEl) {
      sidebarDotEl.classList.toggle("hidden", !isOpen);
      sidebarDotEl.classList.toggle("warn", isOpen && isManual && !!takeoverReason);
    }
    if (isOpen) {
      var waitingTakeover = isManual && !!takeoverReason;
      ctrlBarEl.classList.toggle("is-manual", isManual);
      ctrlBarEl.classList.toggle("is-takeover", waitingTakeover);
      ctrlDotEl.className = "bv-ctrl-dot" + (waitingTakeover ? " takeover" : (isManual ? " manual" : ""));
      var scopePrefix = currentScope === "workspace"
        ? ("工作区" + (currentWsName ? "「" + currentWsName + "」" : "") + "共享登录态")
        : "当前会话独立沙箱";
      if (waitingTakeover) {
        ctrlTextEl.textContent = "等待人工接管：" + takeoverReason;
        ctrlBtnEl.textContent = "已完成，交回 Agent";
      } else if (isManual) {
        ctrlTextEl.textContent = "你正在手动操作浏览器（Agent 暂停等待）";
        ctrlBtnEl.textContent = "交回 Agent";
      } else {
        var modeTag = transportMode === "async-cdp" ? " · 异步 CDP 2×" : (transportMode === "cdp" ? " · CDP 实时流" : "");
        ctrlTextEl.textContent = scopePrefix + modeTag + " · 点击画面可直接操作";
        ctrlBtnEl.textContent = "接管操作";
      }
    }
    var hintEl = panelEl ? panelEl.querySelector(".bv-home-hint") : null;
    if (hintEl) {
      var ws = activeWorkspace();
      hintEl.textContent = ws
        ? "沙箱浏览器独立运行（headless），与本机 Chrome 隔离；同一项目工作区下的会话共享登录态。"
        : "沙箱浏览器独立运行（headless），与本机 Chrome 完全隔离；未绑定工作区的会话各自独立。";
    }
    var chip = $("browser-chip");
    if (chip) { chip.hidden = !isOpen; chip.disabled = !isOpen; }
  }

  function renderInspector() {
    var tlCnt = $("bv-cnt-tl"); if (tlCnt) tlCnt.textContent = String(lastTimeline.length);
    var netCnt = $("bv-cnt-net"); if (netCnt) netCnt.textContent = String(lastNetwork.length);
    var conCnt = $("bv-cnt-con"); if (conCnt) conCnt.textContent = String(lastLogs.length);
    if (!consoleLinesEl) return;
    consoleLinesEl.replaceChildren();
    if (insTab === "timeline") {
      if (!lastTimeline.length) {
        consoleLinesEl.innerHTML = '<div class="bv-log-empty">（Agent 开始操作浏览器后，这里会实时展示每一步轨迹）</div>';
        return;
      }
      lastTimeline.forEach(function (ev) {
        var row = document.createElement("div");
        row.className = "bv-log-row";
        var badge = document.createElement("span");
        badge.className = "bv-ins-badge";
        badge.textContent = ev.action || "step";
        var txt = document.createElement("span");
        txt.textContent = ev.label || "";
        row.append(badge, txt);
        consoleLinesEl.appendChild(row);
      });
    } else if (insTab === "network") {
      if (!lastNetwork.length) {
        consoleLinesEl.innerHTML = '<div class="bv-log-empty">（暂无 XHR / Fetch / API 请求记录）</div>';
        return;
      }
      lastNetwork.forEach(function (n) {
        var row = document.createElement("div");
        row.className = "bv-log-row" + (n.status >= 400 ? " lvl-error" : "");
        var st = document.createElement("span");
        st.className = "bv-ins-status " + (n.status >= 400 ? "err" : "ok");
        st.textContent = String(n.status || "");
        var txt = document.createElement("span");
        txt.textContent = (n.method || "GET") + " " + (n.url || "");
        row.append(st, txt);
        consoleLinesEl.appendChild(row);
      });
    } else {
      if (!lastLogs.length) {
        consoleLinesEl.innerHTML = '<div class="bv-log-empty">（暂无控制台或网络异常日志）</div>';
        return;
      }
      lastLogs.forEach(function (l) {
        var row = document.createElement("div");
        row.className = "bv-log-row lvl-" + (l.level || "info");
        row.textContent = "[" + (l.level || "info").toUpperCase() + "] " + (l.text || "");
        consoleLinesEl.appendChild(row);
      });
    }
    consoleLinesEl.scrollTop = consoleLinesEl.scrollHeight;
  }

  function renderLogs(logs) {
    lastLogs = Array.isArray(logs) ? logs : [];
    renderInspector();
  }

  function navigateTo(rawUrl) {
    var sid = activeSid();
    if (!sid) {
      if (typeof toast === "function") toast("请先进入或创建一个任务会话再使用沙箱浏览器", "error");
      return;
    }
    var url = (rawUrl || "").trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) url = "http://" + url;
    if (addrEl) addrEl.value = url;
    showLoading("正在打开 " + url + " …");
    isOpen = true;
    syncViews();
    ensureWs();
    if (!sendWs({ type: "open", url: url })) {
      showLoading("实时画面通道未连接，请刷新或重启后端服务");
    }
  }

  // ---------- 画布坐标换算与交互转发 ----------
  function canvasCoords(e) {
    var r = canvasEl.getBoundingClientRect();
    if (!r.width || !r.height) return { x: 0, y: 0 };
    var x = ((e.clientX - r.left) / r.width) * frameW;
    var y = ((e.clientY - r.top) / r.height) * frameH;
    return { x: Math.max(0, Math.min(frameW, x)), y: Math.max(0, Math.min(frameH, y)) };
  }

  function renderInspectBox(hit) {
    if (!inspectBoxEl || !inspectMode) return;
    if (!hit || !hit.found || !hit.rect) {
      inspectBoxEl.classList.add("hidden");
      return;
    }
    var r = canvasEl.getBoundingClientRect();
    var sx = r.width / frameW;
    var sy = r.height / frameH;
    inspectBoxEl.classList.remove("hidden");
    inspectBoxEl.style.left = Math.round(hit.rect.x * sx) + "px";
    inspectBoxEl.style.top = Math.round(hit.rect.y * sy) + "px";
    inspectBoxEl.style.width = Math.max(4, Math.round(hit.rect.w * sx)) + "px";
    inspectBoxEl.style.height = Math.max(4, Math.round(hit.rect.h * sy)) + "px";
    inspectLabelEl.textContent = hit.selector || hit.tag || "element";
  }

  function applyPickedElement(hit) {
    inspectMode = false;
    if (inspectBtnEl) inspectBtnEl.classList.remove("active");
    if (inspectBoxEl) inspectBoxEl.classList.add("hidden");
    if (canvasEl) canvasEl.style.cursor = "";
    if (!hit || !hit.found) return;
    var inp = $("input");
    if (!inp) return;
    var snippet = "页面元素 `" + (hit.selector || hit.tag) + "`" +
      (hit.text ? "（文本：「" + hit.text + "」）" : "") +
      (currentUrl ? "，所在页面 " + currentUrl : "") + "：";
    inp.value = inp.value ? (inp.value.trimEnd() + "\n" + snippet) : snippet;
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.focus();
    if (typeof toast === "function") toast("已拾取元素并填入对话框");
  }

  function bindEvents() {
    var navForm = $("browser-navigate");
    if (navForm) {
      navForm.addEventListener("submit", function (e) {
        e.preventDefault();
        navigateTo(addrEl ? addrEl.value : "");
      });
    }
    $("bv-back")?.addEventListener("click", function () { sendWs({ type: "back" }); });
    $("bv-fwd")?.addEventListener("click", function () { sendWs({ type: "forward" }); });
    $("bv-reload")?.addEventListener("click", function () { sendWs({ type: "reload" }); });

    deviceBtnEl?.addEventListener("click", function () {
      mobileMode = !mobileMode;
      deviceBtnEl.classList.toggle("active", mobileMode);
      if (stageEl) stageEl.classList.toggle("is-mobile", mobileMode);
      sendWs({ type: "viewport", mode: mobileMode ? "mobile" : "desktop" });
    });

    inspectBtnEl?.addEventListener("click", function () {
      if (!isOpen) {
        if (typeof toast === "function") toast("请先打开一个网页再使用元素拾取");
        return;
      }
      inspectMode = !inspectMode;
      inspectBtnEl.classList.toggle("active", inspectMode);
      if (inspectBoxEl) inspectBoxEl.classList.add("hidden");
      if (canvasEl) canvasEl.style.cursor = inspectMode ? "crosshair" : "";
    });

    ctrlBtnEl?.addEventListener("click", function () {
      sendWs({ type: isManual ? "release" : "takeover" });
    });

    $("bv-more")?.addEventListener("click", function (e) {
      e.stopPropagation();
      menuEl?.classList.toggle("hidden");
    });
    document.addEventListener("click", function () { menuEl?.classList.add("hidden"); });
    menuEl?.querySelectorAll("[data-bv-act]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var act = btn.dataset.bvAct;
        menuEl?.classList.add("hidden");
        if (act === "console") {
          consoleEl?.classList.toggle("hidden");
        } else if (act === "home") {
          isOpen = false;
          syncViews();
        } else if (act === "shot") {
          var inp = $("input");
          if (inp && currentUrl) {
            var ref = "当前沙箱浏览器页面：" + (currentTitle ? currentTitle + " " : "") + currentUrl;
            inp.value = inp.value ? (inp.value.trimEnd() + "\n" + ref) : ref;
            inp.dispatchEvent(new Event("input", { bubbles: true }));
            inp.focus();
            if (typeof toast === "function") toast("已将页面信息填入对话框");
          }
        } else if (act === "close") {
          sendWs({ type: "close" });
          isOpen = false;
          currentUrl = "";
          if (addrEl) addrEl.value = "";
          syncViews();
        }
      });
    });

    $("bv-console-close")?.addEventListener("click", function () {
      consoleEl?.classList.add("hidden");
      inspectorBtnEl?.classList.remove("active");
    });
    $("bv-console-clear")?.addEventListener("click", function () {
      sendWs({ type: "clear_logs" });
      lastTimeline = [];
      lastNetwork = [];
      lastLogs = [];
      renderInspector();
    });
    somBtnEl?.addEventListener("click", function () {
      showSom = !showSom;
      somBtnEl.classList.toggle("active", showSom);
      renderSomBadges();
    });
    inspectorBtnEl?.addEventListener("click", function () {
      if (!consoleEl) return;
      var willShow = consoleEl.classList.contains("hidden");
      consoleEl.classList.toggle("hidden", !willShow);
      inspectorBtnEl.classList.toggle("active", willShow);
      if (willShow) renderInspector();
    });
    panelEl?.querySelectorAll("[data-bv-ins]").forEach(function (tab) {
      tab.addEventListener("click", function () {
        insTab = tab.dataset.bvIns || "timeline";
        panelEl.querySelectorAll("[data-bv-ins]").forEach(function (t) {
          t.classList.toggle("active", t === tab);
        });
        renderInspector();
      });
    });

    if (canvasEl) {
      canvasEl.addEventListener("click", function (e) {
        canvasEl.focus();
        var pt = canvasCoords(e);
        if (inspectMode) {
          sendWs({ type: "inspect_pick", x: pt.x, y: pt.y });
          return;
        }
        sendWs({ type: "click", x: pt.x, y: pt.y, button: "left" });
      });
      canvasEl.addEventListener("dblclick", function (e) {
        if (inspectMode) return;
        var pt = canvasCoords(e);
        sendWs({ type: "dblclick", x: pt.x, y: pt.y, button: "left" });
      });
      canvasEl.addEventListener("pointermove", function (e) {
        if (!inspectMode) return;
        var now = Date.now();
        if (now - lastHoverSent < 80) return;
        lastHoverSent = now;
        var pt = canvasCoords(e);
        sendWs({ type: "inspect_hover", x: pt.x, y: pt.y });
      });
      canvasEl.addEventListener("wheel", function (e) {
        e.preventDefault();
        wheelPt = canvasCoords(e);
        wheelAccumY += e.deltaY;
        if (!wheelTimer) {
          wheelTimer = setTimeout(function () {
            wheelTimer = null;
            var dy = wheelAccumY;
            var pt = wheelPt;
            wheelAccumY = 0;
            if (pt && Math.abs(dy) >= 1) {
              sendWs({ type: "wheel", x: pt.x, y: pt.y, deltaY: dy });
            }
          }, 16);
        }
      }, { passive: false });
      canvasEl.addEventListener("keydown", function (e) {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape" && inspectMode) {
          inspectMode = false;
          inspectBtnEl?.classList.remove("active");
          inspectBoxEl?.classList.add("hidden");
          canvasEl.style.cursor = "";
          return;
        }
        e.preventDefault();
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          sendWs({ type: "type", text: e.key });
        } else {
          var key = e.key;
          if (e.metaKey || e.ctrlKey) key = (e.metaKey ? "Meta+" : "Control+") + e.key;
          sendWs({ type: "key", key: key });
        }
      });
      canvasEl.addEventListener("compositionend", function (e) {
        if (e.data) sendWs({ type: "type", text: e.data });
      });
      canvasEl.addEventListener("paste", function (e) {
        var text = (e.clipboardData && e.clipboardData.getData("text")) || "";
        if (text) {
          e.preventDefault();
          sendWs({ type: "type", text: text });
        }
      });
    }

    if (liveEl && typeof ResizeObserver === "function") {
      var ro = new ResizeObserver(function () {
        scheduleViewportSync();
      });
      ro.observe(liveEl);
    }

    // 监听 #browser-panel 与 #side-pane 可见性变化，自动建连/断连实时流
    var obs = new MutationObserver(function () {
      if (panelVisible()) ensureWs();
      else closeWs();
    });
    if (panelEl) obs.observe(panelEl, { attributes: true, attributeFilter: ["class"] });
    var sp = $("side-pane");
    if (sp) obs.observe(sp, { attributes: true, attributeFilter: ["class"] });
  }

  function init() {
    panelEl = $("browser-panel");
    if (!panelEl) return;
    addrEl = $("browser-address");
    homeEl = $("bv-home");
    recentListEl = $("bv-recent-list");
    liveEl = $("bv-live");
    stageEl = $("bv-stage");
    canvasEl = $("bv-canvas");
    ctx2d = canvasEl ? canvasEl.getContext("2d") : null;
    loadingEl = $("bv-loading");
    ctrlBarEl = $("bv-ctrl-bar");
    ctrlDotEl = $("bv-ctrl-dot");
    ctrlTextEl = $("bv-ctrl-text");
    ctrlBtnEl = $("bv-ctrl-btn");
    deviceBtnEl = $("bv-device");
    inspectBtnEl = $("bv-inspect");
    inspectBoxEl = $("bv-inspect-box");
    inspectLabelEl = $("bv-inspect-label");
    menuEl = $("bv-menu");
    consoleEl = $("bv-console");
    consoleLinesEl = $("bv-console-lines");
    somBtnEl = $("bv-som-btn");
    somLayerEl = $("bv-som-layer");
    inspectorBtnEl = $("bv-inspector-btn");
    cursorEl = $("bv-agent-cursor");
    cursorLabelEl = $("bv-agent-cursor-label");
    sidebarDotEl = $("sidebar-browser-dot");

    renderRecent();
    renderInspector();
    bindEvents();
  }

  window.BrowserView = {
    onOpen: function () {
      renderRecent();
      if (panelVisible()) ensureWs();
    },
    onState: function (st) {
      if (st) handleState(st);
      if (panelVisible()) ensureWs();
    },
    onSessionChange: function () {
      closeWs();
      clearCanvas();
      isOpen = false;
      isManual = false;
      inspectMode = false;
      currentUrl = "";
      currentTitle = "";
      currentScope = "session";
      currentWsName = "";
      if (addrEl) addrEl.value = "";
      if (inspectBtnEl) inspectBtnEl.classList.remove("active");
      if (inspectBoxEl) inspectBoxEl.classList.add("hidden");
      if (canvasEl) canvasEl.style.cursor = "";
      hideLoading();
      renderLogs([]);
      renderRecent();
      syncViews();
      if (panelVisible()) ensureWs();
    },
    openUrl: navigateTo,
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
