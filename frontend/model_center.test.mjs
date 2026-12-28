import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { calcCacheStats, formatCompactTokens } = require("./model_center.js");

test("model_center: calcCacheStats 兼容两种厂商口径，缓存命中率严格在 0~100%", () => {
  // 口径 A：prompt_tokens 仅含未缓存输入（旧 UI 曾算出 1090% 的真实场景）
  const s1 = calcCacheStats(2_736_000, 29_817_000);
  assert.equal(s1.uncached, 2_736_000);
  assert.equal(s1.totalInput, 32_553_000);
  assert.ok(s1.rate > 91 && s1.rate < 92);

  // 口径 B：prompt_tokens 已包含 cached_tokens
  const s2 = calcCacheStats(100_000, 75_000);
  assert.equal(s2.uncached, 25_000);
  assert.equal(s2.totalInput, 100_000);
  assert.equal(s2.rate, 75);

  // 空值边界
  const s3 = calcCacheStats(0, 0);
  assert.equal(s3.rate, 0);
  assert.equal(s3.totalInput, 0);
});

test("model_center: formatCompactTokens 正确格式化万/亿/k", () => {
  assert.equal(formatCompactTokens(850), "850");
  assert.equal(formatCompactTokens(4200), "4.2k");
  assert.equal(formatCompactTokens(3606000), "360.6 万");
  assert.equal(formatCompactTokens(125000000), "1.25 亿");
});
