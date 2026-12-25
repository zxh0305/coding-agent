import React from "react";
import {
  Terminal as TerminalIcon,
  FolderTree,
  GitCompare,
  BookOpen,
  BrainCircuit,
  X,
} from "lucide-react";
import type { SideTabKind } from "../../stores/chatStore";
import { TerminalTab } from "./TerminalTab";
import { FilesTab } from "./FilesTab";
import { ReviewTab } from "./ReviewTab";
import { DocsTab, MemoryTab } from "./DocsAndMemoryTabs";

interface SidePaneProps {
  open: boolean;
  tab: SideTabKind;
  workspace: string;
  sessionId: string | null;
  theme: "light" | "dark";
  onChangeTab: (tab: SideTabKind) => void;
  onClose: () => void;
}

const TABS: Array<{ id: SideTabKind; label: string; icon: React.ReactNode }> = [
  { id: "terminal", label: "终端", icon: <TerminalIcon className="w-3.5 h-3.5" /> },
  { id: "files", label: "文件", icon: <FolderTree className="w-3.5 h-3.5" /> },
  { id: "review", label: "审阅", icon: <GitCompare className="w-3.5 h-3.5" /> },
  { id: "docs", label: "文档", icon: <BookOpen className="w-3.5 h-3.5" /> },
  { id: "memory", label: "记忆", icon: <BrainCircuit className="w-3.5 h-3.5" /> },
];

export const SidePane: React.FC<SidePaneProps> = ({
  open,
  tab,
  workspace,
  sessionId,
  theme,
  onChangeTab,
  onClose,
}) => {
  if (!open) return null;

  return (
    <section className="w-[440px] max-w-[48vw] shrink-0 h-full min-w-0 overflow-hidden flex flex-col border-l border-[var(--border)] bg-[var(--bg-surface)]">
      {/* 标签栏 */}
      <div className="flex items-center justify-between gap-1 px-2 py-1.5 border-b border-[var(--border)] bg-[var(--bg-subtle)] shrink-0">
        <div className="flex items-center gap-0.5 overflow-x-auto min-w-0">
          {TABS.map((t) => {
            const active = t.id === tab;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => onChangeTab(t.id)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--radius-sm)] text-[12px] shrink-0 transition-colors cursor-pointer ${
                  active
                    ? "bg-[var(--bg-surface)] text-[var(--fg)] font-medium shadow-[var(--shadow-sm)] border border-[var(--border)]"
                    : "text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-muted)]/60"
                }`}
              >
                {t.icon}
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={onClose}
          title="收起右侧面板"
          className="p-1 rounded hover:bg-[var(--bg-muted)] text-[var(--fg-muted)] hover:text-[var(--fg)] shrink-0 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* 内容区：严格 min-w-0 overflow-hidden */}
      <div className="flex-1 min-h-0 min-w-0 overflow-hidden">
        {tab === "terminal" && <TerminalTab workspace={workspace} theme={theme} />}
        {tab === "files" && <FilesTab workspace={workspace} />}
        {tab === "review" && <ReviewTab workspace={workspace} />}
        {tab === "docs" && <DocsTab workspace={workspace} />}
        {tab === "memory" && <MemoryTab sessionId={sessionId} />}
      </div>
    </section>
  );
};
