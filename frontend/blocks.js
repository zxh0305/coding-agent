/*
 * 消息语义块：把「实时事件流」与「历史回放」两种形状的数据，
 * 归一化成同一套 Block 结构。
 * =====================================================================
 *
 * 背景：改造前，实时流（SSE 事件）与历史回放（/messages 的存储行）各写
 * 一套渲染代码，同一语义在两处实现——两边一不同步就出 bug（回放里过程
 * 说明冒充思考、回放漏带 tool_calls、点定位条冒出空白方块）。
 *
 * 本模块只做「数据 → 结构」的纯转换，不碰 DOM：
 *   blocksFromEvents(events)  实时：SSE 事件序列 → Block[]
 *   blocksFromHistory(msgs)   回放：存储消息序列 → Block[]
 * 两者输出同构，交给同一个渲染器 renderBlocks() 画（渲染在 app.js）。
 *
 * 纯函数的好处：可单测（test_blocks.mjs），不依赖浏览器，也就没有
 * 「只有手点页面才能发现不一致」的盲区。
 *
 * ── Block 结构 ────────────────────────────────────────────────────────
 *   { kind, ... }
 *   kind = "user"      用户提问   { text, atts, mid }
 *        | "process"   过程容器   { steps, elapsed, items: Block[] }
 *        | "tool"      工具调用   { name, arguments, result, status }
 *        | "reasoning" 思考流     { text }
 *        | "note"      过程说明   { text }
 *        | "answer"    最终回答   { text, mid, streaming }
 *        | "compact"   压缩卡     { summary }
 *        | "error"     错误/中断  { text }
 *        | "meta"      统计行     { elapsed, usage }
 *
 * process.items 里只会出现 tool / reasoning / note 三种子块。
 *
 * ── 工具状态（6 态合并为 5 态）────────────────────────────────────────
 *   "running"  已请求、尚未有结果（原 pending/running 合并：本项目工具
 *              串行执行，同时最多一个在跑，区分二者没有实际意义）
 *   "ok"       结果 ok:true
 *   "err"      结果 ok:false
 *   "denied"   结果为权限拒绝（error 以「权限拒绝」开头）
 *   "waiting"  权限确认卡弹出、等用户决定
 * 终态：ok / err / denied。
 */

