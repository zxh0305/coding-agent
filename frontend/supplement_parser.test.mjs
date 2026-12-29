import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parseSupplementContent } = require("./supplement_parser.js");

test("plain text supplement (content: null)", () => {
  const res = parseSupplementContent({ text: "把生产库也查一下", content: null });
  assert.equal(res.text, "把生产库也查一下");
  assert.deepEqual(res.atts, []);
});

test("image-only supplement strips [附件] image.png placeholder", () => {
  const res = parseSupplementContent({
    text: "[附件] image.png",
    content: [{ type: "image_url", image_url: { url: "data:image/png;base64,abc" } }],
  });
  assert.equal(res.text, "");
  assert.deepEqual(res.atts, [{ kind: "image", name: "", preview: "data:image/png;base64,abc" }]);
});

test("folder-only supplement with string content extracts folder chip cleanly", () => {
  const res = parseSupplementContent({
    text: "[附件] skills",
    content: "用户附带了以下文件：\n\n### 附件文件夹：/Users/meta/Desktop/skills\n这是用户本机的一个文件夹（路径引用，内容未上传）。",
  });
  assert.equal(res.text, "");
  assert.deepEqual(res.atts, [{ kind: "folder", name: "skills", path: "/Users/meta/Desktop/skills" }]);
});

test("multi-file string content preserves filenames with Chinese parentheses", () => {
  const res = parseSupplementContent({
    text: "[附件] 测试（1）.md、notes.md",
    content:
      "用户附带了以下文件：\n\n"
      + "### 附件文件：测试（1）.md（已存入附件区，共 100 字节）\n请用 read_attachment 工具读取内容。\n\n"
      + "### 附件文件：notes.md（已存入附件区，共 20 字节）\n请用 read_attachment 工具读取内容。",
  });
  assert.equal(res.text, "");
  assert.deepEqual(res.atts, [
    { kind: "file", name: "测试（1）.md" },
    { kind: "file", name: "notes.md" },
  ]);
});

test("multimodal array content combines text, image, file, and folder in order", () => {
  const res = parseSupplementContent({
    text: "帮我对比这三项",
    content: [
      { type: "text", text: "帮我对比这三项" },
      { type: "image_url", image_url: { url: "data:image/png;base64,xyz" } },
      {
        type: "text",
        text:
          "用户附带了以下文件：\n\n"
          + "### 附件文件：spec.md（已存入附件区，共 512 字节）\n\n"
          + "### 附件文件夹：/tmp/demo_dir\n",
      },
    ],
  });
  assert.equal(res.text, "帮我对比这三项");
  assert.deepEqual(res.atts, [
    { kind: "image", name: "", preview: "data:image/png;base64,xyz" },
    { kind: "file", name: "spec.md" },
    { kind: "folder", name: "demo_dir", path: "/tmp/demo_dir" },
  ]);
});

test("legacy fallback splits [附件] list with ideographic comma", () => {
  const res = parseSupplementContent({ text: "[附件] a.txt、b.txt", content: null });
  assert.equal(res.text, "");
  assert.deepEqual(res.atts, [
    { kind: "file", name: "a.txt" },
    { kind: "file", name: "b.txt" },
  ]);
});

test("legacy fallback strips trailing [附件: ...] suffix", () => {
  const res = parseSupplementContent({ text: "看下这个 [附件: a.txt, b.txt]", content: null });
  assert.equal(res.text, "看下这个");
  assert.deepEqual(res.atts, [
    { kind: "file", name: "a.txt" },
    { kind: "file", name: "b.txt" },
  ]);
});
