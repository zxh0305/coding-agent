// ---------- 流式增量合帧：把高频 delta 收成"每帧一次" ----------
// R2 第 3 批：从 app.js 抽出来。delta 的到达频率远高于屏幕刷新率，逐条写
// textContent 并贴底会各自强制一次重排，把主线程切碎——生成期间整个页面的
// 点击都会因此变迟钝。原实现用三个模块级变量 + 一个 rAF 完成合并，问题有三：
//
//   1. **丢弃语义散落各处**：有四处会 `pendingDeltas = new Map(); pendingThink = ""`
//      （turn_start / round / done / resetStreamState），每一处都得记得清；
//   2. **rAF 晚到会追加旧文本**：done 事件带着完整回答覆盖 DOM 之后，若合帧回调
//      还在队列里，就会把旧增量追加到新内容后面（"回答和流式内容不一致"）；
//   3. 只能靠手点页面验证。
//
// 抽成控制器后，"合并 / 取出 / 丢弃 / 订阅"四种语义都能单测。rAF 由调用方注入
// （浏览器传 requestAnimationFrame，测试传手动触发器），控制器本身不碰全局。

function createStreamBuffer(deps = {}) {
  const schedule = deps.schedule || ((fn) => requestAnimationFrame(fn));
  const onFlush = deps.onFlush || (() => flush());
  // 回答按 mid 分桶（同一时刻可能有多段回答在流），推理/说明走单桶。
  let answers = new Map();      // mid -> 待刷文本
  let thinking = "";            // 推理增量
  let scheduled = false;

  /** 追加一段增量。到达即攒，不立刻写 DOM；首次到达才排一帧。 */
  function push(kind, mid, text) {
    if (!text) return;
    if (kind === "answer") answers.set(mid, (answers.get(mid) || "") + text);
    else thinking += text;
    if (scheduled) return;
    scheduled = true;
    schedule(() => { scheduled = false; onFlush(); });
  }

  /**
   * 取走当前攒下的内容并清空。返回 `{ answers: [[mid, text], ...], thinking }`。
   * 空缓冲返回 null（调用方据此跳过 DOM 写入）。
   * @param {(mid: string, text: string) => void} [onAnswer] 逐段回调（按插入顺序）
   * @param {(text: string) => void} [onThinking]
   */
  function flush(onAnswer, onThinking) {
    const hasContent = answers.size > 0 || thinking !== "";
    if (!hasContent) return null;
    const snapshot = { answers: [...answers.entries()], thinking };
    if (onAnswer) for (const [mid, text] of snapshot.answers) onAnswer(mid, text);
    if (onThinking && thinking) onThinking(thinking);
    answers = new Map();
    thinking = "";
    return snapshot;
  }

  /**
   * 丢弃全部未刷增量。用于"权威内容已到"或"视图切换"：
   * 已排的帧回调仍会执行，但此时缓冲为空、什么都不会写——这正是要防的
   * "rAF 晚到追加旧文本"。
   */
  function discard() {
    answers = new Map();
    thinking = "";
  }

  /** 只看不取（调试/测试）。 */
  const peek = () => ({ answers: [...answers.entries()], thinking });

  return { push, flush, discard, peek, get pending() { return answers.size > 0 || thinking !== ""; } };
}

if (typeof module === "object" && module.exports) module.exports = { createStreamBuffer };
else if (typeof self !== "undefined") self.createStreamBuffer = createStreamBuffer;
