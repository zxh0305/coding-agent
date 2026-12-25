import React, { useEffect } from "react";
import { Command } from "cmdk";
import {
  Plus,
  Terminal,
  FolderTree,
  GitCompare,
  BookOpen,
  BrainCircuit,
  Sun,
  Moon,
  MessageSquare,
} from "lucide-react";
import type { SessionMeta, SideTabKind } from "../stores/chatStore";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessions: SessionMeta[];
  theme: "light" | "dark";
  onNewChat: () => void;
  onSelectSession: (id: string) => void;
  onOpenTab: (tab: SideTabKind) => void;
  onToggleTheme: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onOpenChange,
  sessions,
  theme,
  onNewChat,
  onSelectSession,
  onOpenTab,
  onToggleTheme,
}) => {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onOpenChange(!open);
      } else if (e.key === "Escape" && open) {
        onOpenChange(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  if (!open) return null;

  const run = (fn: () => void) => {
    fn();
    onOpenChange(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-start justify-center pt-[14vh] px-4"
      onClick={() => onOpenChange(false)}
    >
      <div
        className="w-full max-w-[540px] rounded-[var(--radius-lg)] border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-[var(--shadow-md)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <Command label="全局命令面板" className="w-full">
          <Command.Input
            autoFocus
            placeholder="搜索任务、打开面板或切换主题…"
            className="w-full px-4 py-3 text-[14px] bg-transparent border-b border-[var(--border)] text-[var(--fg)] placeholder:text-[var(--fg-faint)] focus:outline-none"
          />
          <Command.List className="max-h-[340px] overflow-y-auto p-2 space-y-2">
            <Command.Empty className="py-6 text-center text-[12.5px] text-[var(--fg-faint)]">
              没有匹配结果
            </Command.Empty>

            <Command.Group heading="快捷操作" className="text-[11px] text-[var(--fg-faint)] px-2">
              <Command.Item
                onSelect={() => run(onNewChat)}
                className="flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-[13px] text-[var(--fg)] aria-selected:bg-[var(--bg-muted)] cursor-pointer mt-1"
              >
                <Plus className="w-4 h-4 text-[var(--fg-muted)]" />
                <span>新建任务</span>
              </Command.Item>
              <Command.Item
                onSelect={() => run(onToggleTheme)}
                className="flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-[13px] text-[var(--fg)] aria-selected:bg-[var(--bg-muted)] cursor-pointer"
              >
                {theme === "dark" ? (
                  <Sun className="w-4 h-4 text-[var(--fg-muted)]" />
                ) : (
                  <Moon className="w-4 h-4 text-[var(--fg-muted)]" />
                )}
                <span>{theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}</span>
              </Command.Item>
            </Command.Group>

            <Command.Group heading="右侧工具面板" className="text-[11px] text-[var(--fg-faint)] px-2">
              <Command.Item
                onSelect={() => run(() => onOpenTab("terminal"))}
                className="flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-[13px] text-[var(--fg)] aria-selected:bg-[var(--bg-muted)] cursor-pointer mt-1"
              >
                <Terminal className="w-4 h-4 text-[var(--fg-muted)]" />
                <span>打开真 PTY 终端</span>
              </Command.Item>
              <Command.Item
                onSelect={() => run(() => onOpenTab("files"))}
                className="flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-[13px] text-[var(--fg)] aria-selected:bg-[var(--bg-muted)] cursor-pointer"
              >
                <FolderTree className="w-4 h-4 text-[var(--fg-muted)]" />
                <span>浏览工作区文件</span>
              </Command.Item>
              <Command.Item
                onSelect={() => run(() => onOpenTab("review"))}
                className="flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-[13px] text-[var(--fg)] aria-selected:bg-[var(--bg-muted)] cursor-pointer"
              >
                <GitCompare className="w-4 h-4 text-[var(--fg-muted)]" />
                <span>逐文件审阅 Git 改动</span>
              </Command.Item>
              <Command.Item
                onSelect={() => run(() => onOpenTab("docs"))}
                className="flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-[13px] text-[var(--fg)] aria-selected:bg-[var(--bg-muted)] cursor-pointer"
              >
                <BookOpen className="w-4 h-4 text-[var(--fg-muted)]" />
                <span>查看项目文档 (Docs)</span>
              </Command.Item>
              <Command.Item
                onSelect={() => run(() => onOpenTab("memory"))}
                className="flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-[13px] text-[var(--fg)] aria-selected:bg-[var(--bg-muted)] cursor-pointer"
              >
                <BrainCircuit className="w-4 h-4 text-[var(--fg-muted)]" />
                <span>查看项目与会话记忆</span>
              </Command.Item>
            </Command.Group>

            {sessions.length > 0 && (
              <Command.Group heading="最近任务" className="text-[11px] text-[var(--fg-faint)] px-2">
                {sessions.slice(0, 12).map((s) => (
                  <Command.Item
                    key={s.id}
                    value={`${s.title} ${s.workspace}`}
                    onSelect={() => run(() => onSelectSession(s.id))}
                    className="flex items-center gap-2 px-2.5 py-2 rounded-[var(--radius-sm)] text-[13px] text-[var(--fg)] aria-selected:bg-[var(--bg-muted)] cursor-pointer mt-0.5"
                  >
                    <MessageSquare className="w-3.5 h-3.5 text-[var(--fg-muted)] shrink-0" />
                    <span className="truncate">{s.title || "未命名任务"}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
          </Command.List>
        </Command>
      </div>
    </div>
  );
};
