import React, { useState } from "react";
import * as Collapsible from "@radix-ui/react-collapsible";
import {
  Brain,
  ChevronRight,
  ChevronDown,
  FileText,
  Terminal,
  Edit3,
  ListTodo,
  Wrench,
  CheckCircle2,
  XCircle,
  Loader2,
  GitBranch,
} from "lucide-react";
import {
  classifyTool,
  latestThoughtLine,
  summarizeTools,
  type ToolItem,
  type TurnRenderUnit,
} from "../../lib/projection";

interface TurnTimelineProps {
  turn: TurnRenderUnit;
}

function ToolIcon({ name }: { name: string }) {
  const cls = "w-3.5 h-3.5 shrink-0 text-[var(--fg-muted)]";
  switch (classifyTool(name)) {
    case "explore":
      return <FileText className={cls} />;
    case "run":
      return <Terminal className={cls} />;
    case "change":
      return <Edit3 className={cls} />;
    case "plan":
      return <ListTodo className={cls} />;
    default:
      return <Wrench className={cls} />;
  }
}

function formatToolSummary(item: ToolItem): string {
  try {
    const parsed = JSON.parse(item.arguments || "{}");
    const detail = parsed.command || parsed.path || parsed.file_path || parsed.pattern || parsed.query;
    if (detail) return `${item.name} · ${String(detail).slice(0, 72)}`;
  } catch {
    // ignore
  }
  return item.name;
}

/**
 * ZCode V4 风格回合过程时间线：
 * - 支持交错的 think / call WorkGroup；
 * - 思考块默认单行：`正在思考 · <最新一行>`（流光文字）/ `思考 · 持续了 N 秒`；
 * - 连续工具调用自动聚合为单行胶囊：`已查阅 5 项，已执行 3 命令`；
 * - 并行子任务严格按 index 排序，点击任意节点平滑展开详情。
 */
