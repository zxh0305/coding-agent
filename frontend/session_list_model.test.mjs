/*
 * session_list_model.js 的单测：分组、组序、拖动落位换算。
 * 运行：node --test frontend/*.test.mjs
 *
 * 这些规则原先埋在 app.js 的 renderSessions / computeTaskOrder 里，只能靠手拖验证；
 * 而"拖动没反应 / 插到自己旁边"恰好是这块历史上最常见的 bug。搬出来之后把边界条件
 * 钉死：源在目标组内先摘再插、落点数据过期时放弃、跨组只算归属不算顺序。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { SessionListModel: M } = require("./session_list_model.js");

// ---------------- 分组 ----------------
test("groupSessions: 目录名作组键，空工作区进『其他』，组内保持入参顺序", () => {
  const list = [
    { id: "1", workspace: "/a/proj-b/" },
    { id: "2", workspace: null },
    { id: "3", workspace: "/a/proj-b" },
    { id: "4", workspace: "/" },
  ];
  const g = M.groupSessions(list);
  assert.deepEqual([...g.keys()], ["proj-b", "__other__", "项目"]);
  assert.deepEqual(g.get("proj-b").items.map((s) => s.id), ["1", "3"]);
  assert.equal(g.get("__other__").label, "其他");
  assert.equal(g.get("项目").label, "项目", "根目录 / 去掉尾斜杠后为空 → 回落『项目』");
});

test("orderedKeys: 项目组按保存顺序、新组排后面，『其他』恒垫底", () => {
  const groups = M.groupSessions([
    { id: "1", workspace: "/x/beta" },
    { id: "2", workspace: "/x/Alpha" },
    { id: "3", workspace: null },
  ]);
  const orderGroups = (labels, order) => {
    const rank = new Map(order.map((k, i) => [k, i]));
    const known = [...rank.keys()].filter((k) => labels.has(k));
    const unknown = [...labels.keys()].filter((k) => !rank.has(k)).sort();
    return [...known, ...unknown];
  };
  assert.deepEqual(M.orderedKeys(groups, orderGroups, ["beta"]), ["beta", "Alpha", "__other__"]);
  assert.deepEqual(M.orderedKeys(groups, orderGroups, []), ["Alpha", "beta", "__other__"]);
});

test("isFlat / tailGroupKey: 单组平铺；末尾落点避开已折叠的组", () => {
  assert.equal(M.isFlat(["__other__"]), true);
  assert.equal(M.isFlat(["a", "__other__"]), false);
  assert.equal(M.tailGroupKey(["a", "b", "__other__"], new Set(), false), "__other__");
  assert.equal(M.tailGroupKey(["a", "b", "__other__"], new Set(["__other__"]), false), "b");
  // 只有一个组时不按折叠计算（折叠对唯一组不生效）
  assert.equal(M.tailGroupKey(["__other__"], new Set(["__other__"]), true), "__other__");
});

// ---------------- 拖动落位 ----------------
const row = (sid, gkey) => ({ dataset: { sid, gkey } });

test("computeTaskOrder: 组内下移——先摘出源行，落点序号随之左移", () => {
  // [a b c]，把 a 拖到 c 之后
  const order = M.computeTaskOrder(["a", "b", "c"], true, "a", { pos: "after", li: row("c", "g") });
  assert.deepEqual(order, ["b", "c", "a"]);
});

test("computeTaskOrder: 组内上移", () => {
  const order = M.computeTaskOrder(["a", "b", "c"], true, "c", { pos: "before", li: row("a", "g") });
  assert.deepEqual(order, ["c", "a", "b"]);
});

test("computeTaskOrder: 跨组插入——源不在目标组时不摘除", () => {
  const order = M.computeTaskOrder(["x", "y"], false, "a", { pos: "before", li: row("y", "g2") });
  assert.deepEqual(order, ["x", "a", "y"]);
});

test("computeTaskOrder: 落到原处返回 null（不必重画）", () => {
  assert.equal(M.computeTaskOrder(["a", "b", "c"], true, "a", { pos: "before", li: row("b", "g") }), null);
  assert.equal(M.computeTaskOrder(["a", "b"], true, "b", { pos: "after", li: row("b", "g") }), null);
});

test("computeTaskOrder: 落点已不在当前组（数据过期）返回 null", () => {
  assert.equal(M.computeTaskOrder(["a", "b"], false, "z", { pos: "after", li: row("gone", "g") }), null);
});

test("computeTaskOrder: 目标是组头/末尾落点（into）时不重排", () => {
  assert.equal(M.computeTaskOrder(["a", "b"], false, "z", { pos: "into", li: row(undefined, "g") }), null);
});

test("dropTarget: 指针落在组头范围内 → 拖进该组末尾", () => {
  const t = M.dropTarget({
    rows: [{ sid: "a", gkey: "g1", top: 0, height: 40 }],
    heads: [{ gkey: "g2", top: 60, bottom: 80 }],
    tail: { gkey: "g1" },
    clientY: 70,
  });
  assert.equal(t.pos, "into");
  assert.equal(t.gkey, "g2");
});

test("dropTarget: 按行中线分前后，并钳到最后一行的下方", () => {
  const rows = [
    { sid: "a", gkey: "g", top: 0, height: 40 },
    { sid: "b", gkey: "g", top: 40, height: 40 },
  ];
  assert.equal(M.dropTarget({ rows, heads: [], tail: { gkey: "g" }, clientY: 10 }).pos, "before");
  assert.equal(M.dropTarget({ rows, heads: [], tail: { gkey: "g" }, clientY: 30 }).pos, "after");
  const far = M.dropTarget({ rows, heads: [], tail: { gkey: "g" }, clientY: 500 });
  assert.equal(far.pos, "after");
  assert.equal(far.row.sid, "b", "钳到最后一行而不是末尾落点");
});

test("dropTarget: 空列表退到末尾落点；没有落点返回 null", () => {
  assert.equal(M.dropTarget({ rows: [], heads: [], tail: { gkey: "x" }, clientY: 5 }).gkey, "x");
  assert.equal(M.dropTarget({ rows: [], heads: [], tail: null, clientY: 5 }), null);
});
