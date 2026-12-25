import React, { useCallback, useEffect, useRef, useState } from "react";
import { PanelRight, Terminal, FolderTree, GitCompare, BookOpen } from "lucide-react";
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
    provider_id?: number;
    provider_name?: string;
    model?: string;
  } | null>(null);
  const [contextPercent, setContextPercent] = useState<number | null>(null);
  const [pendingPermission, setPendingPermission] = useState<PermissionRequest | null>(null);

  const esRef = useRef<EventSource | null>(null);
  const liveTurnIdRef = useRef<string>("live-1");

  // 初始化主题
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // 鉴权检查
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
      if (wsData?.workspace || wsData?.path) {
        setWorkspace(wsData.workspace || wsData.path);
      }
      if (Array.isArray(mData?.models)) {
        setModels(mData.models);
      } else if (Array.isArray(mData)) {
        setModels(mData);
      }
      if (mData?.active) {
        setActiveModel(mData.active);
      } else if (mData?.active_model) {
        setActiveModel(mData.active_model);
      }
      if (typeof ctxData?.percent === "number") {
        setContextPercent(Math.round(ctxData.percent));
      } else if (typeof ctxData?.used_tokens === "number" && ctxData?.context_window) {
        setContextPercent(Math.round((ctxData.used_tokens / ctxData.context_window) * 100));
      } else {
        setContextPercent(null);
      }
    } catch {
      // ignore
    }
  }, []);

  // 登录后拉取列表与默认工作区/模型
  useEffect(() => {
    if (!user) return;
    refreshSessions();
    refreshMeta(activeSessionId);
  }, [user, activeSessionId, refreshSessions, refreshMeta]);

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
      try {
        const res = await apiFetch<any>(
          `/api/sessions/${encodeURIComponent(activeSessionId)}/messages`
        );
        if (cancelled) return;
        const msgs = Array.isArray(res) ? res : res?.messages || [];
        const histEvents = historyMessagesToEvents(msgs);
        // 覆盖式初始化该会话事件（通过先重置再写入避免重复）
        useChatStore.setState((s) => ({
          eventsBySession: { ...s.eventsBySession, [activeSessionId]: [] },
        }));
        pushEvents(activeSessionId, histEvents);
      } catch {
        // ignore
      }

      if (cancelled) return;
      const token = getToken();
      const url = `/api/sessions/${encodeURIComponent(activeSessionId)}/events?since=0&token=${encodeURIComponent(
        token
      )}`;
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
          const normalized = normalizeSseEvent(raw, liveTurnIdRef.current);
          if (normalized) {
            pushEvents(activeSessionId, [normalized]);
            if (normalized.type === "done") {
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
    const turnId = `live-${Date.now()}`;
    liveTurnIdRef.current = turnId;

    if (!activeSessionId) {
      // 创建新任务并发送首条消息
      const res = await apiFetch<any>("/api/sessions", {
        method: "POST",
        body: JSON.stringify({ message: text, workspace }),
      });
      const sid = res.session_id || res.id;
      if (sid) {
        setActiveSession(sid);
        pushEvents(sid, [{ seq: nextLocalSeq(), turn_id: turnId, type: "turn_start", input: text }]);
        refreshSessions();
      }
      return;
    }

    pushEvents(activeSessionId, [{ seq: nextLocalSeq(), turn_id: turnId, type: "turn_start", input: text }]);
    await apiFetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ message: text }),
    });
  };

  const handleStop = async () => {
    if (!activeSessionId) return;
    await apiFetch("/api/chat/stop", {
      method: "POST",
      body: JSON.stringify({ session_id: activeSessionId }),
    }).catch(() => {});
  };

  const handleSelectModel = async (providerId: number, model: string) => {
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
      {/* 左侧任务导航栏 */}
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
        onLogout={() => logout().then(() => setUser(null))}
      />

      {/* 中间主对话区：严格 min-w-0 防止被任何子元素撑爆 */}
      <main className="flex-1 min-w-0 h-full flex flex-col relative overflow-hidden">
        {/* 顶栏 */}
        <header className="h-12 shrink-0 flex items-center justify-between gap-3 px-4 border-b border-[var(--border)] bg-[var(--bg-canvas)]">
          <div className="flex items-center gap-2 min-w-0">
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

        {/* 虚拟化对话流 */}
        <ChatList
          turns={turns}
          pendingPermission={pendingPermission}
          onDecidePermission={handleDecidePermission}
          onQuickPrompt={(q) => handleSend(q)}
        />

        {/* 底部悬浮输入框 */}
        <Composer
          isRunning={isRunning}
          workspace={workspace}
          models={models}
          activeModel={activeModel}
          contextPercent={contextPercent}
          onSend={handleSend}
          onStop={handleStop}
          onSelectModel={handleSelectModel}
        />
      </main>

      {/* 右侧多功能 Side Pane */}
      <SidePane
        open={sidePaneOpen}
        tab={sideTab}
        workspace={workspace}
        sessionId={activeSessionId}
        theme={theme}
        onChangeTab={(t) => setSideTab(t)}
        onClose={() => toggleSidePane(false)}
      />

      {/* Cmd+K 全局命令面板 */}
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
