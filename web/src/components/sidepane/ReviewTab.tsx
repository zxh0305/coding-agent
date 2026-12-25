import React, { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, RefreshCw, Undo2, FileDiff } from "lucide-react";
import { apiFetch } from "../../lib/api";

interface ReviewTabProps {
  workspace: string;
}

interface ChangedFile {
  path: string;
  status?: string;
}

/**
 * File-by-File Diff Review Queue：逐文件审阅 Git 工作区改动，支持单文件回退。
 */
export const ReviewTab: React.FC<ReviewTabProps> = ({ workspace }) => {
  const [files, setFiles] = useState<ChangedFile[]>([]);
  const [index, setIndex] = useState(0);
  const [diffText, setDiffText] = useState("");
  const [loading, setLoading] = useState(false);

  const loadFiles = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (workspace) qs.set("workspace", workspace);
      const data = await apiFetch<any>(`/api/git/working?${qs.toString()}`);
      const list: ChangedFile[] = Array.isArray(data?.files)
        ? data.files
        : Array.isArray(data?.changes)
        ? data.changes
        : [];
      setFiles(list);
      setIndex((i) => Math.min(i, Math.max(0, list.length - 1)));
    } catch {
      setFiles([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadFiles();
  }, [workspace]);

  const current = files[index] || null;

  useEffect(() => {
    if (!current) {
      setDiffText("");
      return;
    }
    const qs = new URLSearchParams({ path: current.path });
    if (workspace) qs.set("workspace", workspace);
    apiFetch<any>(`/api/git/file_diff?${qs.toString()}`)
      .then((d) => setDiffText(d?.diff || d?.content || ""))
      .catch(() => setDiffText(""));
  }, [current?.path, workspace]);

  const handleRevert = async () => {
    if (!current) return;
    try {
      await apiFetch("/api/git/checkout", {
        method: "POST",
        body: JSON.stringify({ path: current.path, workspace }),
      });
      await loadFiles();
    } catch {
      // ignore
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border)] bg-[var(--bg-subtle)] shrink-0">
        <div className="flex items-center gap-1.5 text-[12px] text-[var(--fg-muted)]">
          <FileDiff className="w-3.5 h-3.5" />
          <span>
            {files.length > 0 ? `改动审阅 (${index + 1}/${files.length})` : "工作区干净"}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {files.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => setIndex((i) => (i - 1 + files.length) % files.length)}
                className="p-1 rounded hover:bg-[var(--bg-muted)] text-[var(--fg-muted)] cursor-pointer"
                title="上一个文件"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setIndex((i) => (i + 1) % files.length)}
                className="p-1 rounded hover:bg-[var(--bg-muted)] text-[var(--fg-muted)] cursor-pointer"
                title="下一个文件"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={loadFiles}
            className="p-1 rounded hover:bg-[var(--bg-muted)] text-[var(--fg-muted)] cursor-pointer"
            title="刷新"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {current ? (
        <>
          <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border)] text-[12px] shrink-0">
            <span className="truncate font-mono text-[var(--fg)]">{current.path}</span>
            <button
              type="button"
              onClick={handleRevert}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-[var(--danger)] hover:bg-[var(--danger)]/10 cursor-pointer shrink-0"
              title="丢弃此文件改动"
            >
              <Undo2 className="w-3 h-3" />
              回退
            </button>
          </div>
          <div className="flex-1 overflow-auto p-2 font-mono text-[11.5px] leading-[1.5]">
            {(diffText || "(无文本差异)").split("\n").map((line, i) => {
              const cls = line.startsWith("+") && !line.startsWith("+++")
                ? "bg-[var(--ok)]/10 text-[var(--ok)]"
                : line.startsWith("-") && !line.startsWith("---")
                ? "bg-[var(--danger)]/10 text-[var(--danger)]"
                : line.startsWith("@@")
                ? "text-[var(--accent)]"
                : "text-[var(--fg-muted)]";
              return (
                <div key={i} className={`px-1.5 whitespace-pre-wrap break-all ${cls}`}>
                  {line || " "}
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <div className="flex-1 flex items-center justify-center text-[12.5px] text-[var(--fg-faint)]">
          当前工作区暂无未提交改动
        </div>
      )}
    </div>
  );
};
