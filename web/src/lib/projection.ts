/**
 * 单一事件投影引擎（Event Log -> TurnRenderUnit[]）。
 *
 * 参照 ZCode V4 Chat Turn Render Units：
 * - 实时 SSE 与历史回放共用同一个纯函数 reducer；
 * - 按 (turnId, seq) 严格幂等去重，结构性消灭双过程卡、重复用户气泡与残留 spinner；
 * - 连续工具按 ZCode 口径聚合成单行胶囊（todo_write 独立归类为 plan，绝不误计入修改文件）；
 * - 并发子代理按 subIndex (1..N) 确定性排序，绝不出现 2->3->1 乱序或空白块。
 */

export type TurnState = "running" | "done" | "stopped" | "interrupted" | "error";

export interface TurnEvent {
  seq: number;
  turn_id: string;
  type: string;
  mid?: string;
  delta?: string;
  answer?: string;
  input?: string;
  user_mid?: string;
  round?: number;
  name?: string;
  call_id?: string;
  arguments?: string;
  result?: string;
  error?: string;
  elapsed_s?: number;
  stopped?: boolean;
  parent?: string;
  index?: number;
  task?: string;
  kind?: string;
  ts?: number;
}

export interface ToolItem {
  id: string;
  name: string;
  arguments: string;
  result: string | null;
  status: "running" | "ok" | "err";
}

export interface SubagentUnit {
  parent: string;
  index: number;
  task: string;
  tools: ToolItem[];
  rounds: number;
}

export interface WorkGroup {
  id: string;
  kind: "think" | "call";
  thinkText?: string;
  thinkRounds?: number;
  thinkStartedAt?: number;
  thinkEndedAt?: number;
  tools?: ToolItem[];
  subagents?: SubagentUnit[];
}

export interface TurnRenderUnit {
  turnId: string;
  userMid: string;
  userText: string;
  state: TurnState;
  startedAt: number;
  endedAt?: number;
  elapsedSec?: number;
  groups: WorkGroup[];
  answerMid?: string;
  answerText: string;
  errorText?: string;
  steps: number;
}

const PLAN_TOOLS = new Set(["todo_write", "todo_update"]);
const EXPLORE_TOOLS = new Set([
  "read_file", "grep", "glob", "list_dir", "search", "find", "find_files",
  "web_fetch", "web_search", "database_connections", "database_schema", "database_query",
  "read_memory", "list_memory", "list_attachments", "read_attachment",
]);
const CHANGE_TOOLS = new Set([
  "write_file", "edit_file", "apply_patch", "delete_file", "create_file",
  "write_memory", "save_doc", "create_doc",
]);
const RUN_TOOLS = new Set([
  "run_bash", "bash", "run_command", "shell", "terminal", "spawn_subagent",
]);

export function classifyTool(name: string): "explore" | "run" | "change" | "plan" | "other" {
  const n = (name || "").trim().toLowerCase();
  if (!n) return "other";
  if (PLAN_TOOLS.has(n)) return "plan";
  if (EXPLORE_TOOLS.has(n)) return "explore";
  if (CHANGE_TOOLS.has(n)) return "change";
  if (RUN_TOOLS.has(n) || n.startsWith("browser_")) return "run";
  return "other";
}

export function summarizeTools(names: string[], closed: boolean): string {
  if (!names.length) return "工具调用";
  const c = { explore: 0, run: 0, change: 0, plan: 0, other: 0 };
  for (const n of names) c[classifyTool(n)] += 1;
  const pre = closed ? "已" : "";
  const parts: string[] = [];
  if (c.explore) parts.push(`${pre}查阅 ${c.explore} 项`);
  if (c.run) parts.push(`${pre}执行 ${c.run} 命令`);
  if (c.change) parts.push(`${pre}修改 ${c.change} 文件`);
  if (c.plan) parts.push(`${pre}更新清单 ${c.plan} 次`);
  if (c.other) parts.push(`${pre}调用 ${c.other} 工具`);
  return parts.join("，") || "工具调用";
}

export function latestThoughtLine(text: string, maxChars = 88): string {
  const lines = (text || "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i].replace(/\s+/g, " ").trim();
    if (cleaned) return cleaned.length > maxChars ? cleaned.slice(0, maxChars - 1) + "…" : cleaned;
  }
  return "";
}

