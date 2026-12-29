/* 执行引擎切换与外部 CLI 管理器（内置 Agent / Claude Code / Codex / ⚡ 双路会诊）
 * =========================================================================
 * - 启动自动探测 /api/cli/engines（缺失引擎静默降级，支持一键安装到 .cli-tools/）
 * - 外部 CLI 直接复用系统模型中心已配置的供应商与模型（按协议自动匹配）
 * - 暴露 window.CliEngines.getSubmitParams() 供 app.js 发送消息时透传
 */
(function () {
  "use strict";

  var PREF_MAP_KEY = "cli_engine_session_prefs_v1";
  var MAX_SAVED_SESSIONS = 200;
  var engines = [];
  var loaded = false;
  var boundSid = (typeof currentSession !== "undefined" && currentSession) ? String(currentSession) : null;
  var pref = loadPrefFor(boundSid);

  function $(id) { return document.getElementById(id); }

  function defaultPref() {
    return {
      mode: "builtin",
      cli_engine: pickDefaultDualCli(),
      cli_provider_id: "",
      cli_model: "",
    };
  }

  function readPrefMap() {
    try {
      var raw = localStorage.getItem(PREF_MAP_KEY);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
      }
    } catch (_) {}
    return {};
  }

  function writePrefMap(map) {
    try {
      var keys = Object.keys(map);
      if (keys.length > MAX_SAVED_SESSIONS) {
        keys.slice(0, keys.length - MAX_SAVED_SESSIONS).forEach(function (k) {
          delete map[k];
        });
      }
      localStorage.setItem(PREF_MAP_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function normalizePref(p) {
    var changed = false;
    if (!p || typeof p !== "object") {
      return { pref: defaultPref(), changed: true };
    }
    var out = {
      mode: String(p.mode || "builtin"),
      cli_engine: String(p.cli_engine || pickDefaultDualCli()),
      cli_provider_id: String(p.cli_provider_id || ""),
      cli_model: String(p.cli_model || ""),
    };
    if (loaded) {
      var curDual = findEngine(out.cli_engine);
      if (!curDual || !curDual.installed || curDual.auth_ready === false) {
        var bestDual = pickDefaultDualCli();
        if (bestDual && bestDual !== out.cli_engine) {
          out.cli_engine = bestDual;
          out.cli_provider_id = "";
          out.cli_model = "";
          changed = true;
        }
      }
      if (out.mode !== "builtin") {
        var targetId = out.mode === "dual" ? (out.cli_engine || pickDefaultDualCli()) : out.mode;
        var target = findEngine(targetId);
        if (!target || !target.installed || (out.mode === "dual" && target.auth_ready === false)) {
          if (out.mode === "dual") {
            var nextDual = engines.find(isEngineReady);
            if (nextDual) {
              out.cli_engine = nextDual.id;
            } else {
              out.mode = "builtin";
            }
          } else {
            out.mode = "builtin";
          }
          changed = true;
        }
      }
    }
    return { pref: out, changed: changed };
  }

  function loadPrefFor(sid) {
    if (!sid) return defaultPref();
    var map = readPrefMap();
    var entry = map[String(sid)];
    if (!entry || typeof entry !== "object") return defaultPref();
    return normalizePref(entry).pref;
  }

  function savePref() {
    if (!boundSid) return;
    var map = readPrefMap();
    // 刷新写入顺序，便于超出 MAX_SAVED_SESSIONS 时淘汰最早条目
    delete map[boundSid];
    map[boundSid] = {
      mode: pref.mode,
      cli_engine: pref.cli_engine,
      cli_provider_id: pref.cli_provider_id,
      cli_model: pref.cli_model,
    };
    writePrefMap(map);
  }

  function findEngine(id) {
    return engines.find(function (e) { return e.id === id; }) || null;
  }

  function isEngineReady(eng) {
    return !!(eng && eng.installed && eng.auth_ready !== false);
  }

  function pickDefaultDualCli() {
    var ready = engines.filter(isEngineReady);
    var claude = ready.find(function (e) { return e.id === "claude"; });
    if (claude) return claude.id;
    if (ready.length) return ready[0].id;
    var anyInstalled = engines.find(function (e) { return e.installed; });
    return anyInstalled ? anyInstalled.id : "claude";
  }

  function activeCliId() {
    return pref.mode === "dual" ? (pref.cli_engine || pickDefaultDualCli()) : pref.mode;
  }

  function syncChip() {
    var chip = $("engine-chip");
    var label = $("engine-label");
    if (!chip || !label) return;
    var fallbackNames = { claude: "Claude Code", codex: "Codex", gemini: "Gemini" };
    if (pref.mode === "dual") {
      var sub = findEngine(pref.cli_engine);
      var subName = sub ? sub.name.replace(" CLI", "") : (fallbackNames[pref.cli_engine] || pref.cli_engine);
      label.textContent = "双路·" + subName;
      chip.classList.add("is-active", "is-dual");
    } else if (pref.mode !== "builtin") {
      var eng = findEngine(pref.mode);
      label.textContent = eng ? eng.name : (fallbackNames[pref.mode] || pref.mode);
      chip.classList.add("is-active");
      chip.classList.remove("is-dual");
    } else {
      label.textContent = "内置";
      chip.classList.remove("is-active", "is-dual");
    }
  }

  async function fetchEngines(force) {
    if (typeof api !== "function") return;
    try {
      var data = await api("/api/cli/engines" + (force ? "?refresh=1" : ""));
      engines = Array.isArray(data && data.engines) ? data.engines : [];
      loaded = true;
      var norm = normalizePref(pref);
      pref = norm.pref;
      if (boundSid && norm.changed) savePref();
      syncChip();
      renderPopover();
    } catch (_) {
      // 未登录或接口暂不可用时静默保持默认内置模式
    }
  }

  function renderPopover() {
    var pop = $("engine-pop");
    if (!pop) return;
    pop.replaceChildren();

    var head = document.createElement("div");
    head.className = "ep-head";
    head.innerHTML = '<span>执行引擎与双路会诊</span>';
    var refBtn = document.createElement("button");
    refBtn.type = "button";
    refBtn.className = "ep-ref-btn";
    refBtn.textContent = "↻ 重新探测";
    refBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      refBtn.textContent = "探测中…";
      fetchEngines(true);
    });
    head.appendChild(refBtn);
    pop.appendChild(head);

    var list = document.createElement("div");
    list.className = "ep-list";

    // 1. 内置 Agent（永远可用）
    list.appendChild(makeOptionRow({
      id: "builtin",
      title: "内置 Agent（默认）",
      desc: "本系统原生引擎，快、省 token，支持全部工具与会话记忆",
      ready: true,
      badge: "默认",
      active: pref.mode === "builtin",
      onSelect: function () {
        pref.mode = "builtin";
        savePref();
        syncChip();
        closePop();
      },
    }));

    // 2. 双路交叉会诊（内置 Agent + 外部 CLI 并行 → 互审 → 主 Agent 实证裁决）
    var readyClis = engines.filter(function (e) { return e.installed; });
    var authReadyClis = readyClis.filter(isEngineReady);
    list.appendChild(makeOptionRow({
      id: "dual",
      title: "⚡ 双路交叉会诊",
      desc: "内置 Agent + 外部 CLI 并行查证 → 互审 1 轮 → 主 Agent 验收交 1 份定稿",
      ready: authReadyClis.length > 0,
      badge: authReadyClis.length > 0 ? "防幻觉" : (readyClis.length > 0 ? "需配置鉴权" : "需安装 CLI"),
      active: pref.mode === "dual",
      onSelect: function () {
        if (!authReadyClis.length) return;
        pref.mode = "dual";
        var cur = findEngine(pref.cli_engine);
        if (!isEngineReady(cur)) {
          pref.cli_engine = pickDefaultDualCli();
          pref.cli_provider_id = "";
          pref.cli_model = "";
        }
        savePref();
        syncChip();
        renderPopover();
      },
    }));

    // 3. 各外部 CLI 引擎（单路切换 / 未安装可一键隔离安装）
    var sep = document.createElement("div");
    sep.className = "ep-sep";
    sep.textContent = "本机外部 Agent CLI（自动挂载 MCP 数据库工作台）";
    list.appendChild(sep);

    engines.forEach(function (eng) {
      var authMissing = !!(eng.installed && eng.auth_ready === false);
      var rowDesc = !eng.installed
        ? "新设备未安装（不影响启动，可一键安装到 .cli-tools/）"
        : authMissing
          ? ((eng.version || "已安装") + " · " + (eng.auth_hint || "需先配置鉴权"))
          : ((eng.version || "已就绪") + " · 协议: " + eng.api_format);
      var rowBadge = !eng.installed
        ? (eng.installing ? "安装中…" : "未安装")
        : authMissing ? "需配置鉴权" : "已就绪";
      var row = makeOptionRow({
        id: eng.id,
        title: eng.name,
        desc: rowDesc,
        ready: !!eng.installed && !authMissing,
        badge: rowBadge,
        active: pref.mode === eng.id,
        installBtn: !eng.installed && !eng.installing ? eng.id : "",
        onSelect: function () {
          if (!eng.installed || authMissing) return;
          // 仅切换单路模式，不覆写双路会诊默认外部 CLI（pref.cli_engine）
          pref.mode = eng.id;
          savePref();
          syncChip();
          renderPopover();
        },
      });
      list.appendChild(row);
    });

    pop.appendChild(list);

    // 4. 选中外部 CLI 或双路会诊时，展示系统已配置模型选择器
    if (pref.mode !== "builtin" && readyClis.length) {
      var cfg = document.createElement("div");
      cfg.className = "ep-cfg";

      if (pref.mode === "dual" && readyClis.length > 1) {
        var r1 = document.createElement("label");
        r1.className = "ep-field";
        r1.innerHTML = '<span>会诊外部 CLI</span>';
        var selCli = document.createElement("select");
        readyClis.forEach(function (e) {
          var opt = document.createElement("option");
          opt.value = e.id;
          var authSuffix = e.auth_ready === false ? "（需配置鉴权）" : "";
          opt.textContent = e.name + (e.version ? " (" + e.version + ")" : "") + authSuffix;
          if (e.id === pref.cli_engine) opt.selected = true;
          selCli.appendChild(opt);
        });
        selCli.addEventListener("change", function () {
          pref.cli_engine = selCli.value;
          pref.cli_provider_id = "";
          pref.cli_model = "";
          savePref();
          syncChip();
          renderPopover();
        });
        r1.appendChild(selCli);
        cfg.appendChild(r1);
      }

      var curEng = findEngine(activeCliId());
      var models = (curEng && Array.isArray(curEng.compatible_models)) ? curEng.compatible_models : [];
      var r2 = document.createElement("label");
      r2.className = "ep-field";
      r2.innerHTML = '<span>CLI 使用的系统模型</span>';
      var selMod = document.createElement("select");
      var defOpt = document.createElement("option");
      defOpt.value = "";
      defOpt.textContent = models.length ? ("自动匹配（" + models[0].provider_name + " / " + models[0].model + "）") : "使用 CLI 自身默认配置";
      selMod.appendChild(defOpt);
      models.forEach(function (m) {
        var opt = document.createElement("option");
        opt.value = m.provider_id + "::" + m.model;
        opt.textContent = m.provider_name + " / " + m.model;
        if (pref.cli_provider_id === m.provider_id && pref.cli_model === m.model) opt.selected = true;
        selMod.appendChild(opt);
      });
      selMod.addEventListener("change", function () {
        if (!selMod.value) {
          pref.cli_provider_id = "";
          pref.cli_model = "";
        } else {
          var parts = selMod.value.split("::");
          pref.cli_provider_id = parts[0] || "";
          pref.cli_model = parts[1] || "";
        }
        savePref();
      });
      r2.appendChild(selMod);
      cfg.appendChild(r2);

      var note = document.createElement("div");
      note.className = "ep-note";
      note.textContent = "密钥仅在子进程内存透传不落盘 · 本地 MCP 数据库工作台自动挂载";
      cfg.appendChild(note);
      pop.appendChild(cfg);
    }
  }

  function makeOptionRow(opts) {
    var row = document.createElement("div");
    row.className = "ep-row" + (opts.active ? " active" : "") + (opts.ready ? "" : " disabled");
    var main = document.createElement("div");
    main.className = "ep-row-main";
    var top = document.createElement("div");
    top.className = "ep-row-top";
    var dot = document.createElement("span");
    dot.className = "ep-dot" + (opts.ready ? " ok" : "");
    var t = document.createElement("span");
    t.className = "ep-row-title";
    t.textContent = opts.title;
    var badge = document.createElement("span");
    badge.className = "ep-badge" + (opts.ready ? " ok" : "");
    badge.textContent = opts.badge;
    top.append(dot, t, badge);

    var desc = document.createElement("div");
    desc.className = "ep-row-desc";
    desc.textContent = opts.desc;
    main.append(top, desc);
    row.appendChild(main);

    if (opts.installBtn) {
      var ibtn = document.createElement("button");
      ibtn.type = "button";
      ibtn.className = "ep-install-btn";
      ibtn.textContent = "一键安装";
      ibtn.addEventListener("click", async function (e) {
        e.stopPropagation();
        ibtn.disabled = true;
        ibtn.textContent = "安装中…";
        try {
          var r = await api("/api/cli/engines/install", {
            method: "POST",
            body: JSON.stringify({ engine_id: opts.installBtn }),
          });
          if (r && r.ok) {
            if (typeof toast === "function") toast("已安装 " + opts.title + " 到项目隔离目录");
          } else {
            if (typeof toast === "function") toast("安装失败：" + ((r && r.error) || "未知错误"), "error");
          }
        } catch (err) {
          if (typeof toast === "function") toast("安装失败：" + (err && err.message ? err.message : err), "error");
        }
        await fetchEngines(true);
      });
      row.appendChild(ibtn);
    } else if (opts.ready) {
      row.addEventListener("click", function (e) {
        e.stopPropagation();
        opts.onSelect();
      });
    }
    return row;
  }

  function closePop() {
    var pop = $("engine-pop");
    if (pop) pop.classList.add("hidden");
  }

  function openPop() {
    var pop = $("engine-pop");
    var chip = $("engine-chip");
    if (!pop || !chip) return;
    if (!loaded) void fetchEngines(false);
    renderPopover();
    pop.classList.remove("hidden");
    var r = chip.getBoundingClientRect();
    var popW = 360;
    var left = Math.max(12, Math.min(window.innerWidth - popW - 12, r.right - popW));
    pop.style.left = left + "px";
    pop.style.bottom = (window.innerHeight - r.top + 8) + "px";
  }

  function init() {
    var chip = $("engine-chip");
    if (!chip) return;
    syncChip();
    chip.addEventListener("click", function (e) {
      e.stopPropagation();
      var pop = $("engine-pop");
      if (pop && !pop.classList.contains("hidden")) closePop();
      else openPop();
    });
    document.addEventListener("click", function (e) {
      var pop = $("engine-pop");
      if (!pop || pop.classList.contains("hidden")) return;
      if (!pop.contains(e.target) && e.target !== chip) closePop();
    });
    // 延迟轻探测（待登录 token 就绪）
    setTimeout(function () {
      if (typeof authToken !== "undefined" && authToken) void fetchEngines(false);
    }, 600);
  }

  window.CliEngines = {
    refresh: function (force) { return fetchEngines(!!force); },
    setSession: function (sid) {
      boundSid = sid ? String(sid) : null;
      pref = loadPrefFor(boundSid);
      syncChip();
      var pop = $("engine-pop");
      if (pop && !pop.classList.contains("hidden")) renderPopover();
    },
    adoptSession: function (sid) {
      boundSid = sid ? String(sid) : null;
      if (boundSid) savePref();
      syncChip();
    },
    getSubmitParams: function () {
      if (pref.mode === "builtin") return {};
      var out = { engine: pref.mode };
      if (pref.mode === "dual") out.cli_engine = pref.cli_engine || pickDefaultDualCli();
      if (pref.cli_provider_id) out.cli_provider_id = pref.cli_provider_id;
      if (pref.cli_model) out.cli_model = pref.cli_model;
      return out;
    },
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
