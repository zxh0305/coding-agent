import React, { useEffect, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  ArrowUp,
  Square,
  Folder,
  Cpu,
  ChevronDown,
  Gauge,
  CornerDownRight,
} from "lucide-react";

export interface ModelOption {
  provider_id: string | number;
  provider_name: string;
  model: string;
  context_window?: number;
}

interface ComposerProps {
  isRunning: boolean;
  workspace: string;
  models: ModelOption[];
  activeModel: { provider_id?: string | number; provider_name?: string; model?: string } | null;
  contextPercent: number | null;
  onSend: (text: string) => void;
  onStop: () => void;
  onSelectModel: (providerId: string | number, model: string) => void;
  onOpenWorkspacePicker?: () => void;
}

export const Composer: React.FC<ComposerProps> = ({
  isRunning,
  workspace,
  models,
  activeModel,
  contextPercent,
  onSend,
  onStop,
  onSelectModel,
  onOpenWorkspacePicker,
}) => {
  const [text, setText] = useState("");
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [text]);

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed) return;
    onSend(trimmed);
    setText("");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const wsShort = workspace
    ? workspace.split("/").filter(Boolean).pop() || workspace
    : "未选择工作区";

  const modelLabel = activeModel?.model
    ? `${activeModel.provider_name ? activeModel.provider_name + " / " : ""}${activeModel.model}`
    : "选择模型";

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 px-4 sm:px-8 pb-4 pt-8 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)] to-transparent">
      <div className="pointer-events-auto mx-auto w-full max-w-[820px] rounded-[var(--radius-lg)] border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-[var(--shadow-md)] focus-within:border-[var(--accent)] transition-colors">
        {isRunning && (
          <div className="flex items-center gap-1.5 px-3.5 pt-2 text-[11.5px] text-[var(--accent)]">
            <CornerDownRight className="w-3.5 h-3.5" />
            <span>任务执行中 — 继续输入可作为补充指令（Steer）注入下一轮</span>
          </div>
        )}

        <textarea
          ref={taRef}
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            isRunning
              ? "输入补充要求或纠偏指令，Enter 发送…"
              : "输入工程问题或任务，Enter 发送（Shift+Enter 换行）"
          }
          className="w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[14px] leading-[1.55] text-[var(--fg)] placeholder:text-[var(--fg-faint)] focus:outline-none max-h-[180px]"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <button
              type="button"
              onClick={onOpenWorkspacePicker}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-sm)] text-[12px] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer max-w-[180px]"
              title={workspace}
            >
              <Folder className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{wsShort}</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            {/* 上下文容量胶囊：紧贴在模型选择器之前 */}
            {contextPercent !== null && (
              <span
                className="inline-flex items-center gap-1 text-[11.5px] text-[var(--fg-muted)] px-2 py-1 rounded-[var(--radius-sm)] bg-[var(--bg-subtle)] border border-[var(--border)]"
                title={`当前上下文占用 ${contextPercent}%`}
              >
                <Gauge className="w-3.5 h-3.5" />
                <span>上下文 {contextPercent}%</span>
              </span>
            )}

            {/* 模型选择器 */}
            <Popover.Root open={modelMenuOpen} onOpenChange={setModelMenuOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-sm)] text-[12px] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer max-w-[260px]"
                >
                  <Cpu className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{modelLabel}</span>
                  <ChevronDown className="w-3 h-3 shrink-0 opacity-70" />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  side="top"
                  align="end"
                  sideOffset={10}
                  collisionPadding={16}
                  className="z-50 w-72 max-h-[260px] overflow-y-auto rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-[var(--shadow-md)] p-1.5"
                >
                  {models.length === 0 ? (
                    <div className="px-3 py-2 text-[12px] text-[var(--fg-muted)]">
                      暂无可用模型
                    </div>
                  ) : (
                    models.map((m) => {
                      const isActive =
                        String(activeModel?.provider_id) === String(m.provider_id) &&
                        activeModel?.model === m.model;
                      return (
                        <button
                          key={`${m.provider_id}-${m.model}`}
                          type="button"
                          onClick={() => {
                            onSelectModel(m.provider_id, m.model);
                            setModelMenuOpen(false);
                          }}
                          className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-left text-[12.5px] transition-colors cursor-pointer ${
                            isActive
                              ? "bg-[var(--accent-soft)] text-[var(--accent)] font-medium"
                              : "text-[var(--fg)] hover:bg-[var(--bg-subtle)]"
                          }`}
                        >
                          <span className="truncate">{m.model}</span>
                          <span className="text-[11px] text-[var(--fg-faint)] shrink-0">
                            {m.provider_name}
                          </span>
                        </button>
                      );
                    })
                  )}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            {/* 发送 / 停止按钮 */}
            {isRunning && !text.trim() ? (
              <button
                type="button"
                onClick={onStop}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--fg)] text-[var(--bg-surface)] text-[12.5px] font-medium hover:opacity-90 transition-opacity cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>停止</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={submit}
                disabled={!text.trim()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--fg)] text-[var(--bg-surface)] text-[12.5px] font-medium hover:opacity-90 disabled:opacity-35 transition-opacity cursor-pointer"
              >
                <ArrowUp className="w-3.5 h-3.5" />
                <span>{isRunning ? "补充" : "发送"}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
