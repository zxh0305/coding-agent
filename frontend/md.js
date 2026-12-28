// Markdown 渲染引擎（marked + DOMPurify + highlight.js）
// =====================================================
// 三个库 vendor 在 frontend/vendor/（无构建、改动直达的项目约定不变）：
//   * marked 把模型输出的 markdown 解析成 HTML（GFM 表格/嵌套列表/删除线，
//     手搓版覆盖不了的语法从此全部正确）；
//   * DOMPurify 对产出 HTML 消毒——模型输出是不可信内容，marked 的 HTML 里
//     若混入 <script>/onerror=/javascript: 一律剥掉，这是安全闸，绝不可省；
//   * highlight.js 给代码块上色（github-dark 主题，配合 --code-dark 深底）。
// 流式期间仍走 textContent 快刷（rAF 批量），定稿才走本渲染——与思考流不解析
// markdown 是同一条性能决策：字数越多越卡的根源就是流式反复全量解析。
//
// 兜底：三个库任意缺失（如被人挪走了 vendor/ 目录）时整段按纯文本渲染，
// 绝不退回旧的手搓解析器——半吊子解析是最坏状态。

// ---------- Markdown 渲染引擎（marked + DOMPurify + highlight.js） ----------
// 三个库 vendor 在 frontend/vendor/（无构建、改动直达的项目约定不变）：
//   * marked 把模型输出的 markdown 解析成 HTML（GFM 表格/嵌套列表/删除线，
//     手搓版覆盖不了的语法从此全部正确）；
//   * DOMPurify 对产出 HTML 消毒——模型输出是不可信内容，marked 的 HTML 里
//     若混入 <script>/onerror=/javascript: 一律剥掉，这是安全闸，绝不可省；
//   * highlight.js 给代码块上色（github-dark 主题，配合 --code-dark 深底）。
// 流式期间仍走 textContent 快刷（rAF 批量），定稿才走本渲染——与思考流不解析
// markdown 是同一条性能决策：字数越多越卡的根源就是流式反复全量解析。
//
// 兜底：三个库任意缺失（如被人挪走了 vendor/ 目录）时整段按纯文本渲染，
// 绝不退回旧的手搓解析器——半吊子解析是最坏状态。
const MD_READY = typeof window.marked?.parse === "function"
  && typeof window.DOMPurify?.sanitize === "function";

// 消毒白名单：只留纯 HTML 展示面。style 属性整体剥掉（防样式注入破坏版式，
// ZCode 设计规范同样禁任意内联字号/颜色）；class 保留（hljs 高亮靠它）。
function sanitizeMarkdownHtml(html) {
  return window.DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "input", "button", "iframe", "object", "embed"],
    FORBID_ATTR: ["style", "srcset"],
  });
}

