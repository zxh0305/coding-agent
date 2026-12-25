import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createComposerDockStore } = require("./composer_dock.js");

test("composer_dock: 按会话严格隔离任务清单与文件变更统计", () => {
  const store = createComposerDockStore();
  store.setSession("s1");
  store.setTodos("s1", [
    { content: "步骤1", status: "done" },
    { content: "步骤2", status: "in_progress" },
    { content: "步骤3", status: "pending" },
  ]);
  store.setFiles("s1", [
    { path: "a.py", status: "M", added: 12, deleted: 3 },
    { path: "b.js", status: "A", added: 40, deleted: 0 },
  ]);

  let st = store.getActive();
  assert.equal(st.doneCount, 1);
  assert.equal(st.totalCount, 3);
  assert.equal(st.totalAdded, 52);
  assert.equal(st.totalDeleted, 3);

  // 切到会话 s2：完全隔离
  store.setSession("s2");
  st = store.getActive();
  assert.equal(st.totalCount, 0);
  assert.equal(st.files.length, 0);

  // 切回 s1：完整保留
  store.setSession("s1");
  st = store.getActive();
  assert.equal(st.doneCount, 1);
  assert.equal(st.files.length, 2);
});
