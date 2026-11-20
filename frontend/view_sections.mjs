// 把 app.js 的某个 // ---------- 分节抽成独立模块文件，并自动把外部依赖改成注入。
//
// 为什么需要：app.js 是无构建、按 <script> 顺序共享全局作用域的统一脚本。
// 抽一节出去时最容易犯的错不是语法错，而是：
//   * 引用漏声明（在 app.js 里靠别的节顶层 var 活着，抽走后 ReferenceError）；
//   * 抽走后下一节首尾粘连（行号切错，吞掉一个 let）；
//   * 被抽的代码读写只有 app.js 才有的符号（比如 currentSession），
//     模块只是"换了个位置的全局变量"。
// 这三类错误单跑 app.js 看不出来——页面能起，点到那个功能才炸。
//
// 做法（不拼正则，手写一个小词法器）：
//   1. tokenize：注释、字符串/模板、正则字面量、标识符、标点分开；
//   2. 分析：本节的顶层声明 vs 外部标识符（app.js 顶层有、本节没有）；
//   3. 重写：外部标识符只按"引用形态"改写——
//        foo(  → deps.foo(      foo.  → deps.foo.      裸 foo → deps.foo
//      字符串、注释、属性名、对象键名一律不动；token 级替换不会吃掉引号；
//      裸引用且不在取值语义时直接报错，让人决定。
//   4. 生成 umd / factory 两种外形，并打印剩余文件需要补的委托清单。
//
// 用法：
//   node view_sections.mjs app.js --section 45:66 --name StallRuntime --style umd
//   node view_sections.mjs app.js --section 205:269 --name BubbleActions --style factory
import fs from "node:fs";
import vm from "node:vm";

function usage(msg) {
  if (msg) console.error(msg);
  console.error("usage: view_sections.mjs <file> --section A:B [--section C:D ...] --name <Module> [--style umd|factory|plain] [--out path]");
  process.exit(2);
}

const argv = process.argv.slice(2);
const file = argv.shift();
if (!file) usage();
const sections = [], out = { name: null, style: "umd", path: null };
while (argv.length) {
  const a = argv.shift();
  if (a === "--section") {
    const [s, e] = (argv.shift() || "").split(":").map(Number);
    if (!(s >= 1 && e >= s)) usage(`bad --section ${s}:${e}`);
    sections.push([s, e]);
  } else if (a === "--name") out.name = argv.shift();
  else if (a === "--style") out.style = argv.shift();
  else if (a === "--out") out.path = argv.shift();
  else usage(`unknown arg ${a}`);
}
if (!sections.length || !out.name) usage();

const allLines = fs.readFileSync(file, "utf8").split("\n");
for (const [s, e] of sections) if (e > allLines.length) usage(`section ${s}:${e} beyond EOF (${allLines.length})`);
const inSection = (i) => sections.some(([s, e]) => i + 1 >= s && i + 1 <= e);
const extracted = allLines.filter((_, i) => inSection(i)).join("\n");
const remaining = allLines.filter((_, i) => !inSection(i)).join("\n");

const KEYWORDS = new Set("if else return function const let var new typeof async await class for while try catch finally throw switch case break continue delete in of instanceof void yield do export import default".split(" "));
const GLOBALS = new Set(("undefined null true false this arguments globalThis window document console Math JSON Date " +
  "Promise Set Map WeakMap WeakSet Array Object String Number Boolean Symbol Error TypeError RangeError RegExp Intl " +
  "setTimeout clearTimeout setInterval clearInterval requestAnimationFrame cancelAnimationFrame fetch AbortController " +
  "URL URLSearchParams Blob File FileReader FormData localStorage sessionStorage indexedDB Event CustomEvent " +
  "MutationObserver IntersectionObserver ResizeObserver DOMParser Image atob btoa structuredClone queueMicrotask " +
  "escape unescape NaN Infinity isNaN parseInt parseFloat encodeURIComponent decodeURIComponent crypto performance " +
  "navigator location history alert confirm prompt self exports module require").split(" "));

