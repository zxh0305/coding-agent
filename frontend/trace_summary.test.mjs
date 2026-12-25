/*
 * trace_summary.js 单测：ZCode 式工具分类聚合 + 单行思考摘要。
 * 运行：node --test frontend/*.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { TraceSummary } = require("./trace_summary.js");

test("classifyTool: 准确归入 explore / run / change / other", () => {
  assert.equal(TraceSummary.classifyTool("read_file"), "explore");
  assert.equal(TraceSummary.classifyTool("grep"), "explore");
  assert.equal(TraceSummary.classifyTool("run_bash"), "run");
  assert.equal(TraceSummary.classifyTool("browser_open"), "run");
  assert.equal(TraceSummary.classifyTool("edit_file"), "change");
  assert.equal(TraceSummary.classifyTool("apply_patch"), "change");
  assert.equal(TraceSummary.classifyTool("todo_write"), "plan");
  assert.equal(TraceSummary.classifyTool("custom_tool"), "other");
});

test("summarizeToolGroup: todo_write 不误算为修改文件", () => {
  assert.equal(
    TraceSummary.summarizeToolGroup(["todo_write", "read_file", "run_bash"], true),
    "已查阅 1 项，已执行 1 命令，已更新清单 1 次"
  );
});

test("summarizeToolGroup: 闭合态与运行态文案与顺序正确", () => {
  assert.equal(
    TraceSummary.summarizeToolGroup(["read_file", "grep", "list_dir", "read_file", "glob", "run_bash", "run_bash", "run_bash"], true),
    "已查阅 5 项，已执行 3 命令"
  );
  assert.equal(
    TraceSummary.summarizeToolGroup(["read_file", "run_bash", "edit_file"], false),
    "查阅 1 项，执行 1 命令，修改 1 文件"
  );
  assert.equal(TraceSummary.summarizeToolGroup([], true), "工具调用");
});

test("latestThoughtLine: 取最后一条非空行并规整空白", () => {
  assert.equal(TraceSummary.latestThoughtLine("第一行\n\n  第二行   多空格 \n  \n"), "第二行 多空格");
  assert.equal(TraceSummary.latestThoughtLine("   \n\n"), "");
});

test("thoughtHeader: 流式态与完成态文案对齐 ZCode", () => {
  assert.deepEqual(
    TraceSummary.thoughtHeader({ streaming: true, text: "先看结构\n接下来检查 stream_buffer.js" }),
    { label: "正在思考", preview: "接下来检查 stream_buffer.js" }
  );
  assert.deepEqual(
    TraceSummary.thoughtHeader({ streaming: false, durationSec: 29 }),
    { label: "思考", preview: "持续了 29 秒" }
  );
  assert.deepEqual(
    TraceSummary.thoughtHeader({ streaming: false, rounds: 2 }),
    { label: "思考", preview: "2 轮" }
  );
});
