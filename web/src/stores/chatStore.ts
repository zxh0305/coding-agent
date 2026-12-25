import { create } from "zustand";
import { projectTurns, type TurnEvent, type TurnRenderUnit } from "../lib/projection";

export interface SessionMeta {
  id: string;
  title: string;
  workspace: string;
  last_turn_state?: string | null;
}

export type SideTabKind = "files" | "terminal" | "review" | "docs" | "memory";

interface ChatStore {
  theme: "light" | "dark";
  sessions: SessionMeta[];
  activeSessionId: string | null;
  eventsBySession: Record<string, TurnEvent[]>;
  turns: TurnRenderUnit[];
  sidePaneOpen: boolean;
  sideTab: SideTabKind;
  cmdOpen: boolean;
  setTheme: (t: "light" | "dark") => void;
  setSessions: (list: SessionMeta[]) => void;
  setActiveSession: (id: string | null) => void;
  pushEvents: (sid: string, incoming: TurnEvent[]) => void;
  toggleSidePane: (open?: boolean) => void;
  setSideTab: (tab: SideTabKind) => void;
  setCmdOpen: (open: boolean) => void;
}

export const useChatStore = create<ChatStore>((set, get) => ({
  theme: (localStorage.getItem("theme_v2") as "light" | "dark") || "light",
  sessions: [],
  activeSessionId: null,
  eventsBySession: {},
  turns: [],
  sidePaneOpen: false,
  sideTab: "terminal",
  cmdOpen: false,

  setTheme: (theme) => {
    localStorage.setItem("theme_v2", theme);
    document.documentElement.dataset.theme = theme;
    set({ theme });
  },

  setSessions: (sessions) => set({ sessions }),

  setActiveSession: (id) => {
    const evs = id ? get().eventsBySession[id] || [] : [];
    set({ activeSessionId: id, turns: projectTurns(evs) });
  },

  pushEvents: (sid, incoming) => {
    const prev = get().eventsBySession[sid] || [];
    const merged = [...prev, ...incoming];
    const nextMap = { ...get().eventsBySession, [sid]: merged };
    const turns = get().activeSessionId === sid ? projectTurns(merged) : get().turns;
    set({ eventsBySession: nextMap, turns });
  },

  toggleSidePane: (open) =>
    set((s) => ({ sidePaneOpen: typeof open === "boolean" ? open : !s.sidePaneOpen })),

  setSideTab: (sideTab) => set({ sideTab, sidePaneOpen: true }),

  setCmdOpen: (cmdOpen) => set({ cmdOpen }),
}));