export function projectTurns(events: TurnEvent[]): TurnRenderUnit[] {
  // 按 seq 排序并去重：保证重放与实时增量绝对幂等
  const seen = new Set<number>();
  const ordered = [...events]
    .filter((e) => {
      if (seen.has(e.seq)) return false;
      seen.add(e.seq);
      return true;
    })
    .sort((a, b) => a.seq - b.seq);

  const byTurn = new Map<string, TurnRenderUnit>();
  const list: TurnRenderUnit[] = [];

  const ensureTurn = (ev: TurnEvent): TurnRenderUnit => {
    let t = byTurn.get(ev.turn_id);
    if (!t) {
      t = {
        turnId: ev.turn_id,
        userMid: ev.user_mid || ev.turn_id,
        userText: ev.input || "",
        state: "running",
        startedAt: ev.ts || Date.now() / 1000,
        groups: [],
        answerText: "",
        steps: 0,
      };
      byTurn.set(ev.turn_id, t);
      list.push(t);
    }
    return t;
  };

  const ensureGroup = (t: TurnRenderUnit, kind: "think" | "call"): WorkGroup => {
    const last = t.groups[t.groups.length - 1];
    if (last && last.kind === kind) return last;
    const g: WorkGroup = {
      id: `${t.turnId}-g${t.groups.length}`,
      kind,
      ...(kind === "think" ? { thinkText: "", thinkRounds: 0 } : { tools: [], subagents: [] }),
    };
    t.groups.push(g);
    return g;
  };

  for (const ev of ordered) {
    const t = ensureTurn(ev);
    if (ev.type === "turn_start") {
      if (ev.input) t.userText = ev.input;
      if (ev.user_mid) t.userMid = ev.user_mid;
    } else if (ev.type === "reasoning_delta") {
      const g = ensureGroup(t, "think");
      if (!g.thinkStartedAt) g.thinkStartedAt = ev.ts || Date.now() / 1000;
      g.thinkText = (g.thinkText || "") + (ev.delta || "");
    } else if (ev.type === "tool_call") {
      const prev = t.groups[t.groups.length - 1];
      if (prev?.kind === "think" && !prev.thinkEndedAt) prev.thinkEndedAt = ev.ts || Date.now() / 1000;
      const g = ensureGroup(t, "call");
      g.tools!.push({
        id: ev.call_id || `seq-${ev.seq}`,
        name: ev.name || "tool",
        arguments: ev.arguments || "{}",
        result: null,
        status: "running",
      });
      t.steps += 1;
    } else if (ev.type === "tool_result") {
      const g = [...t.groups].reverse().find((x) => x.kind === "call");
      const target = g?.tools?.find((x) => (ev.call_id && x.id === ev.call_id) || (x.name === ev.name && x.status === "running"));
      if (target) {
        target.result = ev.result ?? "";
        target.status = ev.error ? "err" : "ok";
      }
    } else if (ev.type === "subagent" && ev.parent) {
      const g = ensureGroup(t, "call");
      const subs = g.subagents!;
      let sub = subs.find((s) => s.parent === ev.parent);
      if (!sub) {
        sub = { parent: ev.parent, index: typeof ev.index === "number" ? ev.index : subs.length, task: ev.task || "子任务", tools: [], rounds: 0 };
        subs.push(sub);
        // 严格按 index (0..N-1) 排序，杜绝 2 -> 3 -> 1 乱序
        subs.sort((a, b) => a.index - b.index);
      }
      if (ev.kind === "round") sub.rounds = ev.round || sub.rounds + 1;
      else if (ev.kind === "tool_call") {
        sub.tools.push({ id: ev.call_id || `sub-${ev.seq}`, name: ev.name || "tool", arguments: ev.arguments || "{}", result: null, status: "running" });
      } else if (ev.kind === "tool_result") {
        const st = sub.tools.find((x) => x.name === ev.name && x.status === "running");
        if (st) { st.result = ev.result ?? ""; st.status = ev.error ? "err" : "ok"; }
      }
    } else if (ev.type === "answer_delta") {
      const prev = t.groups[t.groups.length - 1];
      if (prev?.kind === "think" && !prev.thinkEndedAt) prev.thinkEndedAt = ev.ts || Date.now() / 1000;
      t.answerMid = ev.mid || t.answerMid;
      t.answerText += ev.delta || "";
    } else if (ev.type === "done") {
      t.state = ev.stopped ? "stopped" : "done";
      t.endedAt = ev.ts || Date.now() / 1000;
      t.elapsedSec = ev.elapsed_s;
      if (typeof ev.answer === "string" && ev.answer) t.answerText = ev.answer;
      // 回合结束自动收敛所有未闭合工具状态，绝不残留旋转 spinner
      for (const g of t.groups) {
        for (const item of g.tools || []) if (item.status === "running") item.status = "ok";
      }
    } else if (ev.type === "error") {
      t.state = "error";
      t.endedAt = ev.ts || Date.now() / 1000;
      t.errorText = ev.error || "执行失败";
    }
  }

  return list;
}