// 代码块一键复制：优先异步剪贴板 API；非 https 环境（局域网手机访问 http://ip:端口）
// 没有 navigator.clipboard，退回 execCommand——两条路都失败才算失败（与 bubble_actions.js 同策略）。
async function copyCodeBlock(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

// 回答里的 ![](shots/x.png) 这类工作区相对路径：浏览器按页面地址解析必然 404
// （图片裂成 alt 文本）。改写成后端会话工作区图片接口（带 ?token=，<img> 带不了
// 请求头），由后端把相对路径落到该会话工作区并做边界/扩展名校验。
// 已有 URL（http(s)/data:/blob:/协议相对/站内 /api/ 接口/锚点）一律原样保留。
function resolveMarkdownImageSrc(src) {
  const raw = String(src || "").trim();
  if (!raw) return src;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/api\/|#)/i.test(raw)) return src;
  const sid = (typeof currentSession === "string") ? currentSession : "";
  if (!sid) return src;  // 无会话上下文（如独立渲染）时保持原样
  const tok = (typeof authToken === "string") ? authToken : "";
  const path = raw.replace(/^\.\//, "");
  let url = `/api/sessions/${encodeURIComponent(sid)}/workspace/image?path=${encodeURIComponent(path)}`;
  if (tok) url += `&token=${encodeURIComponent(tok)}`;
  return url;
}

// 把 marked 的标准标签回填成本项目既有的 .md-* 类名——.bubble.md 与
// .docs-view 两套排版 CSS（间距/字号/表格滚动）原样复用，一行都不用改。
function decorateMarkdown(root, opts) {
  const skipMermaid = Boolean(opts && opts.skipMermaid);
  root.querySelectorAll("p").forEach((el) => el.classList.add("md-p"));
  root.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach((el) => {
    // h5/h6 归并到 md-h4 的字号层级（旧渲染器同规则），标签本身不变
    el.classList.add("md-h", "md-h" + Math.min(Number(el.tagName[1]), 4));
  });
  root.querySelectorAll("blockquote").forEach((el) => el.classList.add("md-quote"));
  root.querySelectorAll("hr").forEach((el) => el.classList.add("md-hr"));
  root.querySelectorAll("ul,ol").forEach((el) => el.classList.add("md-list"));
  root.querySelectorAll("table").forEach((el) => {
    el.classList.add("md-table");
    const wrap = document.createElement("div");
    wrap.className = "md-table-wrap";
    el.replaceWith(wrap);
    wrap.appendChild(el);  // 列多时横向滚动，不撑破气泡
  });
  root.querySelectorAll("pre").forEach((pre) => {
    pre.classList.add("md-pre");
    const code = pre.querySelector("code");
    // 先取纯代码文本：后面插入的语言角标/复制按钮不能被算进复制内容
    const codeText = code ? code.textContent : pre.textContent;
    const lang = code ? (code.className.match(/language-([\w+#.-]+)/) || [])[1] : null;
    // ```mermaid 围栏：换成图容器异步渲染成 SVG（流式尾块 skipMermaid 时仍按普通代码块显示，
    // 定稿全量渲染时才出图，避免每帧重排）。渲染失败会原样退回代码块。
    if (lang && /^mermaid$/i.test(lang) && !skipMermaid) {
      mountMermaidBlock(pre, codeText || "");
      return;
    }
    if (lang) {  // 语言角标（与旧渲染器的 .md-lang 同样式）
      const tag = document.createElement("span");
      tag.className = "md-lang";
      tag.textContent = lang;
      pre.insertBefore(tag, pre.firstChild);
    }
    // 一键复制按钮：用 DOM API 创建（不走 innerHTML，天然免消毒，安全闸不受影响）
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "md-copy-btn";
    copyBtn.textContent = "复制";
    copyBtn.title = "复制代码";
    copyBtn.setAttribute("aria-label", "复制代码");
    copyBtn.addEventListener("click", async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const ok = await copyCodeBlock(codeText || "");
      if (!ok) {
        if (typeof toast === "function") toast("复制失败：浏览器拒绝了剪贴板访问", "error");
        return;
      }
      copyBtn.textContent = "已复制";
      copyBtn.classList.add("copied");
      clearTimeout(copyBtn._mdCopyTimer);
      copyBtn._mdCopyTimer = setTimeout(() => {
        copyBtn.textContent = "复制";
        copyBtn.classList.remove("copied");
      }, 1500);
    });
    pre.insertBefore(copyBtn, pre.firstChild);
    if (lang) pre.classList.add("md-pre-copy");
  });
  root.querySelectorAll("a").forEach((a) => {
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  });
  root.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("src") || "";
    const resolved = resolveMarkdownImageSrc(src);
    if (resolved && resolved !== src) img.setAttribute("src", resolved);
    img.loading = "lazy";
  });
  return root;
}

function renderMarkdown(src, opts) {
  const root = document.createDocumentFragment();
  const text = String(src || "");
  if (!text) return root;
  const skipHighlight = Boolean(opts && opts.skipHighlight);
  if (MD_READY) {
    let html = "";
    try {
      html = window.marked.parse(text, { gfm: true, breaks: true, async: false });
    } catch { /* 解析失败按纯文本兜底 */ }
    if (html) {
      const tpl = document.createElement("template");
      tpl.innerHTML = sanitizeMarkdownHtml(html);
      decorateMarkdown(tpl.content, { skipMermaid: skipHighlight });
      if (!skipHighlight && window.hljs) {
        tpl.content.querySelectorAll("pre code").forEach((code) => {
          try { window.hljs.highlightElement(code); } catch { /* 高亮失败不致命 */ }
        });
      }
      root.appendChild(tpl.content);
      return root;
    }
  }
  const p = document.createElement("p");
  p.className = "md-p";
  p.textContent = text;
  root.appendChild(p);
  return root;
}

/**
 * 将流式 Markdown 按顶层块边界切分为 { committed: string[], tail: string }：
 * - 严格感知围栏代码块（``` / ~~~），绝不在代码块内部误切；
 * - 已闭合的块只渲染一次（含 hljs 高亮），流式期间永不销毁重绘，彻底消除 80ms 整段闪烁；
 * - 仅活跃尾块每帧（rAF 60fps）轻量更新。
 */
function splitStreamingBlocks(src) {
  const text = String(src || "");
  if (!text) return { committed: [], tail: "" };
  const lines = text.split("\n");
  const blocks = [];
  let buf = [];
  let fence = null; // 当前打开的围栏标记（如 "```" 或 "~~~"）

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) {
        fence = m[1][0].repeat(m[1].length);
      } else if (m[1][0] === fence[0] && m[1].length >= fence.length && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        fence = null;
      }
      buf.push(line);
      continue;
    }
    if (!fence && line.trim() === "") {
      if (buf.length > 0) {
        blocks.push(buf.join("\n"));
        buf = [];
      }
      continue;
    }
    buf.push(line);
  }
  if (buf.length > 0) blocks.push(buf.join("\n"));
  if (blocks.length === 0) return { committed: [], tail: "" };
  // 最后一个块作为正在增长的活跃尾块（若结尾已有双换行，说明它也刚闭合，但仍放在 tail 里等待后续输入）
  return {
    committed: blocks.slice(0, -1),
    tail: blocks[blocks.length - 1],
  };
}

