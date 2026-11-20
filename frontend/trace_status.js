// ---------- 过程条状态文案：纯函数（计时 / 步数 / 防闪 / 定格）----------
// R2 第 3 批：从 app.js 的 traceTick 里抽出来。这段逻辑原本和 DOM 写在一起，
// 但它其实只做三件与 DOM 无关的事：
//
//   1. 算时长文案      —— 秒级一位小数、满了就换"分 秒"（fmtElapsed）
//   2. 选当前状态文案  —— 正在跑的工具 > 阶段文案；"✓ 完成"这类定格态要延续
//   3. 防闪            —— 刚渲染不满 2 秒的状态不被下一个取代（git 秒回命令下
//                         "深度思考→命令→深度思考"每秒切好几次，视觉就是闪烁）
//
// 之所以值得单独抽：第 3 条曾经是"摘要行闪"的根因（用户截图抓到过），而它只能
// 靠手点页面验证。抽成纯函数之后可以直接喂时间戳断言，边界（恰好 2000ms、
// 正在跑的工具要不要绕过防闪）都能钉死。

const TraceStatus = (() => {
  /** 防闪窗口：刚显示的状态至少停留这么久（ms）才允许被"非实时"状态取代。 */
  const MIN_STATE_MS = 2000;

  /** 时长文案：<60s 显示一位小数（<10s）或整数；>=60s 显示"N 分 M 秒"。 */
  function fmtElapsed(sec) {
    const n = Number(sec) || 0;
    return n < 60 ? `${n.toFixed(n < 10 ? 1 : 0)} 秒`
      : `${Math.floor(n / 60)} 分 ${Math.round(n % 60)} 秒`;
  }

  /**
   * 选当前应显示的状态文案（摘要行前缀）。
   *
   * - `current`：此刻正在执行的工具名。非空时**直接切换**，不吃防闪——
   *   "正在跑什么"必须实时可信；
   * - `phase`：阶段文案（深度思考中… / 正在整理验证结果…）；
   * - `last` / `lastAt`：上一次显示的文案与它的起始时刻（调用方的状态）；
   * - `now`：当前时刻（ms），由调用方传入，便于测试。
   *
   * 返回 `{ doing, last, lastAt }`：`doing` 是本次应显示的文案（可能为上一状态），
   * `last`/`lastAt` 是更新后的状态，调用方存回去即可（无变化时原样返回）。
   */
  function pickDoing({ current, phase, last, lastAt, now, minMs = MIN_STATE_MS }) {
    const candidate = current || phase;
    if (candidate && last && candidate !== last && !current &&
        now - lastAt < minMs) {
      // 防闪：上一状态（含"✓ 完成"定格）停留不满窗口 → 延续它
      return { doing: last, last, lastAt };
    }
    if (candidate !== last) return { doing: candidate, last: candidate, lastAt: now };
    return { doing: candidate, last, lastAt };
  }

  /** 摘要行整句：`{doing} · 已工作/已思考 {elapsed} · {steps} 步`。 */
  function summaryLine({ doing, elapsedSec, steps }) {
    const prefix = doing ? `${doing} · ` : "";
    const label = steps > 0 ? "已工作" : "已思考";
    return `${prefix}${label} ${fmtElapsed(elapsedSec)} · ${steps} 步`;
  }

  /** 回合计时起点（ms）：本地 qStart 优先，其次 tracker 记录的服务端起点。 */
  function startOf({ qStart, trackerStartedAt }) {
    return qStart || trackerStartedAt || 0;
  }

  return { MIN_STATE_MS, fmtElapsed, pickDoing, summaryLine, startOf };
})();

if (typeof module === "object" && module.exports) module.exports = { TraceStatus };
else if (typeof self !== "undefined") self.TraceStatus = TraceStatus;
