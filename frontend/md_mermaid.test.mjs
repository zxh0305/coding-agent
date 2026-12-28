import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const mdCode = fs.readFileSync(new URL("./md.js", import.meta.url), "utf8");
const sandbox = { window: {}, globalThis: {} };
vm.runInNewContext(mdCode, sandbox);

test("mermaid: ```mermaid 围栏走图渲染分支，而非普通代码块", () => {
  // decorateMarkdown 里按 language-mermaid 分流到 mountMermaidBlock
  assert.match(mdCode, /if \(lang && \/\^mermaid\$\/i\.test\(lang\) && !skipMermaid\) \{/);
  assert.match(mdCode, /mountMermaidBlock\(pre, codeText \|\| ""\);/);
  // 流式尾块（skipHighlight）不渲染 mermaid，避免每帧重排；定稿全量渲染才出图
  assert.match(mdCode, /decorateMarkdown\(tpl\.content, \{ skipMermaid: skipHighlight \}\);/);
});

test("mermaid: 库从 vendor 懒加载，且不阻塞首屏/不破坏消毒闸", () => {
  assert.match(mdCode, /script\.src = "vendor\/mermaid\.min\.js";/);
  assert.match(mdCode, /securityLevel: "strict"/);
  assert.ok(fs.existsSync(new URL("./vendor/mermaid.min.js", import.meta.url)),
    "vendor/mermaid.min.js 必须随仓库分发（离线可用）");
  // 图容器在消毒（DOMPurify）之后才挂载，不能绕过 sanitizeMarkdownHtml
  assert.ok(mdCode.indexOf("mountMermaidBlock(pre, codeText") > mdCode.indexOf("sanitizeMarkdownHtml(html)"));
});

test("mermaid: 渲染失败原样退回代码块并提示，不吞原文", () => {
  assert.match(mdCode, /mermaidFallback\(container, src,/);
  assert.match(mdCode, /code\.className = "language-mermaid";/);
  assert.match(mdCode, /code\.textContent = src;/);
  // 失败时清理 mermaid 注入到 body 的残留错误节点
  assert.match(mdCode, /for \(const strayId of \[id, "d" \+ id\]\)/);
});

test("mermaid: 渲染成功才写入 SVG，并支持 bindFunctions", () => {
  assert.match(mdCode, /const out = await mermaid\.render\(id, src\);/);
  assert.match(mdCode, /if \(out && typeof out\.bindFunctions === "function"\) out\.bindFunctions\(body\);/);
  // 语法错误先由 parse 拦下（suppressErrors 时不抛错、返回 false）
  assert.match(mdCode, /await mermaid\.parse\(src, \{ suppressErrors: true \}\)/);
  assert.ok(sandbox.globalThis.__mdMermaid, "应导出 __mdMermaid 便于调试/测试");
});