/**
 * 仅为流式预览补全尾块未闭合的 Markdown 语法（围栏代码块 / 行内代码 / 加粗），
 * 绝不截断或删除任何原文字符（100% 中文安全）。
 */
function closeIncompleteMarkdown(src) {
  let out = String(src || "");
  if (!out) return out;
  // 1. 检查未闭合的围栏代码块
  const lines = out.split("\n");
  let openFence = null;
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      if (!openFence) openFence = m[1][0].repeat(m[1].length);
      else if (m[1][0] === openFence[0] && m[1].length >= openFence.length && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        openFence = null;
      }
    }
  }
  if (openFence) {
    return out + "\n" + openFence;
  }
  // 2. 检查未闭合的行内反引号（仅最后一行）
  const lastLine = lines[lines.length - 1] || "";
  const btCount = (lastLine.match(/`/g) || []).length;
  if (btCount % 2 === 1) {
    out += "`";
  }
  // 3. 检查未闭合的 ** 加粗（排除反引号内部后的简化偶数统计）
  const stripped = lastLine.replace(/`[^`]*`/g, "");
  const boldCount = (stripped.match(/\*\*/g) || []).length;
  if (boldCount % 2 === 1) {
    out += "**";
  }
  return out;
}

/**
 * 分块增量流式渲染（60fps rAF 友好）：
 * - 已完成块冻结在 .md-committed 中，只追加新完成的块，永不全量 replaceChildren；
 * - 仅更新最后一个活跃块 .md-tail，单块解析 <0.3ms，消除 80ms 节流卡顿与跳动。
 */
const _streamMdState = new WeakMap();

function renderStreamingMarkdown(el, text) {
  if (!el) return;
  el.classList.add("md");
  const { committed, tail } = splitStreamingBlocks(text);

  let st = _streamMdState.get(el);
  if (!st || !el.contains(st.committedEl) || !el.contains(st.tailEl) || committed.length < st.committedCount) {
    const committedEl = document.createElement("div");
    committedEl.className = "md-committed";
    const tailEl = document.createElement("div");
    tailEl.className = "md-tail";
    el.replaceChildren(committedEl, tailEl);
    st = { committedEl, tailEl, committedCount: 0, lastTail: "" };
    _streamMdState.set(el, st);
  }

  // 仅增量追加新闭合的块（带完整语法高亮），已渲染的旧块纹丝不动
  while (st.committedCount < committed.length) {
    const blockEl = document.createElement("div");
    blockEl.className = "md-block";
    blockEl.appendChild(renderMarkdown(committed[st.committedCount]));
    st.committedEl.appendChild(blockEl);
    st.committedCount += 1;
  }

  // 仅更新活跃尾块（跳过高亮保证 60fps，且自动补全未闭合语法）
  if (tail !== st.lastTail) {
    st.lastTail = tail;
    if (tail) {
      st.tailEl.replaceChildren(renderMarkdown(closeIncompleteMarkdown(tail), { skipHighlight: true }));
    } else {
      st.tailEl.replaceChildren();
    }
  }
}

// ---------- Mermaid 图渲染（vendor/mermaid.min.js 懒加载） ----------
// 用户提报「不支持渲染 mermaid」：```mermaid 围栏此前只当普通代码块显示。
// 定稿渲染时把 language-mermaid 的 <pre> 换成 .md-mermaid 容器，异步渲染成 SVG：
//   * mermaid.min.js 约 3.5MB，只在页面真的出现 mermaid 块时才按需加载（首屏零代价）；
//   * 渲染失败（语法错误 / 脚本加载失败）原样退回代码块并提示，绝不吞掉原文；
//   * 流式尾块（skipMermaid）仍走普通代码块，定稿全量渲染时才出图。
let _mermaidLoadPromise = null;
let _mermaidSeq = 0;

function loadMermaid() {
  if (typeof window.mermaid?.render === "function") return Promise.resolve(window.mermaid);
  if (_mermaidLoadPromise) return _mermaidLoadPromise;
  _mermaidLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "vendor/mermaid.min.js";
    script.async = true;
    script.onload = () => {
      const m = window.mermaid;
      if (typeof m?.render !== "function") {
        _mermaidLoadPromise = null;
        reject(new Error("mermaid 未导出全局对象"));
        return;
      }
      try {
        const isDark = document.documentElement?.getAttribute?.("data-theme") === "dark";
        const r = m.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: isDark ? "dark" : "default",
        });
        if (r && typeof r.then === "function") { r.then(() => resolve(m), reject); return; }
      } catch { /* 初始化失败留给 render 抛错 */ }
      resolve(m);
    };
    script.onerror = () => {
      _mermaidLoadPromise = null;
      script.remove();
      reject(new Error("mermaid 脚本加载失败"));
    };
    document.head.appendChild(script);
  });
  return _mermaidLoadPromise;
}

