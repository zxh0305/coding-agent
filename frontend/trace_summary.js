// ---------- ZCode 式过程摘要：工具分类聚合 + 单行思考摘要（纯函数，可单测） ----------
// 参照 ZCode 的 tool-display-rendering.md 与 reasoning-streaming-auto-collapse.md：
//   1. 连续工具按「查阅 / 执行 / 修改」三类统计成单行胶囊：
//        运行中：查阅 2 项，执行 1 命令
//        已闭合：已查阅 5 项，已执行 3 命令，已修改 2 文件
//   2. 思考块收起态单行实时展示最新一行：
//        运行中：正在思考 · <最新一行>
//        完成后：思考 · 持续了 N 秒（或 思考 · N 轮）

const TraceSummary = (() => {
  const EXPLORE_TOOLS = new Set([
    "read_file", "grep", "glob", "list_dir", "search", "find", "find_files",
    "web_fetch", "web_search", "fetch_url", "database_connections",
    "database_schema", "database_query", "project_context",
    "read_memory", "list_memory", "search_memory", "list_docs", "read_doc",
  ]);
  const PLAN_TOOLS = new Set([
    "todo_write", "todo_update",
  ]);
  const CHANGE_TOOLS = new Set([
    "write_file", "edit_file", "apply_patch", "delete_file", "create_file",
    "replace_file_content", "multi_replace_file_content",
    "write_memory", "delete_memory", "save_doc", "write_doc",
  ]);
  const RUN_TOOLS = new Set([
    "run_bash", "bash", "run_command", "shell", "terminal",
    "spawn_subagent", "browser_open", "browser_click", "browser_type",
    "browser_screenshot", "browser_eval", "browser_navigate", "browser_act",
  ]);

  /** 将工具名归入 ZCode 的主桶（explore / run / change / plan）或 other。 */
  function classifyTool(name) {
    const n = String(name || "").trim().toLowerCase();
    if (!n) return "other";
    if (PLAN_TOOLS.has(n)) return "plan";
    if (EXPLORE_TOOLS.has(n)) return "explore";
    if (CHANGE_TOOLS.has(n)) return "change";
    if (RUN_TOOLS.has(n) || n.startsWith("browser_")) return "run";
    if (n.includes("read") || n.includes("list") || n.includes("search") || n.includes("grep") || n.includes("find")) return "explore";
    if (n.includes("write") || n.includes("edit") || n.includes("patch") || n.includes("delete")) return "change";
    if (n.includes("bash") || n.includes("cmd") || n.includes("exec") || n.includes("run") || n.includes("shell")) return "run";
    return "other";
  }

  /**
   * 聚合连续工具名列表为 ZCode 风格的单行统计文案。
   * 零计数不显示；顺序固定为 查阅 → 执行 → 修改 → 其他调用。
   */
  function summarizeToolGroup(toolNames, closed = true) {
    const names = Array.isArray(toolNames) ? toolNames.filter(Boolean) : [];
    if (!names.length) return "工具调用";
    const counts = { explore: 0, run: 0, change: 0, plan: 0, other: 0 };
    for (const n of names) counts[classifyTool(n)] += 1;
    const pre = closed ? "已" : "";
    const parts = [];
    if (counts.explore) parts.push(`${pre}查阅 ${counts.explore} 项`);
    if (counts.run) parts.push(`${pre}执行 ${counts.run} 命令`);
    if (counts.change) parts.push(`${pre}修改 ${counts.change} 文件`);
    if (counts.plan) parts.push(`${pre}更新清单 ${counts.plan} 次`);
    if (counts.other) parts.push(`${pre}调用 ${counts.other} 工具`);
    return parts.join("，") || "工具调用";
  }

  /** 提取思考文本的最后一条非空行，规整空白并截断到单行可读长度。 */
  function latestThoughtLine(text, maxChars = 88) {
    const raw = String(text || "");
    if (!raw.trim()) return "";
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const cleaned = lines[i].replace(/\s+/g, " ").trim();
      if (cleaned) {
        return cleaned.length > maxChars ? cleaned.slice(0, maxChars - 1) + "…" : cleaned;
      }
    }
    return "";
  }

  /** 格式化思考持续秒数（与 TraceStatus.fmtElapsed 同口径）。 */
  function fmtThoughtDuration(sec) {
    const n = Math.max(1, Math.round(Number(sec) || 0));
    return n < 60 ? `${n} 秒` : `${Math.floor(n / 60)} 分 ${n % 60} 秒`;
  }

  /**
   * 构造单行思考分组头：{ label, preview }。
   * - streaming=true  → label="正在思考", preview=最新一行（空则 ""）
   * - streaming=false → label="思考", preview="持续了 N 秒" 或 "N 轮"
   */
  function thoughtHeader({ streaming = false, text = "", durationSec = null, rounds = 0 } = {}) {
    if (streaming) {
      return { label: "正在思考", preview: latestThoughtLine(text) };
    }
    if (typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0) {
      return { label: "思考", preview: `持续了 ${fmtThoughtDuration(durationSec)}` };
    }
    if (rounds > 0) {
      return { label: "思考", preview: `${rounds} 轮` };
    }
    return { label: "思考", preview: "" };
  }

  return { classifyTool, summarizeToolGroup, latestThoughtLine, fmtThoughtDuration, thoughtHeader };
})();

if (typeof module === "object" && module.exports) module.exports = { TraceSummary };
else if (typeof self !== "undefined") self.TraceSummary = TraceSummary;
