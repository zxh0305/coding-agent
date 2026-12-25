import React, { useCallback, useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, Sparkles, AlertCircle } from "lucide-react";
import type { TurnRenderUnit } from "../../lib/projection";
import { TurnTimeline } from "./TurnTimeline";
import { StreamMarkdown } from "./StreamMarkdown";
import { PermissionCard, type PermissionRequest } from "./PermissionCard";

interface ChatListProps {
  turns: TurnRenderUnit[];
  pendingPermission: PermissionRequest | null;
  onDecidePermission: (pid: string, decision: "allow" | "allow_session" | "deny") => void;
  onQuickPrompt?: (text: string) => void;
}

const STICK_THRESHOLD_PX = 48;

const QUICK_PROMPTS = [
  "分析当前仓库的目录结构与核心模块职责",
  "检查最近 5 次 Git 提交的改动与潜在风险",
  "运行测试套件并定位失败用例",
];

/**
 * 虚拟化对话流 + 48px 贴底状态机：
 * - 距底 <= 48px 自动平滑跟随流式输出；
 * - 用户上滚立即解锁并浮现「↓ 最新」按钮；
 * - 底部预留 176px 安全留白，彻底杜绝悬浮输入框遮挡末行正文。
 */
export const ChatList: React.FC<ChatListProps> = ({
  turns,
  pendingPermission,
  onDecidePermission,
  onQuickPrompt,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = useState(true);

  const virtualizer = useVirtualizer({
    count: turns.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 220,
    overscan: 4,
  });

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setStuck(dist <= STICK_THRESHOLD_PX);
  }, []);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    setStuck(true);
  }, []);

  const lastTurn = turns[turns.length - 1];
  const streamSignature = lastTurn
    ? `${lastTurn.turnId}:${lastTurn.answerText.length}:${lastTurn.groups.length}:${lastTurn.steps}:${lastTurn.state}`
    : "empty";

  useEffect(() => {
    if (stuck) {
      requestAnimationFrame(() => scrollToBottom(false));
    }
  }, [streamSignature, pendingPermission, stuck, scrollToBottom]);

  if (turns.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center px-6 pb-36 text-center select-none">
        <div className="w-11 h-11 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border)] shadow-[var(--shadow-sm)] flex items-center justify-center mb-4">
          <Sparkles className="w-5 h-5 text-[var(--accent)]" />
        </div>
        <h2 className="text-[20px] font-semibold text-[var(--fg)] tracking-tight">
          开始一个工程任务
        </h2>
        <p className="mt-1.5 text-[13.5px] text-[var(--fg-muted)] max-w-md">
          描述要分析、修改或调试的内容，支持{" "}
          <kbd className="px-1.5 py-0.5 text-[11px] rounded bg-[var(--bg-muted)] border border-[var(--border)]">
            Cmd+K
          </kbd>{" "}
          快捷跳转与右侧真 PTY 终端协作。
        </p>
        {onQuickPrompt && (
          <div className="mt-6 flex flex-wrap justify-center gap-2 max-w-xl">
            {QUICK_PROMPTS.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => onQuickPrompt(q)}
                className="text-[12.5px] px-3 py-1.5 rounded-full border border-[var(--border)] bg-[var(--bg-surface)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:border-[var(--border-strong)] transition-colors cursor-pointer"
              >
                {q}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-4 sm:px-8 pt-6 pb-44"
      >
        <div
          className="mx-auto w-full max-w-[820px] relative"
          style={{ height: `${virtualizer.getTotalSize()}px` }}
        >
          {virtualizer.getVirtualItems().map((vRow) => {
            const turn = turns[vRow.index];
            return (
              <div
                key={turn.turnId}
                data-index={vRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${vRow.start}px)`,
                }}
                className="pb-6"
              >
                {turn.userText && (
                  <div className="flex justify-end mb-3">
                    <div className="max-w-[82%] w-fit rounded-[var(--radius-lg)] bg-[var(--bg-muted)] text-[var(--fg)] px-4 py-2.5 text-[14px] leading-[1.6] whitespace-pre-wrap break-words">
                      {turn.userText}
                    </div>
                  </div>
                )}

                <TurnTimeline turn={turn} />

                {turn.answerText && (
                  <div className="mt-1">
                    <StreamMarkdown
                      content={turn.answerText}
                      isStreaming={turn.state === "running"}
                    />
                  </div>
                )}

                {turn.errorText && (
                  <div className="mt-2 flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--danger)]/35 bg-[var(--danger)]/5 px-3 py-2 text-[12.5px] text-[var(--danger)]">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span className="break-words">{turn.errorText}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {pendingPermission && (
          <div className="mx-auto w-full max-w-[820px]">
            <PermissionCard request={pendingPermission} onDecide={onDecidePermission} />
          </div>
        )}
      </div>

      {!stuck && (
        <button
          type="button"
          onClick={() => scrollToBottom(true)}
          className="absolute bottom-36 left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-strong)] shadow-[var(--shadow-md)] text-[12px] text-[var(--fg)] hover:bg-[var(--bg-subtle)] transition-colors cursor-pointer"
        >
          <ArrowDown className="w-3.5 h-3.5" />
          <span>最新</span>
        </button>
      )}
    </div>
  );
};
