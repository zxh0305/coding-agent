import React, { useEffect, useState } from "react";
import { Folder, ChevronLeft, Home, Check, X, FolderOpen } from "lucide-react";
import { apiFetch } from "../lib/api";

interface WorkspacePickerModalProps {
  open: boolean;
  currentWorkspace: string;
  recentWorkspaces: string[];
  onSelect: (path: string) => Promise<void> | void;
  onClose: () => void;
}

export const WorkspacePickerModal: React.FC<WorkspacePickerModalProps> = ({
  open,
  currentWorkspace,
  recentWorkspaces,
  onSelect,
  onClose,
}) => {
  const [curPath, setCurPath] = useState("");
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [homePath, setHomePath] = useState("");
  const [dirs, setDirs] = useState<string[]>([]);
  const [manualPath, setManualPath] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const browse = async (targetPath?: string) => {
    setLoading(true);
    setError("");
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
      const data = await apiFetch<any>(`/api/fs/dirs${qs}`);
      setCurPath(data.path || "");
      setManualPath(data.path || "");
      setParentPath(data.parent || null);
      if (data.home) setHomePath(data.home);
      setDirs(Array.isArray(data.dirs) ? data.dirs : []);
    } catch (e: any) {
      setError(e?.message || "无法读取目录");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    browse(currentWorkspace || undefined);
  }, [open, currentWorkspace]);

  if (!open) return null;

  const confirmPath = async (p: string) => {
    setError("");
    try {
      await onSelect(p);
      onClose();
    } catch (e: any) {
      setError(e?.message || "切换工作区失败");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[540px] max-h-[80vh] flex flex-col rounded-[var(--radius-lg)] border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-[var(--shadow-md)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)] bg-[var(--bg-subtle)]">
          <div className="flex items-center gap-2 text-[14px] font-semibold text-[var(--fg)]">
            <FolderOpen className="w-4 h-4 text-[var(--accent)]" />
            <span>选择项目工作区</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-[var(--bg-muted)] text-[var(--fg-muted)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 常用项目一键切换 */}
        {recentWorkspaces.length > 0 && (
          <div className="px-4 pt-3 pb-2 border-b border-[var(--border)]">
            <div className="text-[11.5px] text-[var(--fg-faint)] mb-1.5">常用项目（一键切换）</div>
            <div className="flex flex-wrap gap-1.5">
              {recentWorkspaces.slice(0, 8).map((ws) => {
                const name = ws.split("/").filter(Boolean).pop() || ws;
                const active = ws === currentWorkspace;
                return (
                  <button
                    key={ws}
                    type="button"
                    onClick={() => confirmPath(ws)}
                    title={ws}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] border transition-colors cursor-pointer ${
                      active
                        ? "bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent)] font-medium"
                        : "bg-[var(--bg-subtle)] border-[var(--border)] text-[var(--fg)] hover:bg-[var(--bg-muted)]"
                    }`}
                  >
                    <Folder className="w-3 h-3" />
                    <span>{name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 路径输入与向上导航 */}
        <div className="px-4 py-2.5 border-b border-[var(--border)] flex items-center gap-1.5">
          <button
            type="button"
            disabled={!parentPath}
            onClick={() => parentPath && browse(parentPath)}
            title="上一级目录"
            className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] text-[var(--fg-muted)] hover:bg-[var(--bg-subtle)] disabled:opacity-40 cursor-pointer"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => browse(homePath || undefined)}
            title="主目录"
            className="p-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] text-[var(--fg-muted)] hover:bg-[var(--bg-subtle)] cursor-pointer"
          >
            <Home className="w-3.5 h-3.5" />
          </button>
          <input
            type="text"
            value={manualPath}
            onChange={(e) => setManualPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") browse(manualPath);
            }}
            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg-canvas)] text-[12.5px] font-mono text-[var(--fg)] focus:outline-none focus:border-[var(--accent)]"
          />
          <button
            type="button"
            onClick={() => browse(manualPath)}
            className="px-2.5 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] text-[12px] text-[var(--fg)] hover:bg-[var(--bg-subtle)] cursor-pointer shrink-0"
          >
            跳转
          </button>
        </div>

        {error && (
          <div className="mx-4 mt-2 text-[12px] text-[var(--danger)] bg-[var(--danger)]/10 px-3 py-1.5 rounded">
            {error}
          </div>
        )}

        {/* 子目录列表 */}
        <div className="flex-1 overflow-y-auto p-2 space-y-0.5 min-h-[200px]">
          {dirs.map((name) => {
            const next = `${curPath.replace(/\/$/, "")}/${name}`;
            return (
              <button
                key={name}
                type="button"
                onClick={() => browse(next)}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[var(--radius-sm)] text-[12.5px] text-[var(--fg)] hover:bg-[var(--bg-subtle)] text-left cursor-pointer"
              >
                <Folder className="w-3.5 h-3.5 shrink-0 text-[var(--accent)]" />
                <span className="truncate">{name}</span>
              </button>
            );
          })}
          {!loading && dirs.length === 0 && (
            <div className="py-8 text-center text-[12px] text-[var(--fg-faint)]">
              当前目录下无子文件夹
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-[var(--border)] bg-[var(--bg-subtle)]">
          <span className="text-[11.5px] font-mono text-[var(--fg-muted)] truncate">
            {curPath}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] text-[12.5px] text-[var(--fg-muted)] hover:bg-[var(--bg-muted)] cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => confirmPath(curPath)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[var(--radius-sm)] bg-[var(--fg)] text-[var(--bg-surface)] text-[12.5px] font-medium hover:opacity-90 cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" />
              <span>选择当前目录</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
