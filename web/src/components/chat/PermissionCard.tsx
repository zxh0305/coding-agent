import React, { useEffect, useState } from "react";
import { ShieldAlert, Check, ShieldCheck, X } from "lucide-react";

export interface PermissionRequest {
  pid: string;
  tool: string;
  summary: string;
  why?: string;
}

interface PermissionCardProps {
  request: PermissionRequest;
  onDecide: (pid: string, decision: "allow" | "allow_session" | "deny") => void;
}

const OPTIONS: Array<{
  key: "allow" | "allow_session" | "deny";
  label: string;
  shortcut: string;
}> = [
  { key: "allow", label: "允许本次", shortcut: "1" },
  { key: "allow_session", label: "本会话总是允许", shortcut: "2" },
  { key: "deny", label: "拒绝", shortcut: "3" },
];

/**
 * 键盘无障碍 HITL 权限审批卡：支持 ↑↓ / 1-2-3 / Enter / Esc。
 */
export const PermissionCard: React.FC<PermissionCardProps> = ({ request, onDecide }) => {
  const [selected, setSelected] = useState(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown" || e.key === "ArrowRight") {
        e.preventDefault();
        setSelected((s) => (s + 1) % OPTIONS.length);
      } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
        e.preventDefault();
        setSelected((s) => (s - 1 + OPTIONS.length) % OPTIONS.length);
      } else if (e.key === "1") {
        e.preventDefault();
        onDecide(request.pid, "allow");
      } else if (e.key === "2") {
        e.preventDefault();
        onDecide(request.pid, "allow_session");
      } else if (e.key === "3" || e.key === "Escape") {
        e.preventDefault();
        onDecide(request.pid, "deny");
      } else if (e.key === "Enter") {
        e.preventDefault();
        onDecide(request.pid, OPTIONS[selected].key);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [request.pid, selected, onDecide]);

  return (
    <div className="my-3 rounded-[var(--radius-md)] border border-[var(--warn)]/40 bg-[var(--bg-surface)] shadow-[var(--shadow-sm)] p-3.5">
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="w-4 h-4 shrink-0 text-[var(--warn)] mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-[var(--fg)]">
            需要权限确认：{request.tool}
          </div>
          <div className="mt-1 text-[12px] font-mono text-[var(--fg-muted)] break-all bg-[var(--bg-subtle)] px-2 py-1 rounded">
            {request.summary}
          </div>
          {request.why && (
            <div className="mt-1.5 text-[12px] text-[var(--fg-muted)]">
              原因：{request.why}
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {OPTIONS.map((opt, idx) => {
              const active = idx === selected;
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => onDecide(request.pid, opt.key)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] text-[12px] font-medium transition-colors cursor-pointer border ${
                    active
                      ? opt.key === "deny"
                        ? "bg-[var(--danger)] text-white border-transparent"
                        : "bg-[var(--fg)] text-[var(--bg-surface)] border-transparent"
                      : "bg-[var(--bg-subtle)] text-[var(--fg)] border-[var(--border)] hover:bg-[var(--bg-muted)]"
                  }`}
                >
                  {opt.key === "allow" && <Check className="w-3.5 h-3.5" />}
                  {opt.key === "allow_session" && <ShieldCheck className="w-3.5 h-3.5" />}
                  {opt.key === "deny" && <X className="w-3.5 h-3.5" />}
                  <span>{opt.label}</span>
                  <kbd className="text-[10px] opacity-70 ml-0.5">{opt.shortcut}</kbd>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
