import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  createComposerDockStore,
  parseUnifiedDiffFiles,
} = require("./composer_dock.js");

const SAMPLE_DIFF = [
  "diff --git a/backend/a.py b/backend/a.py",
  "--- a/backend/a.py",
  "+++ b/backend/a.py",
  "@@ -1,2 +1,3 @@",
  " line1",
  "-old",
  "+new1",
  "+new2",
  "diff --git a/frontend/b.js b/frontend/b.js",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/frontend/b.js",
  "@@ -0,0 +1,2 @@",
  "+const x = 1;",
  "+export default x;",
].join("\n");

test("parseUnifiedDiffFiles: 正确解析多文件状态与增删行数", () => {
  const files = parseUnifiedDiffFiles(SAMPLE_DIFF);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, "backend/a.py");
  assert.equal(files[0].status, "M");
  assert.equal(files[0].added, 2);
  assert.equal(files[0].deleted, 1);
  assert.equal(files[1].path, "frontend/b.js");
  assert.equal(files[1].status, "A");
  assert.equal(files[1].added, 2);
  assert.equal(files[1].deleted, 0);
});

test("composer_dock: 仅显示当前会话轮次的修改，不同会话完全隔离", () => {
  const store = createComposerDockStore();
  store.setSession("s1");
  store.setTodos("s1", [
    { content: "步骤1", status: "done" },
    { content: "步骤2", status: "in_progress" },
  ]);
  store.setSessionChanges("s1", [{ diff: SAMPLE_DIFF }]);

  let st = store.getActive();
  assert.equal(st.doneCount, 1);
  assert.equal(st.totalCount, 2);
  assert.equal(st.files.length, 2);
  assert.equal(st.totalAdded, 4);
  assert.equal(st.totalDeleted, 1);

  // 切到只读会话 s2：无任何文件变更，绝不显示 s1 或全局工作区改动
  store.setSession("s2");
  store.setSessionChanges("s2", []);
  st = store.getActive();
  assert.equal(st.files.length, 0);
  assert.equal(st.totalAdded, 0);

  // 切回 s1：完整保留
  store.setSession("s1");
  assert.equal(store.getActive().files.length, 2);
});
