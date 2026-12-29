/* 输入框外部上方 ZCode 风格双胶囊停靠条（任务清单 + 当前会话修改文件变更）
 * ========================================================================
 * - 与「↓ 最新」同为绝对定位悬浮，不占布局流高度、不裁切对话正文；
 * - 左胶囊：任务清单（三态视觉：绿圈对勾 / 彩色渐变旋转环 / 灰圈圆点）；
 * - 右胶囊：仅统计并展示【当前会话各轮次真实产生的 turn_changes / history.changes】，
 *   绝不拉取全局 git working tree 造成所有会话显示同一批改动；
 * - 严格按 session_id 隔离，切会话或新任务时自动切换/清空。
 */
(function () {
  "use strict";

  var EPHEMERAL_SEGMENTS = {
    ".scratch": true,
    ".tmp": true,
    ".agent-memory": true,
    ".pytest_cache": true,
    "__pycache__": true,
    "shots": true,
  };

  function isEphemeralPath(p) {
    var parts = String(p || "").replace(/\\/g, "/").split("/").filter(Boolean);
    if (!parts.length) return false;
    if (parts[parts.length - 1] === ".DS_Store") return true;
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (EPHEMERAL_SEGMENTS[seg] || seg.indexOf(".tmp-") === 0) return true;
    }
    return false;
  }

  /**
   * 将 unified diff 文本解析为逐文件列表：[{ path, status, added, deleted, diff }]。
   * 自动过滤临时草稿、测试产物、截图与缓存目录，仅保留项目内有效文件改动。
   */
  function parseUnifiedDiffFiles(diffText) {
    var raw = String(diffText || "").trim();
    if (!raw) return [];
    var sections = raw.split(/(?=^diff --git )/m).filter(function (s) { return s.trim(); });
    var files = [];
    for (var i = 0; i < sections.length; i++) {
      var sec = sections[i];
      var lines = sec.split("\n");
      var header = lines[0] || "";
      var m = header.match(/^diff --git a\/(.+?) b\/(.+)$/);
      var path = m ? m[2] : "";
      var status = "M";
      var added = 0;
      var deleted = 0;
      for (var j = 1; j < lines.length; j++) {
        var ln = lines[j];
        if (ln.indexOf("new file mode ") === 0) status = "A";
        else if (ln.indexOf("deleted file mode ") === 0) status = "D";
        else if (!path && ln.indexOf("+++ b/") === 0) path = ln.slice(6).trim();
        else if (ln.startsWith("+") && !ln.startsWith("+++")) added += 1;
        else if (ln.startsWith("-") && !ln.startsWith("---")) deleted += 1;
      }
      if (!path || isEphemeralPath(path)) continue;
      files.push({ path: path, status: status, added: added, deleted: deleted, diff: sec.trim() });
    }
    return files;
  }

  /**
   * 合并一个会话内多轮 changes 记录（按 path 去重，后一轮覆盖同一文件的最新 diff）。
   */
  function mergeSessionChanges(changeList) {
    var byPath = new Map();
    var list = Array.isArray(changeList) ? changeList : [];
    for (var i = 0; i < list.length; i++) {
      var ch = list[i];
      if (!ch || !ch.diff) continue;
      var parsed = parseUnifiedDiffFiles(ch.diff);
      for (var j = 0; j < parsed.length; j++) {
        var f = parsed[j];
        var prev = byPath.get(f.path);
        if (!prev) {
          byPath.set(f.path, Object.assign({}, f));
        } else {
          byPath.set(f.path, {
            path: f.path,
            status: prev.status === "A" && f.status !== "D" ? "A" : f.status,
            added: prev.added + f.added,
            deleted: prev.deleted + f.deleted,
            diff: f.diff,
          });
        }
      }
    }
    return Array.from(byPath.values());
  }

  function createComposerDockStore() {
    var todosBySession = new Map();
    var changesBySession = new Map(); // sid -> Array<{stat, diff}>
    var filesBySession = new Map();   // sid -> Array<{path, status, added, deleted, diff}>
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

    function setSessionChanges(sid, changes) {
      var key = sid || activeSid;
      if (!key) return null;
      var list = Array.isArray(changes) ? changes.filter(function (c) { return c && c.diff; }) : [];
      changesBySession.set(key, list);
      filesBySession.set(key, mergeSessionChanges(list));
      return key === activeSid ? getActive() : null;
    }

    function addTurnChange(sid, change) {
      var key = sid || activeSid;
      if (!key || !change || !change.diff) return null;
      var prev = changesBySession.get(key) || [];
      var next = prev.concat([change]);
      changesBySession.set(key, next);
      filesBySession.set(key, mergeSessionChanges(next));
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
      setSessionChanges: setSessionChanges,
      addTurnChange: addTurnChange,
      getActive: getActive,
    };
  }

  if (typeof module === "object" && module.exports) {
    module.exports = {
      createComposerDockStore: createComposerDockStore,
      parseUnifiedDiffFiles: parseUnifiedDiffFiles,
      mergeSessionChanges: mergeSessionChanges,
    };
    return;
  }

  var store = createComposerDockStore();
  var openPanel = null; // "todo" | "files" | null
  var selectedFile = null;
  var dockEl = null;

  function ensureMounted() {
    if (dockEl) return;
    var composer = document.querySelector(".composer");
    if (!composer || !composer.parentNode) return;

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
        '<div id="dock-pop-files" class="dock-pop dock-pop-files hidden" role="dialog" aria-label="本会话文件变更">' +
          '<div class="dock-files-head">' +
            '<span class="dock-files-title">本会话修改文件</span>' +
            '<div class="dock-files-head-r">' +
              '<span class="dock-files-stat"></span>' +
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

    composer.parentNode.insertBefore(dockEl, composer);

    dockEl.querySelector("#dock-pill-todo").addEventListener("click", function (e) {
      e.stopPropagation();
      openPanel = openPanel === "todo" ? null : "todo";
      render();
    });
    dockEl.querySelector("#dock-pill-files").addEventListener("click", function (e) {
      e.stopPropagation();
      openPanel = openPanel === "files" ? null : "files";
      render();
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

  function renderDiffLines(container, diffText) {
    container.replaceChildren();
    var lines = String(diffText || "").split("\n").slice(0, 140);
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

    var todoPill = dockEl.querySelector("#dock-pill-todo");
    todoPill.classList.toggle("hidden", !hasTodos);
    todoPill.classList.toggle("active", openPanel === "todo");
    if (hasTodos) {
      var allDone = st.doneCount === st.totalCount;
      dockEl.querySelector(".dock-pill-todo-label").textContent = allDone ? "已完成" : "处理中";
      dockEl.querySelector(".dock-pill-todo-count").textContent = st.doneCount + "/" + st.totalCount;
    }

    var filesPill = dockEl.querySelector("#dock-pill-files");
    filesPill.classList.toggle("hidden", !hasFiles);
    filesPill.classList.toggle("active", openPanel === "files");
    if (hasFiles) {
      dockEl.querySelector(".dock-pill-files-label").textContent = st.files.length + " 个文件变更";
      dockEl.querySelector(".dock-pill-files-stat").innerHTML =
        '<span class="dock-add">+' + st.totalAdded + '</span>' +
        '<span class="dock-del">-' + st.totalDeleted + '</span>';
    }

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

    var popFiles = dockEl.querySelector("#dock-pop-files");
    popFiles.classList.toggle("hidden", openPanel !== "files");
    if (openPanel === "files") {
      dockEl.querySelector(".dock-files-title").textContent = "本会话修改文件（" + st.files.length + "）";
      dockEl.querySelector(".dock-files-stat").innerHTML =
        '<span class="dock-add">+' + st.totalAdded + '</span> ' +
        '<span class="dock-del">-' + st.totalDeleted + '</span>';
      var flist = dockEl.querySelector(".dock-files-list");
      flist.replaceChildren();
      var diffBox = dockEl.querySelector(".dock-diff-box");
      var matchedFile = null;
      st.files.forEach(function (f) {
        if (selectedFile === f.path) matchedFile = f;
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "dock-file-row" + (selectedFile === f.path ? " selected" : "");
        var badge = String(f.status || "M").trim();
        var badgeCls = badge === "A" ? "is-add" : badge === "D" ? "is-del" : "is-mod";
        btn.innerHTML =
          '<span class="dock-file-badge ' + badgeCls + '"></span>' +
          '<span class="dock-file-path"></span>' +
          '<span class="dock-file-stat"><span class="dock-add">+' + Number(f.added || 0) + '</span> <span class="dock-del">-' + Number(f.deleted || 0) + '</span></span>';
        btn.querySelector(".dock-file-badge").textContent = badge;
        btn.querySelector(".dock-file-path").textContent = f.path;
        btn.addEventListener("click", function (e) {
          e.stopPropagation();
          selectedFile = selectedFile === f.path ? null : f.path;
          render();
        });
        flist.appendChild(btn);
      });
      if (matchedFile) {
        diffBox.classList.remove("hidden");
        dockEl.querySelector(".dock-diff-head").textContent = "本会话 Diff · " + matchedFile.path;
        renderDiffLines(dockEl.querySelector(".dock-diff-body"), matchedFile.diff);
      } else {
        diffBox.classList.add("hidden");
      }
    }
  }

  window.ComposerDockUI = {
    configure: function () {},
    setSession: function (sid, sessionChanges) {
      openPanel = null;
      selectedFile = null;
      store.setSession(sid);
      if (sid && Array.isArray(sessionChanges)) {
        store.setSessionChanges(sid, sessionChanges);
      }
      render();
    },
    setTodos: function (sid, todos) {
      store.setTodos(sid, todos);
      render();
    },
    addTurnChange: function (sid, change) {
      store.addTurnChange(sid, change);
      render();
    },
    toggleTodo: function () {
      openPanel = openPanel === "todo" ? null : "todo";
      render();
    },
  };
})();
