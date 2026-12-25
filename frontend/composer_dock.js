/* 输入框上方 ZCode 风格双胶囊停靠条（任务清单 + 修改文件变更）
 * ============================================================
 * - 居中停靠在底部输入框正上方，完全不占用右侧 Side Pane；
 * - 左胶囊：任务清单（处理中 X/Y 或 已完成 Y/Y），点击向上弹出紧凑进度卡；
 * - 右胶囊：修改文件变更（N 个文件变更 +X -Y），点击向上弹出文件清单并支持行内 Diff 预览；
 * - 严格按 session_id 隔离，切换会话或新任务时自动切换/清空。
 */
(function () {
  "use strict";

  function createComposerDockStore() {
    var todosBySession = new Map();
    var filesBySession = new Map();
    var activeSid = null;

    function setSession(sid) {
      activeSid = sid || null;
      return getActive();
    }

    function setTodos(sid, todos) {
      var key = sid || activeSid;
      if (!key) return null;
      todosBySession.set(key, Array.isArray(todos) ? todos.slice() : []);
      return key === activeSid ? getActive() : null;
    }

    function setFiles(sid, files) {
      var key = sid || activeSid;
      if (!key) return null;
      filesBySession.set(key, Array.isArray(files) ? files.slice() : []);
      return key === activeSid ? getActive() : null;
    }

    function getActive() {
      var todos = activeSid ? (todosBySession.get(activeSid) || []) : [];
      var files = activeSid ? (filesBySession.get(activeSid) || []) : [];
      var doneCount = 0;
      for (var i = 0; i < todos.length; i++) {
        var st = String(todos[i].status || "").toLowerCase();
        if (st === "done" || st === "completed") doneCount += 1;
      }
      var totalAdded = 0;
      var totalDeleted = 0;
      for (var j = 0; j < files.length; j++) {
        totalAdded += Number(files[j].added || 0);
        totalDeleted += Number(files[j].deleted || 0);
      }
      return {
        sid: activeSid,
        todos: todos,
        files: files,
        doneCount: doneCount,
        totalCount: todos.length,
        totalAdded: totalAdded,
        totalDeleted: totalDeleted,
      };
    }

    return {
      setSession: setSession,
      setTodos: setTodos,
      setFiles: setFiles,
      getActive: getActive,
    };
  }

  if (typeof module === "object" && module.exports) {
    module.exports = { createComposerDockStore: createComposerDockStore };
    return;
  }

  var store = createComposerDockStore();
  var openPanel = null; // "todo" | "files" | null
  var selectedFile = null;
  var diffCache = new Map();
  var dockEl = null;
  var fetchFn = null;
  var workspaceFn = null;

  function ensureMounted() {
    if (dockEl) return;
    var composer = document.querySelector(".composer");
    if (!composer) return;

    dockEl = document.createElement("div");
    dockEl.id = "composer-dock";
    dockEl.className = "composer-dock hidden";
    dockEl.innerHTML =
      '<div class="dock-pop-anchor">' +
        '<div id="dock-pop-todo" class="dock-pop hidden" role="dialog" aria-label="任务清单">' +
          '<div class="dock-todo-list"></div>' +
          '<div class="dock-todo-foot">' +
            '<div class="dock-progress"><div class="dock-progress-fill"></div></div>' +
            '<span class="dock-progress-txt"></span>' +
          '</div>' +
        '</div>' +
        '<div id="dock-pop-files" class="dock-pop dock-pop-files hidden" role="dialog" aria-label="文件变更">' +
          '<div class="dock-files-head">' +
            '<span class="dock-files-title">修改文件</span>' +
            '<div class="dock-files-head-r">' +
              '<span class="dock-files-stat"></span>' +
              '<button type="button" class="dock-refresh-btn" title="刷新文件改动">刷新</button>' +
            '</div>' +
          '</div>' +
          '<div class="dock-files-list"></div>' +
          '<div class="dock-diff-box hidden">' +
            '<div class="dock-diff-head"></div>' +
            '<div class="dock-diff-body"></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="dock-pills">' +
        '<button type="button" id="dock-pill-todo" class="dock-pill hidden">' +
          '<svg class="ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/></svg>' +
          '<span class="dock-pill-todo-label"></span>' +
          '<span class="dock-pill-todo-count"></span>' +
        '</button>' +
        '<button type="button" id="dock-pill-files" class="dock-pill hidden">' +
          '<svg class="ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 8v5M9.5 10.5h5M9.5 16h5"/></svg>' +
          '<span class="dock-pill-files-label"></span>' +
          '<span class="dock-pill-files-stat"></span>' +
        '</button>' +
      '</div>';

    // 挂载在 .composer 外部正上方（兄弟节点），绝不放进输入框圆角框内部
    composer.parentNode.insertBefore(dockEl, composer);

    dockEl.querySelector("#dock-pill-todo").addEventListener("click", function (e) {
      e.stopPropagation();
      openPanel = openPanel === "todo" ? null : "todo";
      render();
    });
    dockEl.querySelector("#dock-pill-files").addEventListener("click", function (e) {
      e.stopPropagation();
      openPanel = openPanel === "files" ? null : "files";
      if (openPanel === "files") refreshWorkingFiles();
      render();
    });
    dockEl.querySelector(".dock-refresh-btn").addEventListener("click", function (e) {
      e.stopPropagation();
      diffCache.clear();
      refreshWorkingFiles();
    });

    document.addEventListener("click", function (e) {
      if (!openPanel || !dockEl) return;
      if (!dockEl.contains(e.target)) {
        openPanel = null;
        render();
      }
    });
    window.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && openPanel) {
        openPanel = null;
        render();
      }
    });
  }

  function loadFileDiff(relPath) {
    if (!dockEl || !fetchFn) return;
    selectedFile = relPath;
    var diffBox = dockEl.querySelector(".dock-diff-box");
    var headEl = dockEl.querySelector(".dock-diff-head");
    var bodyEl = dockEl.querySelector(".dock-diff-body");
    diffBox.classList.remove("hidden");
    headEl.textContent = "Diff 预览 · " + relPath;

    var sid = store.getActive().sid;
    var ws = typeof workspaceFn === "function" ? workspaceFn() : "";
    var cacheKey = (sid || ws) + "::" + relPath;
    if (diffCache.has(cacheKey)) {
      renderDiffLines(bodyEl, diffCache.get(cacheKey));
      return;
    }
    bodyEl.textContent = "正在加载差异…";
    var qs = new URLSearchParams({ path: relPath });
    if (sid) qs.set("session_id", sid);
    else if (ws) qs.set("workspace", ws);
    fetchFn("/api/git/file_diff?" + qs.toString())
      .then(function (data) {
        var text = (data && (data.diff || data.content)) || "(无文本差异)";
        diffCache.set(cacheKey, text);
        if (selectedFile === relPath) renderDiffLines(bodyEl, text);
      })
      .catch(function () {
        if (selectedFile === relPath) bodyEl.textContent = "无法读取该文件差异";
      });
  }

  function renderDiffLines(container, diffText) {
    container.replaceChildren();
    var lines = String(diffText || "").split("\n").slice(0, 120);
    lines.forEach(function (ln) {
      var div = document.createElement("div");
      div.className = "dock-diff-line";
      if (ln.startsWith("+") && !ln.startsWith("+++")) div.classList.add("is-add");
      else if (ln.startsWith("-") && !ln.startsWith("---")) div.classList.add("is-del");
      else if (ln.startsWith("@@")) div.classList.add("is-hunk");
      div.textContent = ln || " ";
      container.appendChild(div);
    });
  }

  function refreshWorkingFiles(sidOverride) {
    if (!fetchFn) return;
    var sid = sidOverride || store.getActive().sid;
    if (!sid) return;
    var ws = typeof workspaceFn === "function" ? workspaceFn() : "";
    var qs = new URLSearchParams();
    if (sid) qs.set("session_id", sid);
    else if (ws) qs.set("workspace", ws);
    fetchFn("/api/git/working?" + qs.toString())
      .then(function (data) {
        var files = (data && Array.isArray(data.files)) ? data.files : [];
        store.setFiles(sid, files);
        render();
      })
      .catch(function () {});
  }

  function render() {
    ensureMounted();
    if (!dockEl) return;
    var st = store.getActive();
    var hasTodos = st.totalCount > 0;
    var hasFiles = st.files.length > 0;
    var mainEl = document.querySelector("main.main");
    if (mainEl) mainEl.classList.toggle("has-composer-dock", hasTodos || hasFiles);

    if (!hasTodos && !hasFiles) {
      dockEl.classList.add("hidden");
      openPanel = null;
      return;
    }
    dockEl.classList.remove("hidden");

    if (openPanel === "todo" && !hasTodos) openPanel = null;
    if (openPanel === "files" && !hasFiles) openPanel = null;

    // 1. 左胶囊：任务清单
    var todoPill = dockEl.querySelector("#dock-pill-todo");
    todoPill.classList.toggle("hidden", !hasTodos);
    todoPill.classList.toggle("active", openPanel === "todo");
    if (hasTodos) {
      var allDone = st.doneCount === st.totalCount;
      dockEl.querySelector(".dock-pill-todo-label").textContent = allDone ? "已完成" : "处理中";
      dockEl.querySelector(".dock-pill-todo-count").textContent = st.doneCount + "/" + st.totalCount;
    }

    // 2. 右胶囊：文件变更
    var filesPill = dockEl.querySelector("#dock-pill-files");
    filesPill.classList.toggle("hidden", !hasFiles);
    filesPill.classList.toggle("active", openPanel === "files");
    if (hasFiles) {
      dockEl.querySelector(".dock-pill-files-label").textContent = st.files.length + " 个文件变更";
      var statEl = dockEl.querySelector(".dock-pill-files-stat");
      statEl.innerHTML =
        '<span class="dock-add">+' + st.totalAdded + '</span>' +
        '<span class="dock-del">-' + st.totalDeleted + '</span>';
    }

    // 3. 上弹浮卡：任务清单
    var popTodo = dockEl.querySelector("#dock-pop-todo");
    popTodo.classList.toggle("hidden", openPanel !== "todo");
    if (openPanel === "todo") {
      var listEl = dockEl.querySelector(".dock-todo-list");
      listEl.replaceChildren();
      st.todos.forEach(function (item) {
        var row = document.createElement("div");
        var s = String(item.status || "pending").toLowerCase();
        var isDone = s === "done" || s === "completed";
        var isActive = s === "in_progress" || s === "running";
        row.className = "dock-todo-row" + (isDone ? " is-done" : isActive ? " is-active" : " is-pending");
        var mark = document.createElement("span");
        mark.className = "dock-todo-mark";
        if (isDone) {
          mark.innerHTML =
            '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">' +
              '<circle cx="10" cy="10" r="8.2" stroke="currentColor" stroke-width="1.5" fill="currentColor" fill-opacity="0.1"/>' +
              '<path d="M6.7 10.2l2.1 2.2 4.5-4.7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>' +
            '</svg>';
        } else if (isActive) {
          mark.innerHTML = '<span class="dock-active-ring"><span class="dock-active-core"></span></span>';
        } else {
          mark.innerHTML =
            '<svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">' +
              '<circle cx="10" cy="10" r="8.2" stroke="currentColor" stroke-width="1.4" opacity="0.55"/>' +
              '<circle cx="10" cy="10" r="2.2" fill="currentColor" opacity="0.85"/>' +
            '</svg>';
        }
        var txt = document.createElement("span");
        txt.className = "dock-todo-txt";
        txt.textContent = item.content || item.title || item.text || "";
        row.appendChild(mark);
        row.appendChild(txt);
        listEl.appendChild(row);
      });
      var pct = st.totalCount ? Math.round((st.doneCount / st.totalCount) * 100) : 0;
      dockEl.querySelector(".dock-progress-fill").style.width = pct + "%";
      dockEl.querySelector(".dock-progress-txt").textContent = "已完成 " + st.doneCount + " / " + st.totalCount;
    }

    // 4. 上弹浮卡：修改文件列表
    var popFiles = dockEl.querySelector("#dock-pop-files");
    popFiles.classList.toggle("hidden", openPanel !== "files");
    if (openPanel === "files") {
      dockEl.querySelector(".dock-files-title").textContent = "修改文件（" + st.files.length + "）";
      dockEl.querySelector(".dock-files-stat").innerHTML =
        '<span class="dock-add">+' + st.totalAdded + '</span> ' +
        '<span class="dock-del">-' + st.totalDeleted + '</span>';
      var flist = dockEl.querySelector(".dock-files-list");
      flist.replaceChildren();
      st.files.forEach(function (f) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "dock-file-row" + (selectedFile === f.path ? " selected" : "");
        var badge = String(f.status || "M").trim();
        var badgeCls = badge === "A" || badge === "??" ? "is-add" : badge === "D" ? "is-del" : "is-mod";
        btn.innerHTML =
          '<span class="dock-file-badge ' + badgeCls + '"></span>' +
          '<span class="dock-file-path"></span>' +
          '<span class="dock-file-stat"><span class="dock-add">+' + Number(f.added || 0) + '</span> <span class="dock-del">-' + Number(f.deleted || 0) + '</span></span>';
        btn.querySelector(".dock-file-badge").textContent = badge === "??" ? "A" : badge;
        btn.querySelector(".dock-file-path").textContent = f.path;
        btn.addEventListener("click", function (e) {
          e.stopPropagation();
          loadFileDiff(f.path);
          render();
        });
        flist.appendChild(btn);
      });
    }
  }

  window.ComposerDockUI = {
    configure: function (opts) {
      fetchFn = opts && opts.apiFetch ? opts.apiFetch : fetchFn;
      workspaceFn = opts && opts.getWorkspace ? opts.getWorkspace : workspaceFn;
    },
    setSession: function (sid) {
      openPanel = null;
      selectedFile = null;
      store.setSession(sid);
      render();
      if (sid) refreshWorkingFiles(sid);
    },
    setTodos: function (sid, todos) {
      store.setTodos(sid, todos);
      render();
    },
    refreshFiles: function (sid) {
      diffCache.clear();
      refreshWorkingFiles(sid);
    },
    toggleTodo: function () {
      openPanel = openPanel === "todo" ? null : "todo";
      render();
    },
  };
})();