export const TurnTimeline: React.FC<TurnTimelineProps> = React.memo(({ turn }) => {
  const [open, setOpen] = useState(false);
  const [openThinkIds, setOpenThinkIds] = useState<Record<string, boolean>>({});

  if (!turn.groups.length) return null;

  const isRunning = turn.state === "running";
  const allTools = turn.groups.flatMap((g) => g.tools || []);
  const allSubs = turn.groups.flatMap((g) => g.subagents || []);
  const lastThink = [...turn.groups].reverse().find((g) => g.kind === "think" && g.thinkText);
  const runningTool = allTools.find((t) => t.status === "running");

  const headerLabel = (() => {
    if (isRunning) {
      if (runningTool) return formatToolSummary(runningTool);
      if (lastThink?.thinkText) {
        const line = latestThoughtLine(lastThink.thinkText);
        if (line) return `正在思考 · ${line}`;
      }
      return "正在处理任务…";
    }
    const parts: string[] = [];
    if (allTools.length > 0) parts.push(summarizeTools(allTools.map((t) => t.name), true));
    if (allSubs.length > 0) parts.push(`${allSubs.length} 个子任务`);
    if (parts.length === 0 && lastThink) parts.push("已完成思考");
    if (typeof turn.elapsedSec === "number") parts.push(`${Math.round(turn.elapsedSec)}s`);
    return parts.join(" · ") || "执行过程";
  })();

  const toggleThink = (id: string) =>
    setOpenThinkIds((prev) => ({ ...prev, [id]: !prev[id] }));

  return (
    <div className="my-2">
      <Collapsible.Root open={open} onOpenChange={setOpen}>
        <Collapsible.Trigger asChild>
          <button
            type="button"
            className="group inline-flex items-center gap-2 max-w-full px-2.5 py-1.5 rounded-[var(--radius-sm)] text-[12.5px] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer text-left"
          >
            {isRunning ? (
              <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-[var(--accent)]" />
            ) : open ? (
              <ChevronDown className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 shrink-0" />
            )}
            <span
              className={`truncate ${isRunning ? "shimmer-text font-medium" : ""}`}
              title={headerLabel}
            >
              {headerLabel}
            </span>
            {turn.steps > 0 && (
              <span className="shrink-0 text-[11px] px-1.5 py-0.5 rounded-full bg-[var(--bg-muted)] text-[var(--fg-muted)]">
                {turn.steps} 步
              </span>
            )}
          </button>
        </Collapsible.Trigger>

        <Collapsible.Content className="mt-1.5 ml-3 pl-3 border-l border-[var(--border)] space-y-2">
          {turn.groups.map((g) => {
            if (g.kind === "think" && g.thinkText) {
              const expanded = Boolean(openThinkIds[g.id]);
              const durSec =
                g.thinkStartedAt && g.thinkEndedAt
                  ? Math.max(1, Math.round(g.thinkEndedAt - g.thinkStartedAt))
                  : null;
              return (
                <div
                  key={g.id}
                  className="rounded-[var(--radius-sm)] bg-[var(--bg-subtle)] border border-[var(--border)] px-3 py-2"
                >
                  <button
                    type="button"
                    onClick={() => toggleThink(g.id)}
                    className="flex items-center gap-1.5 w-full text-left text-[12px] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
                  >
                    <Brain className="w-3.5 h-3.5 shrink-0" />
                    <span className="font-medium shrink-0">
                      {durSec ? `思考 · 持续了 ${durSec} 秒` : "思考过程"}
                    </span>
                    {!expanded && (
                      <span className="truncate opacity-80">
                        · {latestThoughtLine(g.thinkText)}
                      </span>
                    )}
                    <span className="ml-auto shrink-0">
                      {expanded ? (
                        <ChevronDown className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" />
                      )}
                    </span>
                  </button>
                  {expanded && (
                    <pre className="mt-2 text-[12px] leading-[1.6] text-[var(--fg-muted)] whitespace-pre-wrap break-words font-sans max-h-64 overflow-y-auto">
                      {g.thinkText}
                    </pre>
                  )}
                </div>
              );
            }

            if (g.kind === "call") {
              const tools = g.tools || [];
              const subs = g.subagents || [];
              return (
                <div key={g.id} className="space-y-1.5">
                  {tools.length > 0 && (
                    <div className="space-y-1">
                      {tools.map((tool) => (
                        <div
                          key={tool.id}
                          className="flex items-center gap-2 text-[12px] py-1 px-2 rounded-[var(--radius-sm)] hover:bg-[var(--bg-subtle)]"
                        >
                          <ToolIcon name={tool.name} />
                          <span className="truncate text-[var(--fg)] font-mono text-[11.5px]">
                            {formatToolSummary(tool)}
                          </span>
                          <span className="ml-auto shrink-0">
                            {tool.status === "running" ? (
                              <Loader2 className="w-3 h-3 animate-spin text-[var(--accent)]" />
                            ) : tool.status === "ok" ? (
                              <CheckCircle2 className="w-3 h-3 text-[var(--ok)]" />
                            ) : (
                              <XCircle className="w-3 h-3 text-[var(--danger)]" />
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {subs.length > 0 && (
                    <div className="space-y-1.5">
                      {subs.map((sub) => (
                        <div
                          key={sub.parent}
                          className="flex items-center gap-2 text-[12px] px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg-surface)]"
                        >
                          <GitBranch className="w-3.5 h-3.5 shrink-0 text-[var(--accent)]" />
                          <span className="font-medium text-[var(--fg)] shrink-0">
                            子任务 {sub.index + 1}
                          </span>
                          <span className="truncate text-[var(--fg-muted)]">{sub.task}</span>
                          <span className="ml-auto text-[11px] text-[var(--fg-faint)] shrink-0">
                            {sub.tools.length} 步
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            }
            return null;
          })}
        </Collapsible.Content>
      </Collapsible.Root>
    </div>
  );
});

TurnTimeline.displayName = "TurnTimeline";