(function (root, factory) {
  // 浏览器（挂全局）与 Node（module.exports）双用：单测在 Node 里跑，
  // 页面里直接 <script> 引入，无需构建步骤。
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.CodingAgentBlocks = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ---------- 小工具 ----------

  // 工具结果统一是 JSON 字符串信封：{"ok":bool,"error":str,"hint":str,...}
  // 解析失败不算错（有些工具直接回纯文本），返回 null 让调用方按原样处理。
  function parseResult(result) {
    if (typeof result !== "string") return null;
    try {
      const v = JSON.parse(result);
      return v && typeof v === "object" ? v : null;
    } catch (_e) {
      return null;
    }
  }

  // 由一次工具调用的「请求 + 结果」推出状态。
  // 结果缺席 = 还在跑；结果存在但解析不出信封 = 按成功算（工具回纯文本）。
  function toolStatus(result) {
    if (result == null) return "running";
    const env = parseResult(result);
    if (!env) return "ok";
    if (env.ok === false) {
      const err = typeof env.error === "string" ? env.error : "";
      // 权限拒绝是可操作的特殊失败（用户可改权限模式），单独成一态
      return err.indexOf("权限拒绝") === 0 ? "denied" : "err";
    }
    return "ok";
  }

  function isObj(x) {
    return x && typeof x === "object" && !Array.isArray(x);
  }

  // ---------- 子代理嵌套归并（实时事件与回放 trace 共用的底座） ----------

  /*
   * subagent 事件 / sub_* trace 条目都按 parent 归并进对应 spawn_subagent
   * 工具块的 subtasks 子卡。事件必然落在该块的 tool_call 与 tool_result
   * 之间（spawn 独占一个串行组，不存在跨 spawn 交错），所以"最近的
   * running spawn 块"就是唯一宿主；找不到宿主的异常序列直接丢弃——宁缺不串
   * （子代理的 read_file 与父回合同名，混进平铺配对会把结果安到别的调用头上）。
   */
  function lastRunningSpawn(process) {
    const items = (process && process.items) || [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === "tool" && it.name === "spawn_subagent" &&
          (it.status === "running" || it.status === "waiting")) return it;
    }
    return null;
  }

  // 按 parent 取（或建）子任务卡。index/task 只在首次建卡时生效（实时事件带、
  // 回放 trace 条目不带——卡标题退化为"子任务 N"）。
  function subtaskOf(toolBlock, parent, index, task) {
    if (!toolBlock.subtasks) toolBlock.subtasks = [];
    for (const s of toolBlock.subtasks) {
      if (s.parent === parent) return s;
    }
    const st = { parent: parent, index: typeof index === "number" ? index : null,
                 task: task || "", items: [] };
    toolBlock.subtasks.push(st);
    return st;
  }

  // 一条子代理过程落进子任务卡。tool_result 的配对规则与平铺路径同一套
  // （最近同名未终态块回填），只是作用域限定在本卡之内。
  function subApply(st, evt) {
    if (evt.kind === "round") {
      st.items.push({ kind: "note", roundHead: true,
                      text: "第 " + (evt.round != null ? evt.round : "?") + " 轮" });
    } else if (evt.kind === "tool_call") {
      st.items.push({ kind: "tool", name: evt.name || "",
                      arguments: evt.arguments != null ? evt.arguments : "{}",
                      result: null, status: "running" });
    } else if (evt.kind === "tool_result") {
      for (let i = st.items.length - 1; i >= 0; i--) {
        const it = st.items[i];
        if (it.kind === "tool" && (it.status === "running" || it.status === "waiting") &&
            (!evt.name || it.name === evt.name)) {
          it.result = evt.result != null ? evt.result : "";
          it.status = toolStatus(it.result);
          return;
        }
      }
      st.items.push({ kind: "tool", name: evt.name || "", arguments: "{}",
                      result: evt.result != null ? evt.result : "",
                      status: toolStatus(evt.result), orphan: true });
    } else if (evt.kind === "done") {
      st.items.push({ kind: "note",
                      text: evt.ok ? "完成 · " + (evt.rounds != null ? evt.rounds : "?") + " 轮"
                                   : (evt.error || "失败") });
    } else if (evt.kind === "note") {
      st.items.push({ kind: "note", text: evt.text || "" });
    }
  }

  // ---------- 实时：SSE 事件 → Block[] ----------

  /*
   * 实时路径的关键点：工具调用与结果在事件流里是**两条独立事件**
   * （tool_call / tool_result），需要按到达顺序配对成一个 tool 块。
   * 配对规则：tool_call 先建成 running 块压进当前 process；tool_result
   * 到达时回填最近一个「同名且仍 running」的块。
   *
   * 事件类型（实证自 backend/agent.py）：
   *   turn_start / round / reasoning_delta / answer_delta / tool_call /
   *   tool_result / permission_request / usage / done / compacted /
   *   turn_end / error / stopped / system_reminder
   */
  function blocksFromEvents(events) {
    const blocks = [];
    let process = null;      // 当前 process 块（一个回合一个）
    let answer = null;       // 当前 answer 块（done 之前流式累积）
    let lastTool = null;     // 最近一个 running 的 tool 块，供 result 回填
    let turnStartedAt = null;  // 本回合起点（秒，来自 turn_start.started_at）

    function ensureProcess() {
      if (!process) {
        // running / startedAt：本回合还没见到 done，且知道它的起点。渲染层据此
        // 现算「已工作 N 秒」——切会话/刷新回来时服务端的起点事件也走这里，
        // 时间线里的过程折叠条因此不会显示成「没有秒数」再从 0 重数。
        process = { kind: "process", steps: 0, elapsed: null, items: [],
                    running: true, startedAt: turnStartedAt };
        blocks.push(process);
      }
      return process;
    }

    function pushItem(item) {
      ensureProcess().items.push(item);
      return item;
    }

    for (const evt of Array.isArray(events) ? events : []) {
      if (!isObj(evt)) continue;
      const t = evt.type;

      if (t === "turn_start") {
        // 新回合：重置块级游标（process 每回合一个，随回合开始新建）
        process = null;
        answer = null;
        lastTool = null;
        // 回合起点（秒）随事件到达：补发/刷新/多标签页路径下，本页没有自己的
        // 计时起点，靠它把「已工作 N 秒」续上。缺失（老版本事件）则为 null。
        turnStartedAt = Number(evt.started_at) > 0 ? Number(evt.started_at) : null;
        blocks.push({
          kind: "user",
          text: evt.input || "",
          atts: Array.isArray(evt.atts) ? evt.atts : [],
          skills: evt.skills || [],
          mid: evt.user_mid || null,
        });
      } else if (t === "round") {
        // 轮次标题不单独成块：作 process 内的分组锚点，渲染器据此画分隔标题
        pushItem({ kind: "note", text: `思考 · 第 ${evt.round} 轮`, roundHead: true, wrapUp: !!evt.wrap_up });
      } else if (t === "reasoning_delta") {
        // 思考流与回答是两个流：reasoning 归 process，绝不进 answer
        const items = ensureProcess().items;
        const last = items[items.length - 1];
        if (last && last.kind === "reasoning") last.text += evt.delta || "";
        else pushItem({ kind: "reasoning", text: evt.delta || "" });
      } else if (t === "answer_delta") {
        if (!answer) {
          answer = { kind: "answer", text: "", mid: evt.mid || null, streaming: true };
          blocks.push(answer);
        }
        answer.text += evt.delta || "";
        if (evt.mid) answer.mid = evt.mid;
      } else if (t === "tool_call") {
        // 过程说明（中间轮正文）不单独成块：它已随 answer_delta 进了 answer，
        // 但轮次一开就证明它不是最终答案——由渲染层在 round/tool_call 时降级。
        // 这里保持数据纯粹：tool_call 只产 tool 块。
        const tool = {
          kind: "tool",
          name: evt.name || "",
          arguments: evt.arguments != null ? evt.arguments : "{}",
          result: null,
          status: "running",
        };
        pushItem(tool);
        ensureProcess().steps += 1;
        lastTool = tool;
      } else if (t === "tool_result") {
        // 回填最近一个同名「未终态」块；找不到（异常序列）就补一个孤儿块，
        // 宁可多画一行也不静默丢信息。
        // 未终态 = running（正常调用）或 waiting（权限确认中）——权限流程里
        // 后端不发 tool_call，permission_request 自己建的块是 waiting 态，
        // 结果回来时若只认 running 就会漏配、多出一个孤儿块（曾的真 bug）。
        let target = null;
        const items = process ? process.items : [];
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i];
          if (it.kind === "tool" && (it.status === "running" || it.status === "waiting") &&
              (!evt.name || it.name === evt.name)) {
            target = it;
            break;
          }
        }
        if (!target && lastTool && lastTool.status === "running") target = lastTool;
        if (target) {
          target.result = evt.result != null ? evt.result : "";
          target.status = toolStatus(target.result);
        } else {
          pushItem({
            kind: "tool",
            name: evt.name || "",
            arguments: "{}",
            result: evt.result != null ? evt.result : "",
            status: toolStatus(evt.result),
            orphan: true,
          });
        }
        lastTool = null;
      } else if (t === "permission_request") {
        // 确认卡挂在 process 里、对应工具位置：用 waiting 状态的 tool 块表示。
        // 后端字段是 {id, tool, input, reason}（见 agent.py 的事件表），
        // 不是 {request_id, name, arguments}——这里必须按真实字段读。
        pushItem({
          kind: "tool",
          name: evt.tool || "",
          arguments: evt.input != null
            ? (typeof evt.input === "string" ? evt.input : JSON.stringify(evt.input))
            : "{}",
          result: null,
          status: "waiting",
          permission: {
            request_id: evt.id || null,
            reason: evt.reason || "",
            why: evt.why || "",
          },
        });
        // 权限确认也是一次工具调用（后端命中 ask 时不发 tool_call，只发它），
        // 要算一步——否则摘要行会把它漏掉，与「已工作 N 步」的口径不符。
        ensureProcess().steps += 1;
      } else if (t === "subagent") {
        // 子代理过程（嵌套 trace）：按 parent 挂进当前 running 的
        // spawn_subagent 工具块的 subtasks；不进平铺配对、不计步数——
        // 「已工作 N 步」口径保持为父回合自己的调用。
        const sp = lastRunningSpawn(process);
        if (sp) subApply(subtaskOf(sp, evt.parent, evt.index, evt.task), evt);
      } else if (t === "todo_update") {
        // 清单不再进时间线：右上角 📋 浮窗实时更新（回放走 /todos 接口），
        // 这里只吞掉事件，避免回放路径在对话流里画出清单卡。
      } else if (t === "done") {
        // 定稿：answer 以 done.answer 为权威正文（非空时覆盖流式累积）
        const authoritative = typeof evt.answer === "string" ? evt.answer : "";
        if (!answer) {
          if (authoritative) {
            answer = { kind: "answer", text: authoritative, mid: evt.mid || null, streaming: false };
            blocks.push(answer);
          }
        } else {
          if (authoritative) answer.text = authoritative;
          answer.streaming = false;
          if (evt.mid) answer.mid = evt.mid;
          if (!answer.text) {
            // 空回答不留空块
            const i = blocks.indexOf(answer);
            if (i >= 0) blocks.splice(i, 1);
            answer = null;
          }
        }
        if (process) {
          process.elapsed = evt.elapsed_s != null ? evt.elapsed_s : process.elapsed;
          process.running = false;  // 本轮定稿：秒数从此固定，不再跟着时钟走
        }
        if (evt.usage || evt.elapsed_s != null) {
          blocks.push({ kind: "meta", elapsed: evt.elapsed_s != null ? evt.elapsed_s : null, usage: evt.usage || null });
        }
        answer = null;
        lastTool = null;
      } else if (t === "turn_changes") {
        // 本回合的文件改动（后端 snapshot.diff，回合收尾前发出）。只有真有
        // 改动时后端才发，空 diff 不会到这里。它排在 done 之后、turn_end
        // 之前，不影响 answer 游标。重放路径不复现它：diff 是"该回合的增量"，
        // 需要当时的快照基线，历史接口不存快照 hash——回放时以 trace 里的
        // 写入步骤为准（同一批改动的工具级视图）。
        blocks.push({ kind: "changes", stat: evt.stat || "", diff: evt.diff || "",
                      truncated: !!evt.truncated, verification: evt.verification });
      } else if (t === "compacted") {
        blocks.push({ kind: "compact", summary: evt.summary || "" });
        process = null;
      } else if (t === "error" || t === "stopped") {
        blocks.push({ kind: "error", text: evt.message || evt.text || (t === "stopped" ? "已停止生成" : "出错了") });
        process = null;
      }
      // usage / turn_end / system_reminder 等：usage 已随 done 归入 meta；
      // turn_end 只做落盘收尾，不产块；system_reminder 已在 trace 里作 note。
    }

    // 收尾：正在流式的 answer 保留 streaming 标记（渲染层画光标）
    return blocks;
  }

  // ---------- 回放：存储消息 → Block[] ----------

  /*
   * 存储形状（实证自 db / agent）：
   *   { role:"user",      content: str | [{type:"text"|"image_url"},...], mid }
   *   { role:"assistant", content: str, trace: [...], stats: {...}, mid }
   *   { role:"assistant", content: null, tool_calls: [...] }   ← 中间轮，不占位
   *   { role:"tool",      tool_call_id, content }
   *   { role:"compact",   content: 摘要 }
   *
   * trace 条目（与实时事件不同形，故必须单独映射）：
   *   {type:"round", round, wrap_up?} / {type:"reasoning", text} /
   *   {type:"process_text", text} / {type:"tool_call", name, arguments} /
   *   {type:"tool_result", name, result} / {type:"system_reminder", kind}
   */
  // trace 条目 → process 块（回放与进行中快照共用；从 blocksFromHistory
  // 提升到模块级，app.js 的 artifact 路径也要用——见 runningTraceBlock）。
  function traceToProcess(trace, elapsed, running, startedAt) {
      const items = [];
      let steps = 0;
      let lastTool = null;
      let dualBoard = null;
      for (const e of Array.isArray(trace) ? trace : []) {
        if (!isObj(e)) continue;
        if (e.type === "dual_board" && isObj(e.state)) {
          dualBoard = e.state;
        } else if (e.type === "round") {
          items.push({ kind: "note", text: `思考 · 第 ${e.round} 轮`, roundHead: true, wrapUp: !!e.wrap_up });
        } else if (e.type === "reasoning") {
          if (e.text) items.push({ kind: "reasoning", text: e.text, live: !!e.live });
        } else if (e.type === "process_text") {
          items.push({ kind: "note", text: e.text || "", demoted: true });
        } else if (e.type === "tool_call") {
          const tool = {
            kind: "tool",
            name: e.name || "",
            arguments: e.arguments != null ? e.arguments : "{}",
            result: null,
            status: "running",
          };
          items.push(tool);
          lastTool = tool;
          steps += 1;
        } else if (e.type === "tool_result") {
          if (lastTool) {
            lastTool.result = e.result != null ? e.result : "";
            lastTool.status = toolStatus(lastTool.result);
            lastTool = null;
          } else {
            items.push({
              kind: "tool",
              name: e.name || "",
              arguments: "{}",
              result: e.result != null ? e.result : "",
              status: toolStatus(e.result),
              orphan: true,
            });
          }
        } else if (e.type === "system_reminder") {
          items.push({ kind: "note", text: "系统提醒", reminder: true });
        } else if (e.type === "sub_round" || e.type === "sub_tool_call" ||
                   e.type === "sub_tool_result" || e.type === "sub_truncated") {
          // 子代理过程条目（agent.py 以 sub_* 形态挂进父 trace）：归并进最近的
          // spawn_subagent 工具块。条目在 spawn 的 tool_call 与 tool_result
          // 之间落盘（串行信封），此刻该块必为 running；不带则丢弃。
          const sp = lastRunningSpawn({ items: items });
          if (sp) {
            const st = subtaskOf(sp, e.parent, null, "");
            if (e.type === "sub_round") {
              subApply(st, { kind: "round", round: e.round });
            } else if (e.type === "sub_tool_call") {
              subApply(st, { kind: "tool_call", name: e.name, arguments: e.arguments });
            } else if (e.type === "sub_tool_result") {
              subApply(st, { kind: "tool_result", name: e.name, result: e.result });
            } else {
              subApply(st, { kind: "note", text: e.text });
            }
          }
        }
      }
      if (!items.length && !dualBoard) return null;
      // running=true：进行中回合的快照块（app.py 历史接口的 running_trace）。
      // 带上 startedAt 后渲染层让秒数现算自跳、末位工具保持 running 徽章，
      // 与实时折叠条观感一致；切回页面不再只剩空壳。
      const proc = { kind: "process", steps: steps, elapsed: elapsed != null ? elapsed : null,
                     items: items, running: !!running, startedAt: startedAt };
      if (dualBoard) proc.dualBoard = dualBoard;
      return proc;
  }

  // 进行中回合的快照块：挂点在 user 消息（回放时还没有 assistant 落库行），
  // blocksFromHistory 的 user 分支与 app.js 的 artifact 分支共用。
  function runningTraceBlock(m) {
    if (!m || !m._runningTrace) return null;
    return traceToProcess(m._runningTrace, null, true, m._runningStartedAt);
  }

  function blocksFromHistory(msgs) {
    const blocks = [];

    for (const m of Array.isArray(msgs) ? msgs : []) {
      if (!isObj(m) || m.candidate) continue;

      if (m.role === "compact") {
        blocks.push({ kind: "compact", summary: m.content || "" });
        continue;
      }

      if (m.role === "user") {
        let text = "", instruction;
        let atts = [];
        if (Array.isArray(m.content)) {
          // 文件附件在存储消息里是后端 _build_user_message 注入的一段文本
          // （"用户附带了以下文件：\n\n### 附件文件：xxx（已存入附件区…）…"
          // 整段作为一个 text part），不是结构化字段。历史回放要把它还原成
          // 可点的文件附件，否则刷新后气泡里会出现一坨注入原文。
          const isAttachNote = (t) => typeof t === "string"
            && (t.indexOf("用户附带了以下文件：") === 0 || t.indexOf("### 附件文件：") === 0 || t.indexOf("### 附件文件夹：") === 0);
          const fileAtts = [];
          for (const p of m.content) {
            if (!isObj(p) || p.type !== "text" || !isAttachNote(p.text)) continue;
            const raw = p.text || "";
            for (const m2 of raw.matchAll(/### 附件文件：(.+?)（/g)) {
              if (m2[1]) fileAtts.push({ kind: "file", name: m2[1], preview: "" });
            }
            for (const m3 of raw.matchAll(/### 附件文件夹：([^\r\n]+)/g)) {
              const fp = (m3[1] || "").trim();
              if (!fp) continue;
              const segs = fp.split(/[\\/]/).filter(Boolean);
              fileAtts.push({ kind: "folder", name: segs[segs.length - 1] || fp, path: fp, preview: "" });
            }
          }
          const paragraphs = m.content
            .filter((p) => isObj(p) && p.type === "text")
            .map((p) => p.text || "")
            .filter((t) => !isAttachNote(t));
          instruction = paragraphs.join("\n");
          text = paragraphs.map(p => p.length > 600 ? p.slice(0, 600) + "…[附件内容已折叠]" : p).join("\n");
          atts = m.content
            .filter((p) => isObj(p) && p.type === "image_url")
            .map((p) => ({ kind: "image", name: "", preview: ((p.image_url || {}).url) || "" }));
          atts = atts.concat(fileAtts);
        } else {
          text = typeof m.content === "string" ? m.content : "";
        }
        blocks.push({ kind: "user", text: text, ...(instruction !== undefined && instruction !== text ? {instruction} : {}),
          ...(m.references?.length ? {references:m.references} : {}), atts: atts, skills: m.skills || [], mid: m.mid || null });
        // 进行中回合的快照（app.js 注入的 _runningTrace）挂在这条 user 消息上：
        // 回合尚未结束，assistant 行还不存在，紧跟用户气泡画 running 过程块
        const live = runningTraceBlock(m);
        if (live) blocks.push(live);
        continue;
      }

      if (m.role === "tool") {
        // 工具结果行：其 tool_call 在相邻 assistant 消息里，历史视图不单列，
        // 避免与 trace 里的 tool_result 重复（trace 才是过程轨迹的权威）。
        continue;
      }

      if (m.role === "assistant") {
        // 错误消息（后端错误路径落库，见 app.py 收尾处）：回放时渲染成与实时
        // 一致的错误卡，否则刷新/切会话后错误"凭空消失"，时间线上助手那边
        // 无声无息。retryable 标记透传给渲染层画"重试上一条"按钮。
        if (m.error) {
          blocks.push({ kind: "error", text: m.content || "出错了", retryable: !!m.retryable });
          continue;
        }
        // 中间轮（带 tool_calls 且正文是过程说明）：不占位——那段文字已随
        // 最终回答的 trace 以 process_text 落库，单独画会与实时视图割裂。
        if (Array.isArray(m.tool_calls) && m.tool_calls.length) continue;

        // 回放时若该消息携带 _runningTrace（app.js 注入的进行中回合快照），
        // 优先用它画 running 过程块——正式 trace 此时还不存在（回合未结束）
        if (m._runningTrace) {
          const live = traceToProcess(m._runningTrace, null, true, m._runningStartedAt);
          if (live) blocks.push(live);
        }

        const proc = traceToProcess(m.trace, m.stats && m.stats.elapsed_s);
        if (proc) blocks.push(proc);

        const text = typeof m.content === "string" ? m.content : "";
        if (text) blocks.push({ kind: "answer", text: text, mid: m.mid || null, streaming: false });

        if (m.stats) blocks.push({ kind: "meta", elapsed: m.stats.elapsed_s != null ? m.stats.elapsed_s : null, usage: m.stats.usage || null });
        continue;
      }
    }

    return blocks;
  }

  // ---------- 实时追踪器（增量渲染用）----------
  /*
   * 实时路径不能像回放那样「一次性渲染」：它有打字机效果（rAF 合帧）、
   * 气泡就地升级（流式小字 → done 时升级为正文卡）、摘要行秒数跳动等
   * 按时间驱动的行为。若每条 delta 都重跑 blocksFromEvents→renderBlocks，
   * 会每帧重建整个 DOM，打字机与滚动位置全毁。
   *
   * 所以实时路径保留增量 DOM 机制，但把「哪些工具在跑、配对到哪个结果、
   * 什么状态」这类**易错的记账逻辑**收到这里——与 blocksFromEvents 用同一
   * 套配对/状态判定，两路径不再各写一份（bug 温床正在这里）。
   *
   * 用法：每个回合 new 一个；feed(event) 逐条喂事件，返回本次产生的
   * 增量信息（如「刚配对上结果的工具块」），DOM 层据此更新节点。
   */
  function createLiveTracker() {
    let process = null;   // 当前回合的 process 记账
    let lastTool = null;  // 最近一个 running 的工具块
    let startedAt = null;  // 本回合起点（秒，来自 turn_start.started_at）

    function ensureProcess() {
      if (!process) process = { kind: "process", steps: 0, items: [], startedAt: startedAt };
      return process;
    }

    function reset() {
      process = null;
      lastTool = null;
    }

    /*
     * 喂一条事件。返回：
     *   null                       该事件与工具记账无关
     *   { kind:"tool_open", tool }  新工具开始跑（DOM 层画调用行）
     *   { kind:"tool_close", tool } 工具拿到结果（DOM 层画结果行/回填徽章）
     *   { kind:"tool_wait", tool }  权限确认（DOM 层画确认卡）
     */
    function feed(evt) {
      if (!isObj(evt)) return null;
      const t = evt.type;

      if (t === "turn_start") {
        reset();
        startedAt = Number(evt.started_at) > 0 ? Number(evt.started_at) : null;
        return null;
      }
      if (t === "round") {
        ensureProcess().items.push({ kind: "note", roundHead: true, text: `思考 · 第 ${evt.round} 轮` });
        return null;
      }
      if (t === "reasoning_delta") {
        return null;  // 思考流归 DOM 层的 thinkEl，不占步数
      }
      if (t === "tool_call") {
        const tool = {
          kind: "tool",
          name: evt.name || "",
          arguments: evt.arguments != null ? evt.arguments : "{}",
          result: null,
          status: "running",
        };
        ensureProcess().items.push(tool);
        ensureProcess().steps += 1;
        lastTool = tool;
        return { kind: "tool_open", tool: tool };
      }
      if (t === "tool_result") {
        // 与 blocksFromEvents 完全同一套配对规则：回填最近一个同名「未终态」
        // 块（running 或 waiting）。waiting 也要认——权限流程里 permission_request
        // 自己建块、后端不发 tool_call，只认 running 会漏配成孤儿块。
        const items = process ? process.items : [];
        let target = null;
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i];
          if (it.kind === "tool" && (it.status === "running" || it.status === "waiting") &&
              (!evt.name || it.name === evt.name)) {
            target = it;
            break;
          }
        }
        if (!target && lastTool &&
            (lastTool.status === "running" || lastTool.status === "waiting")) target = lastTool;
        if (target) {
          target.result = evt.result != null ? evt.result : "";
          target.status = toolStatus(target.result);
        } else {
          target = {
            kind: "tool",
            name: evt.name || "",
            arguments: "{}",
            result: evt.result != null ? evt.result : "",
            status: toolStatus(evt.result),
            orphan: true,
          };
          ensureProcess().items.push(target);
        }
        lastTool = null;
        return { kind: "tool_close", tool: target };
      }
      if (t === "permission_request") {
        // 字段按后端真实事件体：{id, tool, input, reason}（见 agent.py）
        const tool = {
          kind: "tool",
          name: evt.tool || "",
          arguments: evt.input != null
            ? (typeof evt.input === "string" ? evt.input : JSON.stringify(evt.input))
            : "{}",
          result: null,
          status: "waiting",
          permission: { request_id: evt.id || null, reason: evt.reason || "", why: evt.why || "" },
        };
        ensureProcess().items.push(tool);
        // 与 blocksFromEvents 同一口径：权限确认也算一步
        ensureProcess().steps += 1;
        return { kind: "tool_wait", tool: tool };
      }
      return null;
    }

    function state() {
      return process;
    }

    return { feed: feed, state: state, reset: reset };
  }

  return {
    blocksFromEvents: blocksFromEvents,
    blocksFromHistory: blocksFromHistory,
    createLiveTracker: createLiveTracker,
    // 进行中回合快照 → process 块：user 分支（blocksFromHistory）与 app.js
    // 的 artifact 路径共用
    runningTraceBlock: runningTraceBlock,
    // 导出给测试与渲染层复用
    _toolStatus: toolStatus,
    _parseResult: parseResult,
  };
});
