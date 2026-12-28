import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const mdCode = fs.readFileSync(new URL("./md.js", import.meta.url), "utf8");

function load(sandbox = {}) {
  const ctx = { window: {}, globalThis: {}, ...sandbox };
  vm.runInNewContext(mdCode, ctx);
  return ctx.globalThis.__mdImage.resolveMarkdownImageSrc;
}

test("resolveMarkdownImageSrc: 工作区相对路径改写成会话图片接口（带 token）", () => {
  const resolve = load({ currentSession: "sess1", authToken: "tok" });
  const url = resolve("shots/采集兜底策略-生产现状.png");
  assert.equal(
    url,
    "/api/sessions/sess1/workspace/image?path=" +
      encodeURIComponent("shots/采集兜底策略-生产现状.png") + "&token=tok");
  // ./ 前缀被剥掉
  assert.ok(resolve("./shots/a.png").includes(encodeURIComponent("shots/a.png")));
  assert.ok(!resolve("./shots/a.png").includes(encodeURIComponent("./shots/a.png")));
});

test("resolveMarkdownImageSrc: 已有 URL 与无会话上下文时原样保留", () => {
  const resolve = load({ currentSession: "sess1", authToken: "tok" });
  for (const src of [
    "https://example.com/a.png",
    "http://x/a.png",
    "data:image/png;base64,AAAA",
    "blob:http://x/abc",
    "//cdn.example.com/a.png",
    "/api/sessions/sess1/browser/shot?n=1",
    "#anchor",
    "",
  ]) {
    assert.equal(resolve(src), src, `不应改写：${src}`);
  }
  // 无会话（如独立渲染）时不改写
  const noSess = load({});
  assert.equal(noSess("shots/a.png"), "shots/a.png");
});

test("decorateMarkdown: 消毒之后对 img 做 src 改写（源码级约束）", () => {
  assert.ok(mdCode.indexOf('querySelectorAll("img")') > mdCode.indexOf("sanitizeMarkdownHtml(html)"));
  assert.match(mdCode, /resolveMarkdownImageSrc\(src\)/);
});
