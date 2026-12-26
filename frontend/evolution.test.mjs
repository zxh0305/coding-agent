import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { formatTokens, formatLatency, filterStudioItems } = require("./evolution.js");

test("evolution: formatTokens & formatLatency 格式化正确", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(850), "850");
  assert.equal(formatTokens(1460), "1.5k");
  assert.equal(formatTokens(76000), "76k");
  assert.equal(formatLatency(0), "0s");
  assert.equal(formatLatency(1.05), "1.05s");
  assert.equal(formatLatency(14.24), "14.2s");
});

test("evolution: filterStudioItems 正确按队列与维度过滤", () => {
  const sample = [
    { id: "1", category: "bug", status: "ready" },
    { id: "2", category: "friction", status: "hot_ready" },
    { id: "3", category: "latency", status: "failed" },
    { id: "4", category: "token", status: "ignored" },
    { id: "5", category: "bug", status: "merged" },
  ];
  assert.deepEqual(filterStudioItems(sample, "ready").map((x) => x.id), ["1"]);
  assert.deepEqual(filterStudioItems(sample, "hot").map((x) => x.id), ["2"]);
  assert.deepEqual(filterStudioItems(sample, "pending").map((x) => x.id), ["3"]);
  assert.deepEqual(filterStudioItems(sample, "ignored").map((x) => x.id), ["4"]);
  assert.deepEqual(filterStudioItems(sample, "cat:bug").map((x) => x.id), ["1"]);
});
