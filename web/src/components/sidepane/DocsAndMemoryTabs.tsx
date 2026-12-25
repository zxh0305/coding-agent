import React, { useEffect, useState } from "react";
import { BookOpen, BrainCircuit, RefreshCw } from "lucide-react";
import { apiFetch } from "../../lib/api";
import { StreamMarkdown } from "../chat/StreamMarkdown";

export const DocsTab: React.FC<{ workspace: string }> = ({ workspace }) => {
  const [docs, setDocs] = useState<Array<{ name: string; path: string }>>([]);
  const [active, setActive] = useState<string | null>(null);
  const [content, setContent] = useState("");

  useEffect(() => {
    const qs = new URLSearchParams({ path: "docs" });
    if (workspace) qs.set("workspace", workspace);
    apiFetch<any>(`/api/fs/list?${qs.toString()}`)
      .then((d) => {
        const list = (d?.entries || d?.items || [])
          .filter((e: any) => !e.is_dir && /\.md$/i.test(e.name || ""))
          .map((e: any) => ({ name: e.name, path: e.path || `docs/${e.name}` }));
        setDocs(list);
        // 打开 Docs 自动选中首篇文档，不再留白
        if (list.length > 0) setActive(list[0].path);
      })
      .catch(() => setDocs([]));
  }, [workspace]);

  useEffect(() => {
    if (!active) return;
    const qs = new URLSearchParams({ path: active });
    if (workspace) qs.set("workspace", workspace);
    apiFetch<any>(`/api/fs/read?${qs.toString()}`)
      .then((d) => setContent(d?.content ?? d?.text ?? ""))
      .catch(() => setContent(""));
  }, [active, workspace]);

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0 overflow-hidden">
      <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-[var(--border)] bg-[var(--bg-subtle)] overflow-x-auto shrink-0">
        <BookOpen className="w-3.5 h-3.5 shrink-0 text-[var(--fg-muted)]" />
        {docs.length === 0 ? (
          <span className="text-[12px] text-[var(--fg-faint)]">未发现 docs/*.md</span>
        ) : (
          docs.map((doc) => (
            <button
              key={doc.path}
              type="button"
              onClick={() => setActive(doc.path)}
              className={`px-2 py-0.5 rounded text-[11.5px] shrink-0 cursor-pointer transition-colors ${
                active === doc.path
                  ? "bg-[var(--bg-surface)] text-[var(--fg)] font-medium border border-[var(--border)]"
                  : "text-[var(--fg-muted)] hover:text-[var(--fg)]"
              }`}
            >
              {doc.name}
            </button>
          ))
        )}
      </div>
      {/* min-w-0 + overflow-y-auto 配合 prose-v2 table overflow-x:auto，彻底根治宽表格撑爆 */}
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

export const MemoryTab: React.FC<{ sessionId: string | null }> = ({ sessionId }) => {
  const [items, setItems] = useState<Array<{ name: string; layer?: string; content?: string }>>([]);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (sessionId) qs.set("session_id", sessionId);
      const d = await apiFetch<any>(`/api/memory?${qs.toString()}`);
      const list = Array.isArray(d?.items) ? d.items : Array.isArray(d?.memories) ? d.memories : [];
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
    <div className="flex flex-col h-full min-h-0 min-w-0 overflow-hidden">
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
        {items.map((it) => (
          <div
            key={`${it.layer || "m"}-${it.name}`}
            className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg-subtle)] p-2.5"
          >
            <div className="flex items-center justify-between text-[12px] font-medium text-[var(--fg)]">
              <span className="truncate">{it.name}</span>
              {it.layer && (
                <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-[var(--bg-muted)] text-[var(--fg-muted)]">
                  {it.layer}
                </span>
              )}
            </div>
            {it.content && (
              <p className="mt-1.5 text-[12px] text-[var(--fg-muted)] whitespace-pre-wrap break-words line-clamp-6">
                {it.content}
              </p>
            )}
          </div>
        ))}
        {items.length === 0 && !loading && (
          <div className="py-8 text-center text-[12px] text-[var(--fg-faint)]">暂无记忆条目</div>
        )}
      </div>
    </div>
  );
};
