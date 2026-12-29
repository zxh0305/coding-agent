/*
 * renderBlocks：把 blocks.js 产出的 Block[] 画成 DOM。
 * =====================================================================
 *
 * 这是二期「单一渲染器」的渲染半边：实时流与历史回放都先经 blocks.js
 * 归一化成同构的 Block[]，再交给本函数画——同一语义只有这一处实现。
 *
 * 设计约束：
 *  - 不重复实现已有零件（气泡、工具行、diff、统计行…）：这些通过 deps
 *    注入进来（页面里传 app.js 的现成函数），保持行为逐字节一致；
 *  - 不依赖浏览器专有 API 之外的东西，便于在 Node 里用假 deps 做结构测试；
 *  - 一个 Block[] → 一个 DocumentFragment（挂进 #chat 时不留包装层，
 *    否则 .bubble.user 的 align-self 会因父级不是 flex 而失效）。
 *
 * 过程块（process）默认折叠：正文区只给答案，点开才看执行痕迹——这与
 * 用户「过程说明弱化、可折叠」的偏好一致。唯一例外：进行中回合（running，
 * 切会话/刷新回来的快照）默认展开——用户回来看的正是"现在做到哪了"，
 * 收起只剩一行秒数等于没回放；仍可点 summary 手动收起，代码不再翻回。
 */

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.CodingAgentRenderBlocks = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const _TraceSummary = (typeof TraceSummary !== "undefined" && TraceSummary)
    || (typeof require === "function" ? (() => { try { return require("./trace_summary.js").TraceSummary; } catch { return null; } })() : null);

  // 工具状态 → 摘要行前缀徽章。waiting/running 用动态样式，其余用文字。
  // 说明：本项目工具串行，同时最多一个 running。
  const STATUS_BADGE = {
    running: "loader-circle",
    waiting: "shield",
    ok: "circle-check",
    err: "circle-x",
    denied: "ban",
  };

  /*
   * deps 需要提供（页面里从 app.js 注入）：
   *   doc()                    → document（测试可传假对象）
   *   buildBubble(cls, text)   → 气泡节点（assistant 走 Markdown）
   *   buildUserBubble(t, atts) → 带附件的用户气泡
   *   railTag(node, mid, role) → 打上 mid/role 锚点（导航条定位用）
   *   makeCopyBtn(text) / wrapWithActions(bubble, actions) → 可选；
   *     答案气泡下方的 📋 动作条（不注入则退回裸气泡，测试用）
   *   makeToolCallLine(name, argsStr)
   *   makeToolResultLine(name, resultStr)
   *   decorateWriteCard(callEl, resultStr)
   *   metaText(elapsed, usage)
   *   compactCard(summary)
   *   artifactCard(m)          → 外置归档消息卡（可选）
   *   pinBoxes(boxes)          → 过程窗/修改区/说明卡建成后调一次（可选）。
   *     让回放路径与实时路径共用同一套"框底钉视口原位"（app.js 注入）。不注入
   *     时（Node 测试）静默跳过，不影响结构。
   */
  function createRenderer(deps) {
    const doc = deps.doc;

    // ---- 单个子块（process 内部）----

    function renderProcessItem(item, running) {
      if (item.kind === "note") {
        const div = doc.createElement("div");
        if (item.roundHead) {
          // 轮次标题：与旧 traceFromHistory 的 trace-line 一致
          div.className = "trace-line";
          div.textContent = item.wrapUp
            ? item.text.replace(" 轮", " 轮（收尾）")
            : item.text;
        } else if (item.reminder) {
          div.className = "trace-line";
          div.textContent = item.text;
        } else {
          // 过程性正文：demoted 带「💬 说明」标记，防冒充上方思考流
          div.className = "process-text" + (item.demoted ? " demoted" : "");
          div.textContent = item.text;
        }
        return div;
      }

      if (item.kind === "reasoning") {
        const div = doc.createElement("div");
        div.className = "think-line";
        div.textContent = item.text;
        return div;
      }

      if (item.kind === "tool") {
        // 写入类调用卡需要等结果回填徽章：这里按「先调用行、后结果行」配对，
        // 与旧 traceFromHistory 的顺序一致。
        const callEl = deps.makeToolCallLine(item.name, item.arguments || "{}");
        const frag = doc.createDocumentFragment();
        frag.appendChild(callEl);
        // 工具行补一行「为什么要确认」：权限流程的 waiting/已决条目都带 permission.why，
        // 回放时也能看到当时为什么弹卡（不只是卡片里一闪而过）。
        if (item.permission && item.permission.why) {
          const whyRow = doc.createElement("div");
          whyRow.className = "perm-why-row";
          whyRow.textContent = "为什么要确认：" + item.permission.why;
          frag.appendChild(whyRow);
        }
        // 进行中快照的末位工具仍可能是 running：摘要行带🔵徽章提示"还在跑"
        if (running && item.status === "running" && callEl.querySelector) {
          const s = callEl.querySelector("summary");
          // 徽章用图标而不是字符；测试的假 DOM 没有 classList/insertAdjacentHTML，逐项判空
          if (s && s.classList) s.classList.add("tl-running");
          if (s && s.insertAdjacentHTML && typeof Icons !== "undefined" && Icons.svg) {
            s.insertAdjacentHTML("afterbegin", Icons.svg(STATUS_BADGE.running, 13));
          }
        }
        // 子代理嵌套卡（spawn_subagent 专用）：夹在调用行与结果行之间，每个
        // 子任务一张折叠卡，内部条目复用同一渲染器（note/reasoning/tool）。
        if (Array.isArray(item.subtasks) && item.subtasks.length) {
          const wrap = doc.createElement("div");
          wrap.className = "subagent-cards";
          for (const st of item.subtasks) {
            const d = doc.createElement("details");
            d.className = "trace-nested";
            const s = doc.createElement("summary");
            const idx = typeof st.index === "number" ? " " + (st.index + 1) : "";
            setHead(doc, s, "bot", "子任务" + idx + "：" + String(st.task || "").slice(0, 60));
            d.appendChild(s);
            d.appendChild(renderProcessGroup(Array.isArray(st.items) ? st.items : [], running));
            wrap.appendChild(d);
          }
          frag.appendChild(wrap);
        }
        if (item.status !== "running" && item.status !== "waiting" && item.result != null) {
          if (typeof deps.attachToolResult === "function") {
            deps.attachToolResult(callEl, item.name, item.result, "", item);
          } else {
            if (callEl.classList && callEl.classList.contains("card")) {
              deps.decorateWriteCard(callEl, item.result);
            }
            frag.appendChild(deps.makeToolResultLine(item.name, item.result));
          }
        }
        return frag;
      }

      return doc.createDocumentFragment();
    }

    // ---- 过程区的两个可折叠分组（用户要求：上面那部分拆成「思考过程」与
    // 「工具调用」两块，各自带一行注释摘要、可点开可收起）----
    //
    // 壳：<div class="pg pg-think|pg-call"><div class="pg-head">摘要</div>
    //     <div class="pg-body">条目…</div></div>
    // 用 div + 点击切 hidden，不用 <details>：这两组在【过程卡自己的折叠条】
    // 里面，嵌套原生 summary 会被外层点击/Esc 联动，且 app.js 的实时路径要用
    // 同一个 api 开合（见 window.CodingAgentProcGroups），div 更好统一控制。
    // 开合状态默认「展开」：实时回合要能直接看到过程；用户手动收起后记在节点
    // 的 data-user 上，重渲染（切会话回放）不回翻。
    // 标题 = 文字 + 前置图标槽。先写 textContent 再 prepend 图标：单测的极简假 DOM
    // 没有 innerHTML 聚合，这样断言 textContent 仍拿到纯文字；真机 DOM 里图标槽无文字，
    // textContent 同样是纯文字。
    function setHead(doc, el, iconName, text, previewText) {
      el.textContent = text;
      if (typeof el.prepend !== "function") return;
      if (typeof Icons !== "undefined" && Icons.svg && Icons.has(iconName)) {
        const slot = doc.createElement("span");
        slot.className = "row-ico";
        slot.innerHTML = Icons.svg(iconName, 14);
        el.prepend(slot);
      }
      if (el.className === "pg-head") {
        const chev = doc.createElement("span");
        chev.className = "pg-chev";
        el.prepend(chev);
        if (previewText) {
          const sep = doc.createElement("span");
          sep.className = "pg-sep";
          sep.textContent = "·";
          const prev = doc.createElement("span");
          prev.className = "pg-preview";
          prev.textContent = previewText;
          el.appendChild(sep);
          el.appendChild(prev);
        }
      }
    }

    function renderProcGroup(kind, headText, expanded, fill) {
      const g = doc.createElement("div");
      g.className = "pg pg-" + kind + (expanded ? "" : " collapsed");
      g.dataset.pg = kind;
      const h = doc.createElement("div");
      h.className = "pg-head";
      setHead(doc, h, kind === "think" ? "brain" : "wrench", headText);
      if (typeof h.addEventListener === "function") {
        h.addEventListener("click", () => { g.classList.toggle("collapsed"); });
      }
      const body = doc.createElement("div");
      body.className = "pg-body";
      fill(body);
      g.appendChild(h);
      g.appendChild(body);
      return g;
    }

    // 提炼单轮思考的一行可读摘要（跳过空行与纯 "计划:" 这种无信息前缀）
    function thoughtPreview(text) {
      const lines = String(text || "").split("\n").map((s) => s.trim()).filter(Boolean);
      if (!lines.length) return "";
      const first = (lines[0].length <= 6 && lines[1]) ? `${lines[0]} ${lines[1]}` : lines[0];
      return first.replace(/^#+\s*/, "").slice(0, 76);
    }

    // 单轮思考节点：参考 Cursor / Claude / o3 的极简时间线设计——
    // 默认折叠为单行可读摘要（思考 · 第 N 轮 · 这一轮在想什么），点开无灰框、无限高截断、
    // 仅以左侧极细引导线柔和缩进展示全文，与下方工具调用保持真实因果时序。
    function renderThinkItem(seg, roundIdx, running) {
      const d = doc.createElement("details");
      d.className = "tl-think" + (running && seg.live ? " is-live" : "");
      if (running && seg.live) d.open = true;
      const s = doc.createElement("summary");
      const preview = thoughtPreview(seg.text);
      const label = (running && seg.live)
        ? (preview ? `正在思考 · ${preview}` : "正在思考…")
        : (preview ? `思考 · ${preview}` : `思考 · 第 ${roundIdx} 轮`);
      setHead(doc, s, "brain", label);
      const body = doc.createElement("div");
      body.className = "think-seg-body" + (running && seg.live ? " live" : "");
      body.textContent = String(seg.text || "").trim();
      d.appendChild(s);
      d.appendChild(body);
      return d;
    }

    // ---- 过程条目按类型归组：思考一窗、说明一卡、其余保持时序 ----
    // 顶层过程块与子代理嵌套卡共用。reasoning 全部收进一个 think-line 固定窗
    // （轮次标题 roundHead 降为窗内分段头），demoted 说明全部收进一张 note-box
    // 卡；工具行/权限卡/系统提醒等仍按原顺序平铺。与实时路径（app.js 整回合
    // 单窗单卡）同一副面孔——思考归思考、说明归说明、调用归调用。
    function renderProcessGroup(items, running) {
      const frag = doc.createDocumentFragment();
      const notes = [];  // 说明文本（全部沉到窗下的说明卡里）
      const ops = [];    // 过程窗的真实时间线：{ seg } 或 { it }，按序交错渲染
      let pendingHead = null;  // 待定性的轮次标题：跟思考进窗，否则留在时间线
      let curSeg = null;
      for (const it of Array.isArray(items) ? items : []) {
        if (it && it.kind === "note" && it.roundHead) {
          pendingHead = it;  // 等下一个条目定性
          continue;
        }
        if (it && it.kind === "reasoning") {
          const t = it.text || "";
          if (t || curSeg) {
            // 新轮次标题在手（或本就是新段）：开新分段；同轮工具后的思考
            // （无标题）续写当前段——与实时路径"一轮一段"的口径一致
            if (pendingHead || !curSeg) {
              curSeg = { head: pendingHead ? pendingHead.text : null, text: "", live: false };
              ops.push({ seg: curSeg });
            }
            curSeg.text += t;
            if (it.live) curSeg.live = true;
            pendingHead = null;
          }
          continue;
        }
        if (it && it.kind === "note" && it.demoted) {
          notes.push(it.text || "");
          continue;  // 轮次标题保持待定：它可能属于时间线上的下一个工具组
        }
        if (pendingHead) {
          // 标题没等到思考流（非思考模型/纯工具轮）：留在窗内条目流里
          ops.push({ it: pendingHead });
          pendingHead = null;
        }
        // 工具/提醒等条目：打断当前思考段——后续 reasoning 会开新段，
        // 窗内时序与实时 DOM 顺序一致（想到哪、跑到哪、接着想）。
        ops.push({ it });
        curSeg = null;
      }
      if (pendingHead) ops.push({ it: pendingHead });  // 尾部悬挂的标题归窗内

      // 【过程区 + 修改区】回放与实时同序。过程区按用户要求拆成【两个】可折叠
      // 分组：🧠 思考过程（reasoning 分段）与 ▶ 工具调用（工具行/轮次标题等），
      // 各带一个 summary 可开合（renderProcGroup）；写/改文件的条目
      // （apply_patch/write_file）另收进 .edit-box 修改区，夹在过程区与说明卡
      // 之间（order:2）——用户要一眼看清这轮动了哪些文件。
      const isEditItem = (it) => it && it.kind === "tool" &&
        (it.name === "apply_patch" || it.name === "write_file");
      const procOps = [], editOps = [];
      for (const op of ops) {
        if (op.it && isEditItem(op.it)) editOps.push(op);
        else procOps.push(op);
      }
      let procLine = null, editLine = null, noteLine = null;
      if (procOps.length) {
        const box = doc.createElement("div");
        box.className = "proc-line";
        // 参考 Cursor / Claude / ChatGPT o3 的真实因果时间线：
        // 按「思考 → 工具 → 思考 → 工具」原始顺序线性排列，不再把 34 轮思考塞进一个大灰盒；
        // 每轮思考默认收起成一行可读摘要，点开即见全文（无盒框、无 120px/240px 截断）。
        const thinkCount = procOps.filter((op) => !!op.seg).length;
        const callCount = procOps.filter((op) => !op.seg).length;
        // 多步回合（含思考且总步数 >= 4）在时间线顶部放一条极轻的快捷切换条
        if (typeof box.addEventListener === "function" && thinkCount > 0 && procOps.length >= 4) {
          const bar = doc.createElement("div");
          bar.className = "trace-toolbar";
          const btnAll = doc.createElement("button");
          btnAll.type = "button"; btnAll.className = "trace-tb-btn active"; btnAll.textContent = "全部";
          const btnOps = doc.createElement("button");
          btnOps.type = "button"; btnOps.className = "trace-tb-btn"; btnOps.textContent = `仅看操作 (${callCount})`;
          const btnExp = doc.createElement("button");
          btnExp.type = "button"; btnExp.className = "trace-tb-btn"; btnExp.textContent = "展开全部思考";
          btnAll.addEventListener("click", () => {
            box.classList.remove("ops-only");
            btnAll.classList.add("active"); btnOps.classList.remove("active");
          });
          btnOps.addEventListener("click", () => {
            box.classList.add("ops-only");
            btnOps.classList.add("active"); btnAll.classList.remove("active");
          });
          btnExp.addEventListener("click", () => {
            const thinks = [...box.querySelectorAll(":scope > details.tl-think")];
            const anyClosed = thinks.some((t) => !t.open);
            thinks.forEach((t) => { t.open = anyClosed; });
            btnExp.textContent = anyClosed ? "收起全部思考" : "展开全部思考";
          });
          bar.appendChild(btnAll);
          if (callCount > 0) bar.appendChild(btnOps);
          bar.appendChild(btnExp);
          box.appendChild(bar);
        }
        let roundIdx = 0;
        for (const op of procOps) {
          if (op.seg) {
            roundIdx += 1;
            box.appendChild(renderThinkItem(op.seg, roundIdx, running));
          } else {
            box.appendChild(renderProcessItem(op.it, running));
          }
        }
        procLine = box;
        frag.appendChild(box);
      }
      if (editOps.length) {
        const eb = doc.createElement("div");
        eb.className = "edit-box";
        for (const op of editOps) eb.appendChild(renderProcessItem(op.it, running));
        editLine = eb;
        frag.appendChild(eb);
      }
      if (notes.length) {
        const nb = doc.createElement("div");
        nb.className = "note-box demoted";
        // 说明卡直接展开（CSS 不再限高内滚）：整回合所有轮次的说明依次列出，
        // 用户展开过程卡一眼就能读完，不用在卡里滚。
        for (const t of notes) {
          const n = doc.createElement("div");
          n.className = "process-text";
          n.textContent = t;
          nb.appendChild(n);
        }
        noteLine = nb;
        frag.appendChild(nb);
      }
      // 【贴底】三个框（过程窗/修改区/说明卡）建好后交给 app.js 的同一套规则：
      // 绑定框内跟随（bindBoxScroll）+ 记下框底基线。回放路径的框因此与实时
      // 路径行为一致，不再有"渲染器建的窗不贴底"这一条分叉。
      // 注入缺失（Node 测试）时静默跳过。
      if (deps.pinBoxes) deps.pinBoxes([procLine, editLine, noteLine].filter(Boolean));
      return frag;
    }

    // ---- 顶层块 ----

    function renderBlock(block) {
      if (block.kind === "user") {
        // mid 一并传入：skills 只有元数据（skills.slim）时，展开徽章靠它懒取全文
        return deps.railTag(deps.buildUserBubble(block.text, block.atts || [], block.skills || [], block.mid || null, block.instruction, block.references), block.mid, "user");
      }

      if (block.kind === "answer") {
        const el = deps.buildBubble("assistant", block.text);
        if (block.streaming) el.classList.add("streaming");
        // 答案气泡下挂 📋 复制动作条（与用户消息同一套 msg-group 悬停交互）。
        // deps 未注入（Node 测试的假 deps）时退回裸气泡，行为与旧版一致。
        if (deps.makeCopyBtn && deps.wrapWithActions) {
          const actions = doc.createElement("div");
          actions.className = "msg-actions";
          actions.appendChild(deps.makeCopyBtn(block.text));
          return deps.railTag(deps.wrapWithActions(el, actions), block.mid, "assistant");
        }
        return deps.railTag(el, block.mid, "assistant");
      }

      if (block.kind === "process") {
        const d = doc.createElement("details");
        d.className = "trace" + (block.running ? " running" : "");
        // 进行中的回合默认展开（用户切回会话要立刻看到进行到哪了），已定稿的
        // 历史回合保持折叠（正文区只给答案）。两种状态都可手动切换，渲染后
        // 代码不再强制改 open——尤其不能在用户手动收起后翻回展开态。
        d.open = !!block.running;
        // 进行中快照卡打接管标记：实时 SSE 补发到达时，app.js 的 ensureTrace 按
        // 此属性原地认领这张卡继续实时更新（否则时间线尾部会再建一张，快照卡 +
        // 实时卡两张叠着）。原先只有 historyNode 事后打标，但带附件的归档路径
        // 在此之前就 return 了——渲染器自己打标，两条路径都不漏。
        // 标签只是 DOM 数据属性，Node 假 doc 环境用 dataset 兜底，不影响结构测试。
        if (block.running && block.startedAt != null && d.dataset) {
          d.dataset.livetrace = String(block.startedAt);
        }
        d.appendChild(doc.createElement("summary"));
        d.appendChild(renderProcessGroup(block.items, block.running));
        const label = block.steps > 0 ? "已工作" : "已思考";
        // 秒数：已定稿的回合用固定值；进行中的回合（block.running）现算——
        // 它的起点来自服务端（补发/切会话路径），不现算就会显示成 0 秒。
        const live = block.running && block.startedAt
          ? Math.max(0, Date.now() / 1000 - block.startedAt) : null;
        const secs = live != null ? live : block.elapsed;
        const t = secs != null ? ` ${deps.fmtElapsed ? deps.fmtElapsed(secs) : secs + "s"}` : "";
        // 摘要行统一写进 .trace-meta 子元素（与 live_trace 的 traceTick 同一结构、
        // 同一套 tabular-nums 等宽数字样式）。直接写 summary.textContent 有两个
        // 后果：数字是比例字形、每次跳秒整行宽度变（视觉上「秒数在抖」）；且实时
        // 卡接管后 traceTick 把内容换成 .trace-meta，两个写入方来回覆盖 DOM。
        const sum = d.querySelector("summary");
        const meta = doc.createElement("span");
        meta.className = "trace-meta";
        meta.textContent = `${label}${t} · ${block.steps} 步`;
        if (sum.replaceChildren) sum.replaceChildren(meta); else sum.appendChild(meta);
        if (live != null) {
          // 生成期间让秒数自己跳动（数据到齐，行为与实时折叠条一致）。
          // 停止条件除了节点被移除，还要看 running 类：回合定稿/出错时 app.js 只
          // 摘 running 不移除节点（用户还要点开回看过程），本计时器必须跟着停，
          // 否则已结束的回合秒数永远在涨（步数还是渲染时的冻结快照，越走越假）。
          // 被实时过程卡接管（live_trace.ensureTrace 打的 liveOwned）后也必须停：
          // 摘要行从此归 traceTick 独占写入，这里再写就是两个计时器互相覆盖
          // （冻结步数 / 另一套起点），表现就是秒数与步数来回跳。
          const timer = setInterval(() => {
            if (!d.isConnected || !d.classList.contains("running") ||
                (d.dataset && d.dataset.liveOwned)) { clearInterval(timer); return; }
            meta.textContent =
              `${label} ${deps.fmtElapsed ? deps.fmtElapsed(Math.max(0, Date.now() / 1000 - block.startedAt)) : Math.round(Date.now() / 1000 - block.startedAt) + "s"} · ${block.steps} 步`;
          }, 200);
        }
        // 未来的扩展：如果带有双路会诊快照，挂在过程条上方（历史回放默认折叠，点击展开回看左右分栏）
        if (block.dualBoard && typeof window !== "undefined" && window.DualBoard && window.DualBoard.renderBoard) {
          const frag = doc.createDocumentFragment();
          frag.appendChild(window.DualBoard.renderBoard(block.dualBoard, !block.running));
          frag.appendChild(d);
          return frag;
        }
        return d;
      }

      // kind === "todo" 已移除：任务清单改为右上角 📋 浮窗展示（app.js），
      // 对话流不再渲染清单卡；旧历史里残留的 todo 块直接跳过。

      if (block.kind === "compact") return deps.compactCard(block.summary);

      if (block.kind === "changes" || block.kind === "checks") {
        // 本回合改了哪些文件：折叠条，展开看完整 diff。默认收起——正文区
        // 优先给回答，"它到底改了什么"是按需查阅的第二层信息。
        // textContent 而非 innerHTML：diff 内容来自用户仓库，含 <、& 等字符。
        const d = doc.createElement("details");
        d.className = "changes";
        const s = doc.createElement("summary");
        const files = (block.stat || "").trim().split("\n").filter(Boolean);
        const tail = files.length ? files[files.length - 1] : "";
        s.textContent = block.kind === "checks" ? "自动检查" : `本回合改动 ${tail || "（见展开）"}`;
        d.appendChild(s);
        const verification = block.verification;
        if (verification) {
          const checks = verification.results || [];
          const failed = checks.filter(check => ["failed","blocked","cancelled","stale","interrupted"].includes(check.status) || (!check.status && !check.ok)).length;
          const passed = checks.filter(check => check.ok).length;
          const running = checks.filter(check => ["pending","running"].includes(check.status)).length;
          if (checks.length) {
            s.textContent += ` · 自动检查：${passed} 项通过` + (failed ? `，${failed} 项失败或未完成` : "") + (running ? `，${running} 项运行中` : "");
            if (failed) d.classList.add("has-failures");
            for (const check of checks) {
              const result = doc.createElement("pre");
              result.className = "changes-diff";
              const names = {running:"运行中", pending:"待运行", blocked:"受阻", cancelled:"已停止",
                             interrupted:"已中断", stale:"已过期", passed:"通过", failed:"失败"};
              const status = check.timed_out ? "超时" : names[check.status] || (check.ok ? "通过" : "失败");
              result.textContent = `${status}  ${check.cmd}` +
                (check.exit_code != null ? `（退出码 ${check.exit_code}）` : "") +
                (check.output ? "\n" + check.output : "");
              if (check.declared_level) result.textContent += "\n配置声明范围：" + check.declared_level;
              d.appendChild(result);
              if (check.check_id && deps.loadCheckOutput && check.status !== "running") {
                const output = doc.createElement("button");
                output.type = "button"; output.textContent = "查看检查输出";
                output.onclick = () => deps.loadCheckOutput(check, result, output);
                d.appendChild(output);
              }
              if (!check.ok && !["running","pending"].includes(check.status) && deps.prepareCheckRepair) {
                const repair = doc.createElement("button");
                repair.type = "button";
                repair.textContent = "继续修复";
                repair.onclick = () => deps.prepareCheckRepair(check);
                d.appendChild(repair);
              }
            }
            if (verification.reason) {
              const note = doc.createElement("p"); note.textContent = verification.reason; d.appendChild(note);
            }
          } else {
            s.textContent += " · 无自动检查结果";
            const note = doc.createElement("p");
            note.textContent = verification.reason;
            d.appendChild(note);
          }
        }
        if (block.kind === "checks") return d;
        const pre = doc.createElement("pre");
        pre.className = "changes-diff";
        pre.textContent = (block.diff || "") + (block.truncated ? "\n…（diff 过长，已截断）" : "");
        d.appendChild(pre);
        return d;
      }

      if (block.kind === "meta") {
        const div = doc.createElement("div");
        div.className = "meta";
        div.textContent = deps.metaText(block.elapsed, block.usage);
        return div;
      }

      if (block.kind === "error") {
        const eb = deps.buildBubble("error", block.text);
        // retryable（余额/限流/网络类错误）在回放路径同样给"重试上一条"：
        // 与实时 error 事件的语义一致（app.js），刷新后仍可一键重发。
        if (block.retryable && deps.makeRetryButton) {
          const holder = doc.createElement("div");
          holder.appendChild(eb);
          holder.appendChild(deps.makeRetryButton());
          return holder;
        }
        return eb;
      }

      return doc.createDocumentFragment();
    }

    /*
     * 渲染整批块。返回 DocumentFragment，可直接 appendChild 进 #chat。
     * opts.artifactCard：外置归档消息（历史路径专用，块里没这种 kind）。
     */
    function renderBlocks(blocks) {
      const frag = doc.createDocumentFragment();
      for (const b of Array.isArray(blocks) ? blocks : []) {
        const node = renderBlock(b);
        if (node) frag.appendChild(node);
      }
      return frag;
    }

    return { renderBlocks, renderBlock, renderProcessItem, STATUS_BADGE };
  }

  return { createRenderer, STATUS_BADGE };
});
