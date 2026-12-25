import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PanelRight,
  PanelLeftOpen,
  Terminal,
  FolderTree,
  GitCompare,
  BookOpen,
  Folder,
} from "lucide-react";
import { useChatStore } from "./stores/chatStore";
import {
  apiFetch,
  fetchMe,
  getToken,
  historyMessagesToEvents,
  logout,
  nextLocalSeq,
  normalizeSseEvent,
  type AuthUser,
} from "./lib/api";
import { Sidebar } from "./components/Sidebar";
import { ChatList } from "./components/chat/ChatList";
import { Composer, type ModelOption } from "./components/composer/Composer";
import { SidePane } from "./components/sidepane/SidePane";
import { CommandPalette } from "./components/CommandPalette";
import { LoginView } from "./components/LoginView";
import { WorkspacePickerModal } from "./components/WorkspacePickerModal";
import type { PermissionRequest } from "./components/chat/PermissionCard";

export const App: React.FC = () => {
  const {
    theme,
    sessions,
    activeSessionId,
    turns,
    sidePaneOpen,
    sideTab,
    cmdOpen,
    setTheme,
    setSessions,
    setActiveSession,
    pushEvents,
    toggleSidePane,
    setSideTab,
    setCmdOpen,
  } = useChatStore();

  const [user, setUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [workspace, setWorkspace] = useState("");
  const [models, setModels] = useState<ModelOption[]>([]);
  const [activeModel, setActiveModel] = useState<{
    provider_id?: string | number;
    provider_name?: string;
    model?: string;
  } | null>(null);
  const [contextPercent, setContextPercent] = useState<number | null>(null);
  const [pendingPermission, setPendingPermission] = useState<PermissionRequest | null>(null);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const recentWorkspaces = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const s of sessions) {
      const ws = (s.workspace || "").trim();
      if (ws && !seen.has(ws)) {
        seen.add(ws);
        out.push(ws);
      }
    }
    return out;
  }, [sessions]);

  const esRef = useRef<EventSource | null>(null);
  const liveTurnIdRef = useRef<string>("live-1");

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    fetchMe()
      .then((u) => setUser(u))
      .finally(() => setAuthChecked(true));
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const data = await apiFetch<any>("/api/sessions");
      const list = Array.isArray(data) ? data : data?.sessions || [];
      setSessions(list);
    } catch {
      // ignore
    }
  }, [setSessions]);

  const refreshMeta = useCallback(async (sid: string | null) => {
    const qs = sid ? `?session_id=${encodeURIComponent(sid)}` : "";
    try {
      const [wsData, mData, ctxData] = await Promise.all([
        apiFetch<any>(`/api/workspace${qs}`).catch(() => ({})),
        apiFetch<any>(`/api/models${qs}`).catch(() => ({})),
        sid ? apiFetch<any>(`/api/context${qs}`).catch(() => ({})) : Promise.resolve({}),
      ]);
      if (wsData?.execution_path || wsData?.path || wsData?.workspace) {
        setWorkspace(wsData.path || wsData.execution_path || wsData.workspace);
      }
      const list: ModelOption[] = Array.isArray(mData?.models)
        ? mData.models
        : Array.isArray(mData)
        ? mData
        : [];
      setModels(list);

      // 后端 /api/models 返回 active: "deepseek-flash", active_provider: "default"
      if (typeof mData?.active === "string" && mData.active) {
        const matched = list.find(
          (m) =>
            m.model === mData.active &&
            (!mData.active_provider || String(m.provider_id) === String(mData.active_provider))
        );
        setActiveModel({
          provider_id: matched?.provider_id ?? mData.active_provider,
          provider_name: matched?.provider_name ?? "",
          model: mData.active,
        });
      } else if (mData?.active && typeof mData.active === "object") {
        setActiveModel(mData.active);
      } else if (list.length > 0) {
        setActiveModel(list[0]);
      }

      // 后端 /api/context 返回 { tokens: 17040, window: 1000000 }
      if (typeof ctxData?.tokens === "number" && typeof ctxData?.window === "number" && ctxData.window > 0) {
        const rawPct = (ctxData.tokens / ctxData.window) * 100;
        setContextPercent(ctxData.tokens > 0 && rawPct < 1 ? 1 : Math.min(100, Math.round(rawPct)));
      } else if (typeof ctxData?.percent === "number") {
        setContextPercent(Math.round(ctxData.percent));
      } else {
        setContextPercent(null);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!user) return;
    refreshSessions();
  }, [user, refreshSessions]);

  useEffect(() => {
    if (!user) return;
    refreshMeta(activeSessionId);
  }, [user, activeSessionId, refreshMeta]);

  // 订阅活动会话的历史与实时 SSE 事件流
  useEffect(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    setPendingPermission(null);
    if (!user || !activeSessionId) return;

    let cancelled = false;
    (async () => {
      // 切会话立即清空旧投影，防止跨会话状态残留
      useChatStore.setState((s) => ({
        eventsBySession: { ...s.eventsBySession, [activeSessionId]: [] },
        turns: [],
      }));

      try {
        const res = await apiFetch<any>(
          `/api/sessions/${encodeURIComponent(activeSessionId)}/messages`
        );
        if (cancelled) return;
        const msgs = Array.isArray(res) ? res : res?.messages || [];
        const histEvents = historyMessagesToEvents(msgs);
        pushEvents(activeSessionId, histEvents);
      } catch {
        // ignore
      }

      if (cancelled) return;
      const token = getToken();
      const url = `/api/sessions/${encodeURIComponent(
        activeSessionId
      )}/events?since=0&token=${encodeURIComponent(token)}`;
      const es = new EventSource(url);
      esRef.current = es;

      es.onmessage = (ev) => {
        try {
          const raw = JSON.parse(ev.data);
          if (raw?.type === "permission_request" || raw?.type === "permission") {
            setPendingPermission({
              pid: raw.pid || raw.id || String(Date.now()),
              tool: raw.tool || raw.name || "工具调用",
              summary: raw.summary || raw.command || JSON.stringify(raw.args || {}),
              why: raw.why || raw.reason,
            });
            return;
          }
          if (raw?.type === "permission_resolved") {
            setPendingPermission(null);
            return;
          }
          if (raw?.user_mid) {
            liveTurnIdRef.current = raw.user_mid;
          }
          const normalized = normalizeSseEvent(raw, liveTurnIdRef.current);
          if (normalized) {
            pushEvents(activeSessionId, [normalized]);
            if (normalized.type === "done" || normalized.type === "error") {
              refreshSessions();
              refreshMeta(activeSessionId);
            }
          }
        } catch {
          // ignore malformed frames
        }
      };
    })();

    return () => {
      cancelled = true;
      if (esRef.current) {
        esRef.current.close();
        esRef.current = null;
      }
    };
  }, [user, activeSessionId, pushEvents, refreshSessions, refreshMeta]);

  const isRunning = turns.some((t) => t.state === "running");

  const handleSend = async (text: string) => {
    const nonce = `v2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (!activeSessionId) {
      const res = await apiFetch<any>("/api/sessions", {
        method: "POST",
        body: JSON.stringify({ message: text, workspace, nonce }),
      });
      const sid = res.session_id || res.id;
      if (sid) {
        if (res.mid) liveTurnIdRef.current = res.mid;
        setActiveSession(sid);
        refreshSessions();
      }
      return;
    }

    const res = await apiFetch<any>(
      `/api/sessions/${encodeURIComponent(activeSessionId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ message: text, nonce }),
      }
    );
    if (res?.mid) {
      liveTurnIdRef.current = res.mid;
    }
  };

  const handleStop = async () => {
    if (!activeSessionId) return;
    await apiFetch("/api/chat/stop", {
      method: "POST",
      body: JSON.stringify({ session_id: activeSessionId }),
    }).catch(() => {});
    // 立即在本地把正在运行的回合收敛为 stopped，防止按钮卡死
    const running = turns.filter((t) => t.state === "running");
    if (running.length > 0) {
      pushEvents(
        activeSessionId,
        running.map((t) => ({
          seq: nextLocalSeq(),
          turn_id: t.turnId,
          type: "done",
          stopped: true,
        }))
      );
    }
  };

  const handleSelectModel = async (providerId: string | number, model: string) => {
    await apiFetch("/api/active-model", {
      method: "POST",
      body: JSON.stringify({
        provider_id: providerId,
        model,
        ...(activeSessionId ? { session_id: activeSessionId } : {}),
      }),
    }).catch(() => {});
    refreshMeta(activeSessionId);
  };

  const handleSelectWorkspace = async (path: string) => {
    await apiFetch("/api/workspace", {
      method: "POST",
      body: JSON.stringify({
        path,
        ...(activeSessionId ? { session_id: activeSessionId } : {}),
      }),
    });
    setWorkspace(path);
    refreshSessions();
    refreshMeta(activeSessionId);
  };

  const handleDeleteSession = async (sid: string) => {
    await apiFetch(`/api/sessions?session_id=${encodeURIComponent(sid)}`, {
      method: "DELETE",
    }).catch(() => {});
    if (activeSessionId === sid) setActiveSession(null);
    refreshSessions();
  };

  const handleDecidePermission = async (
    pid: string,
    decision: "allow" | "allow_session" | "deny"
  ) => {
    if (!activeSessionId) return;
    setPendingPermission(null);
    await apiFetch(
      `/api/sessions/${encodeURIComponent(activeSessionId)}/permission/${encodeURIComponent(pid)}`,
      {
        method: "POST",
        body: JSON.stringify({ decision }),
      }
    ).catch(() => {});
  };

  if (!authChecked) {
    return (
      <div className="h-full w-full flex items-center justify-center bg-[var(--bg-canvas)] text-[13px] text-[var(--fg-muted)]">
        正在加载工作台…
      </div>
    );
  }

  if (!user) {
    return <LoginView onSuccess={(u) => setUser(u)} />;
  }

  const activeSession = sessions.find((s) => s.id === activeSessionId) || null;

  return (
    <div className="h-full w-full flex overflow-hidden bg-[var(--bg-canvas)] text-[var(--fg)]">
      {!sidebarCollapsed && (
        <Sidebar
          username={user.username}
          sessions={sessions}
          activeSessionId={activeSessionId}
          theme={theme}
          onNewChat={() => setActiveSession(null)}
          onSelectSession={(id) => setActiveSession(id)}
          onDeleteSession={handleDeleteSession}
          onToggleTheme={() => setTheme(theme === "dark" ? "light" : "dark")}
          onOpenCmd={() => setCmdOpen(true)}
          onCollapse={() => setSidebarCollapsed(true)}
          onLogout={() => logout().then(() => setUser(null))}
        />
      )}

      <main className="flex-1 min-w-0 h-full flex flex-col relative overflow-hidden bg-[var(--bg-canvas)]">
        <header className="h-12 shrink-0 flex items-center justify-between gap-3 px-4 border-b border-[var(--border)] bg-[var(--bg-canvas)]">
          <div className="flex items-center gap-2 min-w-0">
            {sidebarCollapsed && (
              <button
                type="button"
                onClick={() => setSidebarCollapsed(false)}
                title="展开侧边栏"
                className="p-1.5 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-subtle)] cursor-pointer shrink-0"
              >
                <PanelLeftOpen className="w-4 h-4" />
              </button>
            )}
            <h1 className="text-[14px] font-medium text-[var(--fg)] truncate">
              {activeSession?.title || "新任务"}
            </h1>
            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--fg-faint)] shrink-0">
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  isRunning ? "bg-[var(--accent)] animate-pulse" : "bg-[var(--ok)]"
                }`}
              />
              {isRunning ? "执行中" : "就绪"}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {workspace && (
              <button
                type="button"
                onClick={() => setWorkspacePickerOpen(true)}
                title={`切换工作区：${workspace}`}
                className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 mr-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg-subtle)] text-[12px] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:border-[var(--border-strong)] cursor-pointer max-w-[180px]"
              >
                <Folder className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  {workspace.split("/").filter(Boolean).pop() || workspace}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setSideTab("terminal")}
              title="打开真 PTY 终端"
              className="p-1.5 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
              <Terminal className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setSideTab("files")}
              title="浏览文件"
              className="p-1.5 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
              <FolderTree className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setSideTab("review")}
              title="改动审阅"
              className="p-1.5 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
              <GitCompare className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setSideTab("docs")}
              title="项目文档"
              className="p-1.5 rounded-[var(--radius-sm)] text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
              <BookOpen className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => toggleSidePane()}
              title="切换右侧面板"
              className={`p-1.5 rounded-[var(--radius-sm)] cursor-pointer ${
                sidePaneOpen
                  ? "bg-[var(--bg-muted)] text-[var(--fg)]"
                  : "text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-subtle)]"
              }`}
            >
              <PanelRight className="w-4 h-4" />
            </button>
          </div>
        </header>

        <ChatList
          turns={turns}
          pendingPermission={pendingPermission}
          onDecidePermission={handleDecidePermission}
          onQuickPrompt={(q) => handleSend(q)}
        />

        <Composer
          isRunning={isRunning}
          workspace={workspace}
          models={models}
          activeModel={activeModel}
          contextPercent={contextPercent}
          onSend={handleSend}
          onStop={handleStop}
          onSelectModel={handleSelectModel}
          onOpenWorkspacePicker={() => setWorkspacePickerOpen(true)}
        />
      </main>

      <SidePane
        open={sidePaneOpen}
        tab={sideTab}
        workspace={workspace}
        sessionId={activeSessionId}
        theme={theme}
        onChangeTab={(t) => setSideTab(t)}
        onClose={() => toggleSidePane(false)}
      />

      <WorkspacePickerModal
        open={workspacePickerOpen}
        currentWorkspace={workspace}
        recentWorkspaces={recentWorkspaces}
        onSelect={handleSelectWorkspace}
        onClose={() => setWorkspacePickerOpen(false)}
      />

      <CommandPalette
        open={cmdOpen}
        onOpenChange={setCmdOpen}
        sessions={sessions}
        theme={theme}
        onNewChat={() => setActiveSession(null)}
        onSelectSession={(id) => setActiveSession(id)}
        onOpenTab={(t) => setSideTab(t)}
        onToggleTheme={() => setTheme(theme === "dark" ? "light" : "dark")}
      />
    </div>
  );
};

export default App;
