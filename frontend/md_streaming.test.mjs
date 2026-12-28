import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const mdCode = fs.readFileSync(new URL("./md.js", import.meta.url), "utf8");
const sandbox = { window: {}, globalThis: {} };
vm.runInNewContext(mdCode, sandbox);
const { splitStreamingBlocks, closeIncompleteMarkdown } = sandbox.globalThis.__mdStreaming;

test("splitStreamingBlocks: 按顶层空行分块且不在围栏代码块内部误切", () => {
  const src = [
    "第一段中文说明。",
    "",
    "```python",
    "def foo():",
    "",
    "    return 42",
    "```",
    "",
    "正在流式输出的最后一段",
  ].join("\n");
  const { committed, tail } = splitStreamingBlocks(src);
  assert.equal(committed.length, 2);
  assert.equal(committed[0], "第一段中文说明。");
  assert.match(committed[1], /def foo\(\):\n\n    return 42/);
  assert.equal(tail, "正在流式输出的最后一段");
});

test("decorateMarkdown: 代码块注入一键复制按钮（复制内容不含角标/按钮文本，且有剪贴板兜底）", () => {
  // decorateMarkdown 依赖 DOM，这里做源码级约束：按钮注入、纯代码文本取样、execCommand 兜底都在
  assert.match(mdCode, /className = "md-copy-btn"/);
  assert.match(mdCode, /const codeText = code \? code\.textContent : pre\.textContent;/);
  assert.match(mdCode, /navigator\.clipboard\.writeText\(text\)/);
  assert.match(mdCode, /document\.execCommand\("copy"\)/);
  // 按钮必须在消毒之后由 DOM API 创建，不能被塞回 innerHTML
  assert.ok(mdCode.indexOf('className = "md-copy-btn"') > mdCode.indexOf("sanitizeMarkdownHtml(html)"));
});

test("closeIncompleteMarkdown: 自动闭合未结束的围栏代码块、行内代码与加粗，且绝不截断中文", () => {
  const sample = "你大概是问「还差什么」。按方案对照，剩余事项如下：\n\n**代码层面还没做的";
  const closed = closeIncompleteMarkdown(sample);
  assert.equal(closed, sample + "**");
  assert.ok(closed.includes("你大概是问「还差什么」"));

  const codeTail = "```bash\ncd backend && python3 -m unittest";
  assert.equal(closeIncompleteMarkdown(codeTail), codeTail + "\n```");

  const inlineCode = "请检查 `frontend/md.js";
  assert.equal(closeIncompleteMarkdown(inlineCode), inlineCode + "`");
});