// ---------------- 词法器 ----------------
// token: { type: "ident"|"num"|"str"|"tpl"|"regex"|"punct"|"comment", value, start, end }
// 只需要足够区分"引用位置"与"非引用位置"，正则字面量靠前一个有效 token 判断。
function tokenize(src) {
  const toks = [];
  let i = 0;
  const prevSignificant = (n = 1) => {
    for (let k = toks.length - 1, c = 0; k >= 0; k--) {
      if (toks[k].type === "comment") continue;
      if (++c === n) return toks[k];
    }
    return null;
  };
  while (i < src.length) {
    const ch = src[i], next = src[i + 1];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && next === "/") {
      const end = src.indexOf("\n", i); const e = end < 0 ? src.length : end;
      toks.push({ type: "comment", value: src.slice(i, e), start: i, end: e }); i = e; continue;
    }
    if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2); const e = end < 0 ? src.length : end + 2;
      toks.push({ type: "comment", value: src.slice(i, e), start: i, end: e }); i = e; continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) { if (src[j] === "\\") j++; j++; }
      toks.push({ type: "str", value: src.slice(i, j + 1), start: i, end: j + 1 }); i = j + 1; continue;
    }
    if (ch === "`") {
      let j = i + 1, depth = 0;
      while (j < src.length) {
        if (src[j] === "\\") { j += 2; continue; }
        if (j === i + 1 || src[j] !== "${" || depth === 0) {
          if (src[j] === "`" && depth === 0) break;
          if (src[j] === "$" && src[j + 1] === "{") { depth++; j += 2; continue; }
        }
        if (depth > 0 && src[j] === "}") depth--;
        j++;
      }
      toks.push({ type: "tpl", value: src.slice(i, j + 1), start: i, end: j + 1 }); i = j + 1; continue;
    }
    if (ch === "/") {
      const p = prevSignificant();
      const regexOk = !p || (p.type === "punct" && !/^[)\]}]$/.test(p.value)) || (p.type === "ident" && KEYWORDS.has(p.value));
      if (regexOk) {
        let j = i + 1, cls = false;
        while (j < src.length) {
          const c = src[j];
          if (c === "\\") { j += 2; continue; }
          if (c === "[") cls = true;
          else if (c === "]") cls = false;
          else if (c === "/" && !cls) { j++; break; }
          else if (c === "\n") break;
          j++;
        }
        while (j < src.length && /[a-z]/i.test(src[j])) j++;
        toks.push({ type: "regex", value: src.slice(i, j), start: i, end: j }); i = j; continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[\w$]/.test(src[j])) j++;
      toks.push({ type: "ident", value: src.slice(i, j), start: i, end: j }); i = j; continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[\w.]/.test(src[j])) j++;
      toks.push({ type: "num", value: src.slice(i, j), start: i, end: j }); i = j; continue;
    }
    // 多字符标点（顺序敏感）
    const three = src.slice(i, i + 3), two = src.slice(i, i + 2);
    const multi = ["===", "!==", "...", "**="].includes(three) ? three
      : ["=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "**"].includes(two) ? two
      : null;
    const v = multi || ch;
    toks.push({ type: "punct", value: v, start: i, end: i + v.length }); i += v.length;
  }
  return toks;
}

// 只看"有效"（非注释）的 token 序列，供声明/引用分析
const sig = (toks) => toks.filter((t) => t.type !== "comment");

// ---------------- 顶层声明 ----------------
function topLevelDecls(src) {
  const toks = sig(tokenize(src));
  const names = new Set();
  let depth = 0;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.type === "punct" && /^[([{]$/.test(t.value)) depth++;
    else if (t.type === "punct" && /^[)\]}]$/.test(t.value)) depth--;
    if (depth !== 0 || t.type !== "ident") continue;
    const nx = toks[k + 1];
    if (t.value === "function" || t.value === "class") {
      let m = k + 1;
      if (toks[m]?.value === "*") m++;
      if (toks[m]?.type === "ident") names.add(toks[m].value);
    } else if (["const", "let", "var"].includes(t.value) && nx?.type === "ident") {
      // 只取紧跟在关键字后的标识符；多声明的后续名字在分析时由"是否外部"兜底
      names.add(nx.value);
      let m = k + 1, d = 0;
      while (m < toks.length) {
        const v = toks[m].value;
        if (toks[m].type === "punct") {
          if (/^[([{]$/.test(v)) d++;
          else if (/^[)\]}]$/.test(v)) { if (d === 0) break; d--; }
          else if (v === ";" && d === 0) break;
          else if (v === "," && d === 0 && toks[m + 1]?.type === "ident") names.add(toks[++m].value);
        }
        m++;
      }
    }
  }
  return names;
}

// ---------------- 外部引用分析 ----------------
function analyze(extracted, remaining) {
  const toks = sig(tokenize(extracted));
  const declaredHere = topLevelDecls(extracted);
  const declaredFile = topLevelDecls(remaining);
  const theFile = new Set(declaredFile);
  for (const n of declaredHere) theFile.delete(n);

  // 所有"声明出来的名字"（含函数参数、函数内 const/let）都算本地
  const localNames = new Set(declaredHere);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.type === "ident" && ["const", "let", "var", "function", "class"].includes(t.value)
      && toks[k + 1]?.type === "ident") localNames.add(toks[k + 1].value);
    if (t.type === "ident" && toks[k + 1]?.value === "=>" ) localNames.add(t.value);
    if (t.type === "ident" && toks[k + 1]?.value === "(" && ["function"].includes(toks[k - 1]?.value)) localNames.add(t.value);
  }

  // 位置分类：ident 前面是 . / ?. 时是属性名；后面是 : 且前面是 { 或 , 时是对象键
  const refs = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.type !== "ident") continue;
    const prev = toks[k - 1], prev2 = toks[k - 2], next = toks[k + 1];
    if (prev && prev.type === "punct" && (prev.value === "." || prev.value === "?.")) continue;   // 属性
    if (next && next.type === "punct" && next.value === ":" && (!prev || ["{", ",", "?"].includes(prev.value))) continue; // 键名
    if (prev && prev.type === "ident" && ["function"].includes(prev.value)) continue;            // 函数名
    if (KEYWORDS.has(t.value) || GLOBALS.has(t.value) || localNames.has(t.value)) continue;
    refs.push({ name: t.value, k, prev, next });
  }
  const own = new Set(refs.filter((r) => theFile.has(r.name)).map((r) => r.name));
  const external = [...own].filter((n) => !declaredHere.has(n));
  const unresolved = [...new Set(refs.filter((r) => !theFile.has(r.name)).map((r) => r.name))]
    .filter((n) => !declaredHere.has(n));
  return { toks, declaredHere, declaredFile, external, unresolved };
}

