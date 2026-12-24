// 从本机 lucide-react 1.17.0（ISC）抽取图标子集，生成 frontend/icons.js（UMD：浏览器全局 Icons / Node module.exports）。
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const SRC = "/Users/meta/Documents/AI_project/ZCode/node_modules/lucide-react/dist/esm/icons";
const OUT = process.argv[2] || new URL("../icons.js", import.meta.url).pathname;
// 用法：node frontend/tools/gen-icons.mjs [输出路径]。依赖同级 ZCode 仓库里安装的 lucide-react（只读其图标数据）。
// 别名: lucide 名（别名为空时与 lucide 名相同）
const WANT = `plus search archive paperclip folder folder-open folder-plus folder-search shield shield-check shield-alert shield-off
file-text file-code file-braces file-diff file-plus files sparkles wand-sparkles brain settings-2 globe git-branch x
chevron-down chevron-up chevron-right chevron-left arrow-up arrow-right arrow-left arrow-down square copy check pencil trash-2
database flask-conical clock play terminal eye hash panel-left panel-right panel-right-close panel-right-open sun moon cpu
refresh-cw external-link download image list-checks wrench user log-out sliders-horizontal corner-down-left zap map-pin house
monitor layout-grid history package book-open ellipsis grip-vertical info circle-check circle-x loader-circle maximize-2
minimize-2 pin star key-round link plug bot scroll-text table code type send list-tree hard-drive server at-sign upload
minus circle ban lock lightbulb target flag timer gauge activity layers box columns-2 square-pen file search-check
git-compare git-commit-horizontal scale message-square messages-square paperclip compass bolt rocket
undo-2 bell bell-off corner-left-up chart-column coins file-search search-code square-dashed wand book-text clipboard-list list-plus panel-left-close panel-left-open file-pen chevrons-up chevrons-down chevrons-up-down dot triangle-alert folder-cog file-cog folder-input list circle-plus
circle-dashed menu square check-check crosshair scissors arrow-up-down arrow-up-right puzzle message-square-plus square-terminal circle-stop table-2 wrap-text folder-tree git-pull-request cloud-upload badge-check scan-search expand shrink panel-top columns-3 git-fork split file-clock file-user file-key file-pen-line locate-fixed scan-line mouse-pointer-2 pen eraser redo-2 pencil-line move chevron-left`
  .split(/\s+/).filter(Boolean);
const nodes = {}; const missing = [];
for (const name of WANT) {
  const f = join(SRC, name + ".mjs");
  if (!existsSync(f)) { missing.push(name); continue; }
  const src = readFileSync(f, "utf8");
  const m = src.match(/const __iconNode = (\[[\s\S]*?\]);\s*\n/);
  if (!m) { missing.push(name + "(parse)"); continue; }
  let arr; try { arr = new Function("return " + m[1])(); } catch (e) { missing.push(name + "(eval)"); continue; }
  const strip = (n) => Array.isArray(n[0]) ? n.map(strip) : [n[0], Object.fromEntries(Object.entries(n[1] || {}).filter(([k]) => k !== "key"))].concat(n.length > 2 ? [n[2].map(strip)] : []);
  nodes[name] = strip(arr);
}
const header = `/*
 * icons.js —— SVG 图标集（替换界面里的 emoji / Unicode 字符图标）
 * =====================================================================
 * 来源：Lucide v1.17.0（https://lucide.dev），ISC License，Copyright (c) Lucide Contributors。
 * 由脚本从 lucide-react 的图标数据抽取子集生成：每个图标是 [tag, attrs] 节点数组
 * （24 单位视框、stroke=currentColor），运行时挂成 <symbol> 雪碧图，用 <use> 引用。
 *
 *   Icons.mount(document)              注入雪碧图（幂等；app 启动时调一次）
 *   Icons.el("folder", 16, "cls")      返回 <svg> 元素
 *   Icons.svg("folder", 16, "cls")     返回 HTML 字符串（innerHTML 拼接时用）
 *   Icons.names()                      全部可用图标名
 * 浏览器挂全局 Icons；Node 下 module.exports（有单测）。
 */
`;
const body = `(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Icons = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const DATA = ${JSON.stringify(nodes)};

  function names() { return Object.keys(DATA); }
  function has(name) { return Object.prototype.hasOwnProperty.call(DATA, name); }

  function inner(name) {
    const walk = (list) => list.map(([tag, attrs, kids]) => {
      const a = Object.entries(attrs || {}).map(([k, v]) => " " + k + '="' + String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '"').join("");
      // SVG 里 <path> 不自闭合就会把后续兄弟节点吞成子节点：叶子节点必须写成 <tag ... />
      return kids && kids.length ? "<" + tag + a + ">" + walk(kids) + "</" + tag + ">" : "<" + tag + a + " />";
    }).join("");
    // Lucide 约定：填充none、描边currentColor、宽2、圆头圆角；闭合图形（circle/rect/ellipse）允许 fill。
    return walk(DATA[name] || []);
  }
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;"); }

  // 属性串：size 数字或带单位字符串；cls 附加类名（默认带 .ico）
  function svg(name, size, cls) {
    const sz = size == null ? "" : (typeof size === "number" ? ' width="' + size + '" height="' + size + '"' : ' width="' + esc(size) + '" height="' + esc(size) + '"');
    return '<svg class="ico ico-' + esc(name) + (cls ? " " + cls : "") + '"' + sz + ' aria-hidden="true" focusable="false"><use href="#i-' + esc(name) + '"></use></svg>';
  }
  function el(name, size, cls) {
    if (typeof document === "undefined") return null;
    const tpl = document.createElement("template");
    tpl.innerHTML = svg(name, size, cls);
    return tpl.content.firstChild;
  }
  let mounted = false;
  function mount(doc) {
    doc = doc || (typeof document !== "undefined" ? document : null);
    if (!doc || mounted && doc.getElementById("ico-sprite")) return;
    const NS = "http://www.w3.org/2000/svg";
    const host = doc.createElementNS(NS, "svg");
    host.id = "ico-sprite"; host.setAttribute("aria-hidden", "true");
    host.setAttribute("style", "position:absolute;width:0;height:0;overflow:hidden");
    for (const name of Object.keys(DATA)) {
      const sym = doc.createElementNS(NS, "symbol");
      sym.id = "i-" + name; sym.setAttribute("viewBox", "0 0 24 24");
      sym.setAttribute("fill", "none"); sym.setAttribute("stroke", "currentColor");
      sym.setAttribute("stroke-width", "1.75"); sym.setAttribute("stroke-linecap", "round"); sym.setAttribute("stroke-linejoin", "round");
      sym.innerHTML = inner(name);
      host.appendChild(sym);
    }
    (doc.body || doc.documentElement).appendChild(host);
    mounted = true;
  }
  return { DATA, names, has, svg, el, mount };
});
`;
writeFileSync(OUT, header + body);
console.log("icons:", Object.keys(nodes).length, "missing:", missing.join(" ") || "none", "bytes:", (header + body).length);
