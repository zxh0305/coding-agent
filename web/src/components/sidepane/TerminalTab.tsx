import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { RotateCw, Trash2, Radio } from "lucide-react";
import { buildTerminalWsUrl } from "../../lib/api";

interface TerminalTabProps {
  workspace: string;
  theme: "light" | "dark";
}

const LIGHT_THEME = {
  background: "#ffffff",
  foreground: "#18181b",
  cursor: "#18181b",
  selectionBackground: "rgba(37, 99, 235, 0.2)",
  black: "#18181b",
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#e4e4e7",
};

const DARK_THEME = {
  background: "#0f1012",
  foreground: "#e4e4e7",
  cursor: "#e4e4e7",
  selectionBackground: "rgba(96, 165, 250, 0.28)",
  black: "#18181b",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#f4f4f5",
};

/**
 * 真 PTY 终端（@xterm/xterm + WebSocket /ws/terminal）：
 * - 独立顶栏工具条，永不与终端首行输出重叠；
 * - 真实 POSIX PTY，原生支持 Ctrl+C (SIGINT)、Tab 补全、ANSI 色彩、全屏 TUI 与 ResizeObserver 自适应。
 */
export const TerminalTab: React.FC<TerminalTabProps> = ({ workspace, theme }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<"connecting" | "connected" | "closed">("connecting");
  const [reconnectTick, setReconnectTick] = useState(0);

  // 动态同步 Light / Dark 主题色板
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = theme === "dark" ? DARK_THEME : LIGHT_THEME;
    }
  }, [theme]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.35,
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace',
      theme: theme === "dark" ? DARK_THEME : LIGHT_THEME,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(el);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;

    const url = buildTerminalWsUrl(workspace);
    setStatus("connecting");
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    const sendResize = () => {
      try {
        fit.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "resize", rows: term.rows, cols: term.cols }));
        }
      } catch {
        // ignore resize errors during unmount
      }
    };

    ws.onopen = () => {
      setStatus("connected");
      sendResize();
      term.focus();
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        term.write(ev.data);
      } else if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data));
      }
    };
    ws.onclose = () => {
      setStatus("closed");
      term.writeln("\r\n\x1b[90m[终端连接已关闭，点击右上角重连]\x1b[0m");
    };
    ws.onerror = () => {
      setStatus("closed");
    };

    const dataSub = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    });

    const ro = new ResizeObserver(() => sendResize());
    ro.observe(el);

    return () => {
      ro.disconnect();
      dataSub.dispose();
      try {
        ws.close();
      } catch {
        // ignore
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      wsRef.current = null;
    };
  }, [workspace, reconnectTick]);

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0">
      {/* 独立顶部工具栏：不悬浮在终端输出之上 */}
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border)] bg-[var(--bg-subtle)] shrink-0">
        <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--fg-muted)] min-w-0">
          <Radio
            className={`w-3.5 h-3.5 shrink-0 ${
              status === "connected"
                ? "text-[var(--ok)]"
                : status === "connecting"
                ? "text-[var(--warn)]"
                : "text-[var(--danger)]"
            }`}
          />
          <span className="truncate">
            {status === "connected"
              ? "PTY 已连接（支持 Ctrl+C / Tab）"
              : status === "connecting"
              ? "正在连接 PTY…"
              : "连接已断开"}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => termRef.current?.clear()}
            title="清屏"
            className="p-1 rounded hover:bg-[var(--bg-muted)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setReconnectTick((t) => t + 1)}
            title="重新连接"
            className="p-1 rounded hover:bg-[var(--bg-muted)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* xterm.js 容器 */}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 min-w-0 p-2 overflow-hidden"
        style={{ background: theme === "dark" ? DARK_THEME.background : LIGHT_THEME.background }}
      />
    </div>
  );
};