// ---------------- 重写（token 级） ----------------
function rewrite(extracted, deps) {
  const toks = tokenize(extracted);
  const sigIdx = toks.map((t, i) => (t.type === "comment" ? -1 : i));
  let lastSig = -1;
  const nextSig = (i, n = 1) => {
    for (let k = i + 1, c = 0; k < toks.length; k++) {
      if (toks[k].type === "comment") continue;
      if (++c === n) return toks[k];
    }
    return null;
  };
  const depSet = new Set(deps);
  const edits = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "comment") continue;
    if (t.type === "ident") {
      if (depSet.has(t.value)) {
        const nx = nextSig(i);
        const prev = lastSig >= 0 ? toks[lastSig] : null;
        const isProp = prev && prev.type === "punct" && (prev.value === "." || prev.value === "?.");
        const isKey = nx && nx.type === "punct" && nx.value === ":" && (!prev || ["{", ",", "?"].includes(prev.value));
        const isDeclName = prev && prev.type === "ident" && ["const", "let", "var", "function", "class"].includes(prev.value);
        if (!isProp && !isKey && !isDeclName) {
          edits.push({ start: t.start, end: t.end, text: `deps.${t.value}` });
        }
      }
    } else if (t.type === "tpl") {
      // 模板里的 ${expr} 递归重写（只处理表达式片段）
      let v = t.value;
      if (deps.length) {
        v = v.replace(/\$\{([^}]*)\}/g, (m, expr) => `\${${rewrite(expr, deps).trim()}}`);
      }
      if (v !== t.value) edits.push({ start: t.start, end: t.end, text: v });
    }
    lastSig = i;
  }
  let out = extracted;
  for (const e of edits.sort((x, y) => y.start - x.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

// ---------------- 主流程 ----------------
const { declaredHere, external, unresolved } = analyze(extracted, remaining);

let body;
try { body = rewrite(extracted, external); } catch (e) { console.error(e.message); process.exit(1); }
// 重写后重新分析一遍：仍有外部引用就说明有位置没处理到
const after = analyze(body, remaining);

const indent = (n) => body.split("\n").map((l) => (l.trim() ? " ".repeat(n) + l : l)).join("\n");
const header = `// AUTO-EXTRACTED from ${file} sections ${sections.map(([s, e]) => `${s}:${e}`).join(", ")}
// deps（由装配根注入；模块自身不读外部全局）: ${external.join(", ") || "无"}
`;
let moduleText;
if (out.style === "plain") {
  moduleText = header + body + "\n";
} else if (out.style === "factory") {
  moduleText = `${header}
function create${out.name}(deps) {
${indent(2)}

  return {};   // TODO: 补导出
}
`;
} else {
  moduleText = `${header}
(function (root, factory) {
  // 浏览器（挂全局）与 Node（module.exports）双用：单测在 Node 里跑，
  // 页面里直接 <script> 引入，无需构建步骤（与 queue_state.js 同一套写法）。
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.CodingAgent${out.name} = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /** 装配根注入宿主能力；本模块不读任何外部全局。 */
  function create${out.name}(deps) {
${indent(4)}

    return {};   // TODO: 补导出
  }
  return { create${out.name} };
});
`;
}

if (out.path) fs.writeFileSync(out.path, moduleText);
else process.stdout.write(moduleText);

const stillUsed = [...declaredHere].filter((d) => new Set(sig(tokenize(remaining)).filter((t) => t.type === "ident").map((t) => t.value)).has(d));
console.error(`\n== ${file} → ${out.name} (style=${out.style}) ==`);
console.error(`moved out (${declaredHere.size}): ${[...declaredHere].sort().join(" ") || "—"}`);
console.error(`deps injected (${external.length}): ${external.join(" ") || "—"}`);
console.error(`UNRESOLVED (${unresolved.length}): ${unresolved.join(" ") || "— (good)"}`);
console.error(`still external AFTER rewrite (${after.external.length}): ${after.external.join(" ") || "— (good)"}`);
console.error(`still referenced by remaining file (needs delegation): ${stillUsed.join(" ") || "—"}`);
