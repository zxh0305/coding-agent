import React, { useEffect, useState } from "react";
import { BookOpen, BrainCircuit, RefreshCw } from "lucide-react";
import { apiFetch } from "../../lib/api";
import { StreamMarkdown } from "../chat/StreamMarkdown";

export const DocsTab: React.FC<{ workspace: string }> = ({ workspace }) => {
  const [docs, setDocs] = useState<Array<{ name: string; absPath: string }>>([]);
  const [active, setActive] = useState<string | null>(null);
  const [content, setContent] = useState("");

  useEffect(() => {
    if (!workspace) {
      setDocs([]);
      setActive(null);
      return;
    }
    const docsAbs = `${workspace.replace(/\/$/, "")}/docs`;
    const qs = new URLSearchParams({ path: docsAbs, workspace });
    apiFetch<any>(`/api/fs/list?${qs.toString()}`)
      .then((d) => {
        const base = (d?.path || docsAbs).replace(/\/$/, "");
        const list = (d?.entries || [])
          .filter((e: any) => !e.dir && !e.is_dir && /\.md$/i.test(e.name || ""))
          .map((e: any) => ({ name: e.name, absPath: `${base}/${e.name}` }));
        setDocs(list);
        if (list.length > 0) setActive(list[0].absPath);
        else setActive(null);
      })
      .catch(() => {
        setDocs([]);
        setActive(null);
      });
  }, [workspace]);

  useEffect(() => {
    if (!active) {
      setContent("");
      return;
    }
    const qs = new URLSearchParams({ path: active });
    apiFetch<any>(`/api/fs/read?${qs.toString()}`)
      .then((d) => setContent(d?.content ?? d?.text ?? ""))
      .catch(() => setContent(""));
  }, [active]);

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0 overflow-hidden bg-[var(--bg-surface)]">
      <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-[var(--border)] bg-[var(--bg-subtle)] overflow-x-auto shrink-0">
        <BookOpen className="w-3.5 h-3.5 shrink-0 text-[var(--fg-muted)]" />
        {docs.length === 0 ? (
          <span className="text-[12px] text-[var(--fg-faint)]">未发现 docs/*.md</span>
        ) : (
          docs.map((doc) => (
            <button
              key={doc.absPath}
              type="button"
              onClick={() => setActive(doc.absPath)}
              className={`px-2 py-0.5 rounded text-[11.5px] shrink-0 cursor-pointer transition-colors ${
                active === doc.absPath
                  ? "bg-[var(--bg-surface)] text-[var(--fg)] font-medium border border-[var(--border)]"
                  : "text-[var(--fg-muted)] hover:text-[var(--fg)]"
              }`}
            >
              {doc.name}
            </button>
          ))
        )}
      </div>
      <div className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden p-4">
        {content ? (
          <StreamMarkdown content={content} />
        ) : (
          <div className="py-8 text-center text-[12px] text-[var(--fg-faint)]">
            选择上方文档查看
          </div>
        )}
      </div>
    </div>
  );
};

interface MemoryItem {
  name?: string;
  title?: string;
  file?: string;
  layer?: string;
  type?: string;
  description?: string;
  excerpt?: string;
  content?: string;
}

export const MemoryTab: React.FC<{ sessionId: string | null }> = ({ sessionId }) => {
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (sessionId) qs.set("session_id", sessionId);
      const d = await apiFetch<any>(`/api/memory?${qs.toString()}`);
      const list = Array.isArray(d?.items)
        ? d.items
        : Array.isArray(d?.memories)
        ? d.memories
        : Array.isArray(d)
        ? d
        : [];
      setItems(list);
    } catch {
      setItems([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [sessionId]);

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0 overflow-hidden bg-[var(--bg-surface)]">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--border)] bg-[var(--bg-subtle)] shrink-0">
        <div className="flex items-center gap-1.5 text-[12px] text-[var(--fg-muted)]">
          <BrainCircuit className="w-3.5 h-3.5" />
          <span>项目与会话记忆 ({items.length})</span>
        </div>
        <button
          type="button"
          onClick={load}
          className="p-1 rounded hover:bg-[var(--bg-muted)] text-[var(--fg-muted)] cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {items.map((it, idx) => {
          const title = it.title || it.name || it.file || `记忆 #${idx + 1}`;
          const badge = it.type || it.layer;
          const body = it.description || it.excerpt || it.content || "";
          return (
            <div
              key={`${badge || "m"}-${title}-${idx}`}
              className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg-subtle)] p-2.5"
            >
              <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-[var(--fg)]">
                <span className="truncate">{title}</span>
                {badge && (
                  <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--bg-muted)] text-[var(--fg-muted)] shrink-0">
                    {badge}
                  </span>
                )}
              </div>
              {body && (
                <p className="mt-1.5 text-[12px] leading-[1.55] text-[var(--fg-muted)] whitespace-pre-wrap break-words line-clamp-5">
                  {body}
                </p>
              )}
            </div>
          );
        })}
        {items.length === 0 && !loading && (
          <div className="py-8 text-center text-[12px] text-[var(--fg-faint)]">暂无记忆条目</div>
        )}
      </div>
    </div>
  );
};