function makeMdCopyButton(text) {
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "md-copy-btn";
  copyBtn.textContent = "复制";
  copyBtn.title = "复制代码";
  copyBtn.setAttribute("aria-label", "复制代码");
  copyBtn.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const ok = await copyCodeBlock(text || "");
    if (!ok) {
      if (typeof toast === "function") toast("复制失败：浏览器拒绝了剪贴板访问", "error");
      return;
    }
    copyBtn.textContent = "已复制";
    copyBtn.classList.add("copied");
    clearTimeout(copyBtn._mdCopyTimer);
    copyBtn._mdCopyTimer = setTimeout(() => {
      copyBtn.textContent = "复制";
      copyBtn.classList.remove("copied");
    }, 1500);
  });
  return copyBtn;
}

function mountMermaidBlock(pre, src) {
  const container = document.createElement("div");
  container.className = "md-mermaid";
  const bar = document.createElement("div");
  bar.className = "md-mermaid-bar";
  const tag = document.createElement("span");
  tag.className = "md-lang";
  tag.textContent = "mermaid";
  bar.append(tag, makeMdCopyButton(src));
  const body = document.createElement("div");
  body.className = "md-mermaid-body";
  body.textContent = "mermaid 渲染中…";
  container.append(bar, body);
  pre.replaceWith(container);
  renderMermaidInto(container, src);
}

async function renderMermaidInto(container, src) {
  const body = container.querySelector(".md-mermaid-body");
  const id = "md-mermaid-" + (++_mermaidSeq);
  try {
    const mermaid = await loadMermaid();
    // parse 先行校验：语法错误时不留下 mermaid 注入到 body 的错误 SVG
    if (typeof mermaid.parse === "function") {
      const parsed = await mermaid.parse(src, { suppressErrors: true });
      if (parsed === false) throw new Error("语法错误");
    }
    const out = await mermaid.render(id, src);
    const svg = out && out.svg ? out.svg : String(out || "");
    if (!svg) throw new Error("未产出图形");
    body.innerHTML = svg;  // securityLevel=strict 下 mermaid 自身已对标签消毒
    if (out && typeof out.bindFunctions === "function") out.bindFunctions(body);
    container.classList.add("md-mermaid-ready");
  } catch (err) {
    // 失败时 mermaid 可能在 body 上残留错误节点（#md-mermaid-N / #dmd-mermaid-N），清掉
    for (const strayId of [id, "d" + id]) {
      const stray = document.getElementById(strayId);
      if (stray && stray.parentNode === document.body) stray.remove();
    }
    mermaidFallback(container, src, err && err.message ? err.message : "渲染失败");
  }
}

function mermaidFallback(container, src, reason) {
  const wrap = document.createElement("div");
  wrap.className = "md-mermaid md-mermaid-failed";
  const hint = document.createElement("div");
  hint.className = "md-mermaid-err";
  hint.textContent = "mermaid 渲染失败（" + reason + "），以下为原始源码";
  const pre = document.createElement("pre");
  pre.className = "md-pre md-pre-copy";
  const tag = document.createElement("span");
  tag.className = "md-lang";
  tag.textContent = "mermaid";
  pre.append(tag, makeMdCopyButton(src));
  const code = document.createElement("code");
  code.className = "language-mermaid";
  code.textContent = src;
  pre.appendChild(code);
  wrap.append(hint, pre);
  container.replaceWith(wrap);
}

if (typeof globalThis !== "undefined") {
  globalThis.__mdStreaming = { splitStreamingBlocks, closeIncompleteMarkdown };
  globalThis.__mdMermaid = { loadMermaid, renderMermaidInto, mountMermaidBlock };
  globalThis.__mdImage = { resolveMarkdownImageSrc };
}
