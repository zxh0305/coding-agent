/* 全局命令面板（Cmd+K / Ctrl+K）与一键深浅色主题切换
 * 无构建、零依赖，100% 复用现有工作台全部按钮与 SidePane / Theme API。 */
(function () {
  "use strict";

  var THEME_OPTIONS = [
    { id: "light",  label: "清晰冷灰", hint: "Cursor 风格", swatch: "#f4f5f7", dot: "#ffffff" },
    { id: "warm",   label: "暖纸护眼", hint: "Claude 风格", swatch: "#f3f1eb", dot: "#e6e2d8" },
    { id: "dark",   label: "深色模式", hint: "夜间护眼",    swatch: "#17191f", dot: "#262933" },
    { id: "system", label: "跟随系统", hint: "自动切换",    swatch: "linear-gradient(135deg,#f4f5f7 50%,#17191f 50%)", dot: "" },
  ];
  var themePopEl = null;

  function isDarkNow() {
    return !!(window.Theme && typeof window.Theme.isDark === "function" && window.Theme.isDark());
  }

  function currentThemeMode() {
    return (window.Theme && typeof window.Theme.get === "function") ? window.Theme.get() : "system";
  }

  function applyThemeChoice(mode) {
    if (!window.Theme || typeof window.Theme.set !== "function") return;
    window.Theme.set(mode);
    syncThemeButton();
    syncThemePopover();
    // 同步用户浮窗里的主题选项（如打开时）
    document.querySelectorAll(".up-theme-opt").forEach(function (el) {
      el.setAttribute("aria-checked", String(el.dataset.themeMode === currentThemeMode()));
    });
  }

  function toggleTheme() {
    applyThemeChoice(isDarkNow() ? "light" : "dark");
  }

  function closeThemePopover() {
    if (themePopEl) themePopEl.classList.add("hidden");
  }

  function syncThemePopover() {
    if (!themePopEl) return;
    var mode = currentThemeMode();
    themePopEl.querySelectorAll(".tp-opt").forEach(function (el) {
      el.classList.toggle("active", el.dataset.mode === mode);
    });
  }

  function openThemePopover(anchorBtn) {
    if (!themePopEl) {
      themePopEl = document.createElement("div");
      themePopEl.id = "theme-picker-pop";
      themePopEl.className = "theme-picker-pop hidden";
      themePopEl.setAttribute("role", "menu");
      themePopEl.innerHTML =
        '<div class="tp-title">选择外观主题</div>' +
        THEME_OPTIONS.map(function (o) {
          return '<button type="button" class="tp-opt" data-mode="' + o.id + '">' +
            '<span class="tp-swatch" style="background:' + o.swatch + '">' +
              (o.dot ? '<span class="tp-swatch-in" style="background:' + o.dot + '"></span>' : '') +
            '</span>' +
            '<span class="tp-name">' + o.label + '</span>' +
            '<span class="tp-hint">' + o.hint + '</span>' +
            '<span class="tp-check" aria-hidden="true">✓</span>' +
          '</button>';
        }).join("");
      themePopEl.querySelectorAll(".tp-opt").forEach(function (opt) {
        opt.addEventListener("click", function (e) {
          e.stopPropagation();
          applyThemeChoice(opt.dataset.mode);
          closeThemePopover();
        });
      });
      document.body.appendChild(themePopEl);
      document.addEventListener("click", function (e) {
        if (!themePopEl || themePopEl.classList.contains("hidden")) return;
        if (themePopEl.contains(e.target) || (anchorBtn && anchorBtn.contains(e.target))) return;
        closeThemePopover();
      });
      window.addEventListener("keydown", function (e) {
        if (e.key === "Escape") closeThemePopover();
      });
    }
    var willOpen = themePopEl.classList.contains("hidden");
    if (!willOpen) { closeThemePopover(); return; }
    syncThemePopover();
    themePopEl.classList.remove("hidden");
    var r = anchorBtn.getBoundingClientRect();
    var popW = themePopEl.offsetWidth || 210;
    var popH = themePopEl.offsetHeight || 176;
    var left = Math.max(8, Math.min(window.innerWidth - popW - 8, r.left - popW + r.width));
    var top = Math.max(8, r.top - popH - 8);
    themePopEl.style.left = Math.round(left) + "px";
    themePopEl.style.top = Math.round(top) + "px";
  }

  function syncThemeButton() {
    var btn = document.getElementById("theme-toggle-btn");
    if (!btn) return;
    var mode = currentThemeMode();
    var dark = isDarkNow();
    var labelMap = { light: "清晰冷灰", warm: "暖纸护眼", dark: "深色模式", system: "跟随系统" };
    btn.title = "主题：" + (labelMap[mode] || "清晰冷灰") + "（点击切换）";
    btn.setAttribute("aria-label", btn.title);
    btn.innerHTML = dark
      ? '<svg class="ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>'
      : mode === "warm"
      ? '<svg class="ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>'
      : '<svg class="ico" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
  }

  function clickIfPresent(selector) {
    var el = document.querySelector(selector);
    if (el) el.click();
  }

  function openSideTab(kind) {
    if (window.SidePane && typeof window.SidePane.open === "function") {
      window.SidePane.open(kind);
    }
  }

  function collectItems() {
    var actions = [
      { group: "快捷操作", label: "新建任务", hint: "开始新对话", run: function () { clickIfPresent("#new-task"); } },
      { group: "快捷操作", label: isDarkNow() ? "切换到浅色主题" : "切换到深色主题", hint: "Light / Dark", run: toggleTheme },
      { group: "快捷操作", label: "切换项目工作区", hint: "目录选择", run: function () { clickIfPresent("#ws-btn, #ws-chip, .ws-btn"); } },
      { group: "右侧工具面板", label: "打开真 PTY 终端", hint: "Terminal", run: function () { openSideTab("terminal"); } },
      { group: "右侧工具面板", label: "浏览工作区文件", hint: "Files", run: function () { openSideTab("files"); } },
      { group: "右侧工具面板", label: "审阅 Git 改动", hint: "Review", run: function () { openSideTab("review"); } },
      { group: "右侧工具面板", label: "查看项目文档", hint: "Docs", run: function () { openSideTab("docs"); } },
      { group: "右侧工具面板", label: "查看项目与会话记忆", hint: "Memory", run: function () { openSideTab("memory"); } },
      { group: "工作台", label: "打开数据库工作台", hint: "SQL", run: function () { clickIfPresent("#db-open, .db-open-btn"); } },
      { group: "工作台", label: "打开实验与运行记录", hint: "Experiments", run: function () { clickIfPresent("#exp-open"); } },
    ];

    // 动态读取当前侧栏任务列表，支持模糊搜索一键跳转
    var rows = document.querySelectorAll("#task-list li[data-id], #task-list .task-item");
    var seen = new Set();
    rows.forEach(function (row) {
      var titleEl = row.querySelector(".task-title, .t-title, span");
      var label = ((titleEl && titleEl.textContent) || row.textContent || "").trim().replace(/\s+/g, " ");
      if (!label || seen.has(label)) return;
      seen.add(label);
      actions.push({
        group: "最近任务",
        label: label.slice(0, 64),
        hint: "切换会话",
        run: function () { row.click(); },
      });
    });
    return actions;
  }

  var overlay = null;
  var inputEl = null;
  var listEl = null;
  var filtered = [];
  var activeIdx = 0;

  function closePalette() {
    if (!overlay) return;
    overlay.classList.add("hidden");
  }

  function renderList() {
    if (!listEl) return;
    var q = (inputEl.value || "").trim().toLowerCase();
    var all = collectItems();
    filtered = q
      ? all.filter(function (it) {
          return (it.label + " " + it.group + " " + (it.hint || "")).toLowerCase().indexOf(q) !== -1;
        })
      : all.slice(0, 18);
    if (activeIdx >= filtered.length) activeIdx = 0;

    listEl.replaceChildren();
    if (!filtered.length) {
      var empty = document.createElement("div");
      empty.className = "cmdp-empty";
      empty.textContent = "没有匹配结果";
      listEl.appendChild(empty);
      return;
    }

    var lastGroup = "";
    filtered.forEach(function (it, idx) {
      if (it.group !== lastGroup) {
        lastGroup = it.group;
        var gh = document.createElement("div");
        gh.className = "cmdp-group";
        gh.textContent = lastGroup;
        listEl.appendChild(gh);
      }
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cmdp-item" + (idx === activeIdx ? " active" : "");
      btn.innerHTML = '<span class="cmdp-label"></span><span class="cmdp-hint"></span>';
      btn.querySelector(".cmdp-label").textContent = it.label;
      btn.querySelector(".cmdp-hint").textContent = it.hint || "";
      btn.addEventListener("mouseenter", function () {
        activeIdx = idx;
        updateActiveClass();
      });
      btn.addEventListener("click", function () {
        closePalette();
        it.run();
      });
      listEl.appendChild(btn);
    });
  }

  function updateActiveClass() {
    if (!listEl) return;
    var btns = listEl.querySelectorAll(".cmdp-item");
    btns.forEach(function (b, i) {
      b.classList.toggle("active", i === activeIdx);
      if (i === activeIdx) b.scrollIntoView({ block: "nearest" });
    });
  }

  function ensureOverlay() {
    if (overlay) return;
    overlay = document.createElement("div");
    overlay.id = "cmd-palette-overlay";
    overlay.className = "cmdp-overlay hidden";
    overlay.innerHTML =
      '<div class="cmdp-dialog" role="dialog" aria-label="命令面板">' +
        '<div class="cmdp-head">' +
          '<input type="text" class="cmdp-input" placeholder="搜索任务、打开面板或切换深浅色主题…" autocomplete="off" />' +
          '<kbd class="cmdp-esc">Esc</kbd>' +
        '</div>' +
        '<div class="cmdp-list"></div>' +
      '</div>';
    document.body.appendChild(overlay);
    inputEl = overlay.querySelector(".cmdp-input");
    listEl = overlay.querySelector(".cmdp-list");

    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) closePalette();
    });
    inputEl.addEventListener("input", function () {
      activeIdx = 0;
      renderList();
    });
    inputEl.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (filtered.length) { activeIdx = (activeIdx + 1) % filtered.length; updateActiveClass(); }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (filtered.length) { activeIdx = (activeIdx - 1 + filtered.length) % filtered.length; updateActiveClass(); }
      } else if (e.key === "Enter") {
        e.preventDefault();
        var item = filtered[activeIdx];
        if (item) { closePalette(); item.run(); }
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePalette();
      }
    });
  }

  function openPalette() {
    ensureOverlay();
    overlay.classList.remove("hidden");
    inputEl.value = "";
    activeIdx = 0;
    renderList();
    setTimeout(function () { inputEl.focus(); }, 0);
  }

  // Cmd+K / Ctrl+K 全局拦截（capture 阶段优先于旧 #task-filter 聚焦）
  window.addEventListener("keydown", function (e) {
    if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      e.stopPropagation();
      if (overlay && !overlay.classList.contains("hidden")) closePalette();
      else openPalette();
    } else if (e.key === "Escape" && overlay && !overlay.classList.contains("hidden")) {
      e.preventDefault();
      closePalette();
    }
  }, true);

  document.addEventListener("DOMContentLoaded", function () {
    var themeBtn = document.getElementById("theme-toggle-btn");
    if (themeBtn) {
      themeBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        openThemePopover(themeBtn);
      });
      syncThemeButton();
    }
    var cmdBtn = document.getElementById("cmd-palette-btn");
    if (cmdBtn) {
      cmdBtn.addEventListener("click", openPalette);
    }
  });

  window.CmdPalette = { open: openPalette, close: closePalette, toggleTheme: toggleTheme };
})();
