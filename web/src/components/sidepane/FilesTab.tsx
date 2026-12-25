import React, { useEffect, useState } from "react";
import { Folder, FileText, ChevronLeft, WrapText, RefreshCw } from "lucide-react";
import { apiFetch } from "../../lib/api";

interface FilesTabProps {
  workspace: string;
}

interface FsEntry {
  name: string;
  path: string;
  is_dir?: boolean;
  type?: string;
}

export const FilesTab: React.FC<FilesTabProps> = ({ workspace }) => {
  const [cwd, setCwd] = useState("");
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [content, setContent] = useState<string>("");
  const [softWrap, setSoftWrap] = useState(true);
  const [loading, setLoading] = useState(false);

  const loadDir = async (relPath: string) => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (relPath) qs.set("path", relPath);
      if (workspace) qs.set("workspace", workspace);
      const data = await apiFetch<any>(`/api/fs/list?${qs.toString()}`);
      const list: FsEntry[] = Array.isArray(data?.entries)
        ? data.entries
        : Array.isArray(data?.items)
        ? data.items
        : Array.isArray(data)
        ? data
        : [];
      setEntries(list);
      setCwd(relPath);
    } catch {
      setEntries([]);
    } finally {
      setLoading(false);
    }
  };

  const openFile = async (relPath: string) => {
    setSelectedFile(relPath);
    try {
      const qs = new URLSearchParams({ path: relPath });
      if (workspace) qs.set("workspace", workspace);
      const data = await apiFetch<any>(`/api/fs/read?${qs.toString()}`);
      setContent(data?.content ?? data?.text ?? "");
    } catch (e: any) {
      setContent(`无法读取文件：${e?.message || "未知错误"}`);
    }
  };

  useEffect(() => {
    setSelectedFile(null);
    loadDir("");
  }, [workspace]);

  const goParent = () => {
    const parts = cwd.split("/").filter(Boolean);
    parts.pop();
    loadDir(parts.join("/"));
  };

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--border)] bg-[var(--bg-subtle)] shrink-0">
        <div className="flex items-center gap-1.5 min-w-0 text-[12px] text-[var(--fg-muted)]">
          {cwd && (
            <button
              type="button"
              onClick={goParent}
              className="p-0.5 rounded hover:bg-[var(--bg-muted)] cursor-pointer"
              title="上一级"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
          )}
          <span className="truncate font-mono">{selectedFile || cwd || "/"}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {selectedFile && (
            <button
              type="button"
              onClick={() => setSoftWrap((w) => !w)}
              title={softWrap ? "关闭自动换行" : "开启自动换行"}
              className={`p-1 rounded cursor-pointer ${
                softWrap ? "bg-[var(--accent-soft)] text-[var(--accent)]" : "text-[var(--fg-muted)] hover:bg-[var(--bg-muted)]"
              }`}
            >
              <WrapText className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => loadDir(cwd)}
            title="刷新"
            className="p-1 rounded text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--bg-muted)] cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {selectedFile ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="px-3 py-1 border-b border-[var(--border)] flex items-center">
            <button
              type="button"
              onClick={() => setSelectedFile(null)}
              className="inline-flex items-center gap-1 text-[11.5px] text-[var(--accent)] hover:underline cursor-pointer"
            >
              <ChevronLeft className="w-3 h-3" />
              返回目录
            </button>
          </div>
          <pre
            className={`flex-1 overflow-auto p-3 text-[12px] leading-[1.55] font-mono text-[var(--fg)] m-0 ${
              softWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
            }`}
          >
            {content}
          </pre>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
          {entries.map((entry) => {
            const isDir = entry.is_dir || entry.type === "dir" || entry.type === "directory";
            const nextPath = entry.path || (cwd ? `${cwd}/${entry.name}` : entry.name);
            return (
              <button
                key={nextPath}
                type="button"
                onClick={() => (isDir ? loadDir(nextPath) : openFile(nextPath))}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[var(--radius-sm)] text-[12.5px] text-[var(--fg)] hover:bg-[var(--bg-subtle)] text-left cursor-pointer"
              >
                {isDir ? (
                  <Folder className="w-3.5 h-3.5 shrink-0 text-[var(--accent)]" />
                ) : (
                  <FileText className="w-3.5 h-3.5 shrink-0 text-[var(--fg-muted)]" />
                )}
                <span className="truncate">{entry.name}</span>
              </button>
            );
          })}
          {entries.length === 0 && !loading && (
            <div className="py-8 text-center text-[12px] text-[var(--fg-faint)]">目录为空</div>
          )}
        </div>
      )}
    </div>
  );
};
