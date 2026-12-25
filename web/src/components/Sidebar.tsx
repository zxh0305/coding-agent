import React, { useEffect, useMemo, useState } from "react";
import {
  Plus,
  Search,
  Folder,
  MessageSquare,
  Sun,
  Moon,
  Command,
  LogOut,
  TerminalSquare,
  Trash2,
  ChevronRight,
  ChevronDown,
  PanelLeftClose,
} from "lucide-react";
import type { SessionMeta } from "../stores/chatStore";

interface SidebarProps {
  username: string;
  sessions: SessionMeta[];
  activeSessionId: string | null;
  theme: "light" | "dark";
  onNewChat: () => void;
  onSelectSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onToggleTheme: () => void;
  onOpenCmd: () => void;
  onCollapse: () => void;
  onLogout: () => void;
}

const OTHER_KEY = "__other__";

export const Sidebar: React.FC<SidebarProps> = ({
  username,
  sessions,
  activeSessionId,
  theme,
  onNewChat,
  onSelectSession,
  onDeleteSession,
  onToggleTheme,
  onOpenCmd,
  onCollapse,
  onLogout,
}) => {
  const [query, setQuery] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? sessions.filter(
          (s) =>
            (s.title || "").toLowerCase().includes(q) ||
            (s.workspace || "").toLowerCase().includes(q)
        )
      : sessions;

    const map = new Map<string, { label: string; isOther: boolean; items: SessionMeta[] }>();
    for (const s of filtered) {
      const ws = (s.workspace || "").trim();
      const key = ws ? ws.split("/").filter(Boolean).pop() || ws : OTHER_KEY;
      const entry = map.get(key) || {
        label: key === OTHER_KEY ? "其他" : key,
        isOther: key === OTHER_KEY,
        items: [],
      };
      entry.items.push(s);
      map.set(key, entry);
    }

    // 真实项目排在前面，「其他」统一沉底
    return Array.from(map.entries()).sort((a, b) => {
      if (a[1].isOther !== b[1].isOther) return a[1].isOther ? 1 : -1;
      return 0;
    });
  }, [sessions, query]);

  // 自动展开当前活动会话所在项目组；若尚无活动会话，默认仅展开第一个项目组
  useEffect(() => {
    if (grouped.length === 0) return;
    if (activeSessionId) {
      const found = grouped.find(([, g]) => g.items.some((i) => i.id === activeSessionId));
      if (found) {
        setExpandedGroups((prev) => (prev[found[0]] ? prev : { ...prev, [found[0]]: true }));
      }
    } else if (Object.keys(expandedGroups).length === 0) {
      setExpandedGroups({ [grouped[0][0]]: true });
    }
  }, [activeSessionId, grouped]);

  const toggleGroup = (key: string) =>
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <aside className="w-[256px] shrink-0 h-full flex flex-col border-r border-[var(--border)] bg-[var(--bg-subtle)] select-none">
      {/* 品牌头：深色圆角图标 + 标题 + 命令面板 + 收起侧边栏 */}
      <div className="flex items-center justify-between px-3.5 pt-3.5 pb-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-[7px] bg-[#18181b] text-white flex items-center justify-center shrink-0 shadow-[var(--shadow-sm)]">
            <TerminalSquare className="w-4 h-4" />
          </div>
          <span className="font-semibold text-[14px] text-[var(--fg)] truncate">
            豆沙包coding
          </span>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={onOpenCmd}
            title="命令面板 (Cmd+K)"
            className="p-1.5 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-muted)] transition-colors cursor-pointer"
          >
            <Command className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onCollapse}
            title="收起侧边栏"
            className="p-1.5 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-muted)] transition-colors cursor-pointer"
          >
            <PanelLeftClose className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 新建任务 */}
      <div className="px-3 pb-2">
        <button
          type="button"
          onClick={onNewChat}
          className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-[var(--radius-sm)] bg-[var(--bg-surface)] border border-[var(--border)] shadow-[var(--shadow-sm)] text-[13px] font-medium text-[var(--fg)] hover:bg-[var(--bg-muted)] transition-colors cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>新任务</span>
        </button>
      </div>

      {/* 搜索框 */}
      <div className="px-3 pb-2.5">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--fg-faint)] absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索任务…"
            className="w-full pl-8 pr-2.5 py-1.5 rounded-[var(--radius-sm)] bg-[var(--bg-surface)] border border-[var(--border)] text-[12.5px] text-[var(--fg)] placeholder:text-[var(--fg-faint)] focus:outline-none focus:border-[var(--accent)]"
          />
        </div>
      </div>

      {/* 可折叠项目分组会话列表 */}
      <div className="flex-1 overflow-y-auto px-2 pb-3 space-y-1">
        {grouped.map(([key, group]) => {
          const isOpen = Boolean(query.trim()) || Boolean(expandedGroups[key]);
          return (
            <div key={key}>
              <button
                type="button"
                onClick={() => toggleGroup(key)}
                className="w-full flex items-center gap-1.5 px-2 py-1.5 rounded-[var(--radius-sm)] text-[12px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-muted)]/60 transition-colors cursor-pointer"
              >
                {isOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-70" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-70" />
                )}
                {group.isOther ? (
                  <MessageSquare className="w-3.5 h-3.5 shrink-0 opacity-70" />
                ) : (
                  <Folder className="w-3.5 h-3.5 shrink-0 opacity-70" />
                )}
                <span className="truncate">{group.label}</span>
                <span className="ml-auto text-[11px] text-[var(--fg-faint)]">
                  ({group.items.length})
                </span>
              </button>

              {isOpen && (
                <div className="space-y-0.5 mt-0.5 pl-4">
                  {group.items.map((s) => {
                    const active = s.id === activeSessionId;
                    return (
                      <div
                        key={s.id}
                        className={`group flex items-center gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-[12.5px] transition-colors cursor-pointer ${
                          active
                            ? "bg-[var(--bg-muted)] text-[var(--fg)] font-medium"
                            : "text-[var(--fg-muted)] hover:bg-[var(--bg-muted)]/60 hover:text-[var(--fg)]"
                        }`}
                        onClick={() => onSelectSession(s.id)}
                      >
                        <span className="truncate flex-1">{s.title || "未命名任务"}</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteSession(s.id);
                          }}
                          title="删除任务"
                          className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:text-[var(--danger)] transition-opacity cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {grouped.length === 0 && (
          <div className="px-3 py-6 text-center text-[12px] text-[var(--fg-faint)]">
            暂无匹配任务
          </div>
        )}
      </div>

      {/* 底部用户栏 + Light/Dark 切换 */}
      <div className="border-t border-[var(--border)] px-3 py-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-6 h-6 rounded-full bg-[var(--fg)] text-[var(--bg-surface)] text-[11px] font-semibold flex items-center justify-center shrink-0 uppercase">
            {(username || "U")[0]}
          </div>
          <span className="text-[12.5px] text-[var(--fg)] truncate">{username}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onToggleTheme}
            title={theme === "dark" ? "切换浅色模式" : "切换深色模式"}
            className="p-1.5 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-muted)] transition-colors cursor-pointer"
          >
            {theme === "dark" ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={onLogout}
            title="退出登录"
            className="p-1.5 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--danger)] hover:bg-[var(--bg-muted)] transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </aside>
  );
};
