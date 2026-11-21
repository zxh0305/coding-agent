// ---------- 输入框草稿：按会话归属 ----------
// R2 拆文件第 1 步：从 app.js 原样抽出（工具 frontend/view_sections.mjs 生成，
// inputEl / currentSession 改成注入）。输入框本身仍归 app.js 所有，模块只负责
// "把它的值按会话存/取"这一件事，以及随会话切换恢复对应草稿。
//
// 输入框与附件托盘都是全局唯一的 DOM/内存状态，切换会话时若不处理，A 会话打的字、
// 挂的图会原样留在框里、看起来像"被带到了 B 会话"（截图里的 image.png 就是这么来的）。
// 文本草稿按会话 id 存 localStorage；附件是内存对象（含 base64，动辄几 MB），
// 写 localStorage 会撑爆配额，所以按会话 id 存在内存表里，随会话切换存/取。
// 新任务用 __new__ 占位，语义与文本草稿一致。
// R2 拆文件第 1 步：从 app.js 原样搬出。输入框、附件草稿、两个标签页级 UI 都由装配根注入，
// 模块不直接读 window 上的其它全局。

function createDrafts(deps) {
  // 依赖全走注入：附件草稿（saveAttachDraft / restoreAttachDraft）与两个标签页级 UI
  // 也在 app.js 里，模块不反向引用它们——过去靠全局凑巧能跑，抽出来后由装配根显式给。
  const { inputEl, currentSession, saveAttachDraft, restoreAttachDraft } = deps;
  const DRAFT_NEW = "__new__";
  const draftKey = (sid) => `draft_${sid || DRAFT_NEW}`;

  function saveDraft(sid) {
    const text = inputEl.value;
    if (text) localStorage.setItem(draftKey(sid), text);
    else localStorage.removeItem(draftKey(sid));  // 空草稿不留残留，避免下次误恢复
    const ui = typeof window !== "undefined" ? window : {};
    if (ui.SkillUI) ui.SkillUI.saveDraft(sid);
    ui.ConversationInputsUI?.save(sid);
    saveAttachDraft(sid);                          // 附件与文本同一归属，一起存
  }

  function restoreDraft(sid) {
    inputEl.value = localStorage.getItem(draftKey(sid)) || "";
    const ui = typeof window !== "undefined" ? window : {};
    if (ui.SkillUI) ui.SkillUI.restoreDraft(sid);
    ui.ConversationInputsUI?.restore(sid);
    restoreAttachDraft(sid);                       // 并恢复该会话自己的附件托盘
  }

  // 边打字边存草稿：防抖 300ms，避免每个按键都写 localStorage。
  let draftTimer = null;
  inputEl.addEventListener("input", () => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => saveDraft(currentSession()), 300);
  });

  /** send() 前调用：取消待写的防抖存盘（已发出的消息不该再被旧草稿覆盖）。 */
  function cancelPendingSave() { clearTimeout(draftTimer); }

  return { DRAFT_NEW, draftKey, saveDraft, restoreDraft, cancelPendingSave };
}

if (typeof module === "object" && module.exports) module.exports = { createDrafts };
else if (typeof self !== "undefined") self.createDrafts = createDrafts;
