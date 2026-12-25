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
  // smooth=true 时启用 60fps 自适应匀帧吐字：把上游 LLM 每 150~300ms 一次的块状突发
  // 拆成每帧（16ms）平滑出字，队列越长自动加速追赶，永不落后且绝不拆断代理对/中文。
  const smooth = Boolean(deps.smooth);
  const smoothDivisor = Number(deps.smoothDivisor) > 0 ? Number(deps.smoothDivisor) : 5;
  // 回答按 mid 分桶（同一时刻可能有多段回答在流），推理/说明走单桶。
  let answers = new Map();      // mid -> 待刷文本
  let thinking = "";            // 推理增量
  let scheduled = false;

  function ensureScheduled() {
    if (scheduled) return;
    scheduled = true;
    schedule(() => { scheduled = false; onFlush(); });
  }

  /** 追加一段增量。到达即攒，不立刻写 DOM；首次到达才排一帧。 */
  function push(kind, mid, text) {
    if (!text) return;
    if (kind === "answer") answers.set(mid, (answers.get(mid) || "") + text);
    else thinking += text;
    ensureScheduled();
  }

  /**
   * 取走本帧要渲染的内容。smooth=false 时一次性取空；smooth=true 时对 answer
   * 做自适应匀帧切片，剩余部分自动排到下一帧（60fps 丝滑出字）。
   * 空缓冲返回 null（调用方据此跳过 DOM 写入）。
   * @param {(mid: string, text: string) => void} [onAnswer] 逐段回调（按插入顺序）
   * @param {(text: string) => void} [onThinking]
   */
  function flush(onAnswer, onThinking) {
    const hasContent = answers.size > 0 || thinking !== "";
    if (!hasContent) return null;

    let emittedAnswers = [];
    const nextAnswers = new Map();
    for (const [mid, text] of answers.entries()) {
      if (!smooth) {
        emittedAnswers.push([mid, text]);
      } else {
        const chars = Array.from(text);
        const step = chars.length <= 2 ? chars.length : Math.max(2, Math.ceil(chars.length / smoothDivisor));
        const head = chars.slice(0, step).join("");
        const rest = chars.slice(step).join("");
        if (head) emittedAnswers.push([mid, head]);
        if (rest) nextAnswers.set(mid, rest);
      }
    }

    const emittedThinking = thinking;
    answers = nextAnswers;
    thinking = "";

    const snapshot = { answers: emittedAnswers, thinking: emittedThinking };
    if (onAnswer) for (const [mid, text] of emittedAnswers) onAnswer(mid, text);
    if (onThinking && emittedThinking) onThinking(emittedThinking);

    // 仍有剩余字符未吐完时，自动排下一帧继续 60fps 平滑释放
    if (answers.size > 0) ensureScheduled();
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
