import type { TurnEvent } from "./projection";

const TOKEN_KEY = "coding_agent_token";

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) || "";
}

export function setToken(token: string) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export async function apiFetch<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers || {});
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401) {
    setToken("");
    throw new Error("UNAUTHORIZED");
  }
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(data.error || data.detail || `HTTP ${res.status}`);
  }
  return data as T;
}

export interface AuthUser {
  username: string;
  user_id?: number;
}

export async function fetchMe(): Promise<AuthUser | null> {
  if (!getToken()) return null;
  try {
    const res = await apiFetch<AuthUser>("/api/auth/me");
    return res?.username ? res : null;
  } catch {
    return null;
  }
}

export async function login(username: string, password: string): Promise<AuthUser> {
  const res = await apiFetch<{ token: string; username: string }>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
  setToken(res.token);
  return { username: res.username };
}

export async function logout(): Promise<void> {
  try {
    await apiFetch("/api/auth/logout", { method: "POST" });
  } catch {
    // ignore
  }
  setToken("");
}

/**
 * 将后端 /api/sessions/:id/messages 返回的历史消息结构归一化为单轨 TurnEvent 流，
 * 使历史回放与实时 SSE 共享完全相同的 projectTurns() 投影器。
 */
export function historyMessagesToEvents(messages: any[]): TurnEvent[] {
  const out: TurnEvent[] = [];
  let synthSeq = 1;
  let currentTurnId = "hist-0";
  let turnCounter = 0;

  for (const m of messages || []) {
    const role = m.role;
    if (role === "user") {
      turnCounter += 1;
      currentTurnId = m.turn_id || `hist-${m.id || turnCounter}`;
      const text = typeof m.content === "string" ? m.content : m.text || "";
      out.push({
        seq: synthSeq++,
        turn_id: currentTurnId,
        type: "turn_start",
        input: text,
        user_mid: String(m.id || currentTurnId),
      });
    } else if (role === "assistant") {
      const tid = m.turn_id || currentTurnId;
      if (Array.isArray(m.trace_steps)) {
        for (const st of m.trace_steps) {
          if (st.type === "reasoning" && st.text) {
            out.push({ seq: synthSeq++, turn_id: tid, type: "reasoning_delta", delta: st.text });
          } else if (st.type === "tool") {
            const cid = st.call_id || `hist-tool-${synthSeq}`;
            out.push({
              seq: synthSeq++,
              turn_id: tid,
              type: "tool_call",
              call_id: cid,
              name: st.name || "tool",
              arguments: typeof st.arguments === "string" ? st.arguments : JSON.stringify(st.args || {}),
            });
            out.push({
              seq: synthSeq++,
              turn_id: tid,
              type: "tool_result",
              call_id: cid,
              name: st.name || "tool",
              result: st.result ?? "",
              error: st.ok === false ? st.error || "failed" : undefined,
            });
          }
        }
      }
      if (m.reasoning) {
        out.push({ seq: synthSeq++, turn_id: tid, type: "reasoning_delta", delta: String(m.reasoning) });
      }
      const content = typeof m.content === "string" ? m.content : "";
      if (content) {
        out.push({ seq: synthSeq++, turn_id: tid, type: "answer_delta", delta: content });
      }
      out.push({ seq: synthSeq++, turn_id: tid, type: "done" });
    }
  }
  return out;
}

let _localSeqCounter = 1_000_000;

export function nextLocalSeq(): number {
  _localSeqCounter += 1;
  return _localSeqCounter;
}

/**
 * 将实时 SSE 帧归一化为标准 TurnEvent。
 */
export function normalizeSseEvent(raw: any, fallbackTurnId: string): TurnEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw.type;
  if (!t || t === "heartbeat" || t === "ping" || t === "caught_up") return null;
  const turn_id = raw.turn_id || raw.mid || fallbackTurnId;
  const seq = typeof raw.seq === "number" ? raw.seq : nextLocalSeq();

  if (t === "turn_start" || t === "user_message") {
    return {
      seq,
      turn_id,
      type: "turn_start",
      input: raw.input ?? raw.text ?? "",
      user_mid: raw.user_mid,
    };
  }
  if (t === "delta" || t === "answer_delta" || t === "content_delta") {
    return { seq, turn_id, type: "answer_delta", delta: raw.delta ?? raw.text ?? "", mid: raw.mid };
  }
  if (t === "reasoning" || t === "reasoning_delta" || t === "thinking_delta") {
    return { seq, turn_id, type: "reasoning_delta", delta: raw.delta ?? raw.text ?? "" };
  }
  if (t === "tool_call" || t === "tool_start") {
    return {
      seq,
      turn_id,
      type: "tool_call",
      call_id: raw.call_id || raw.id || `tc-${seq}`,
      name: raw.name || raw.tool || "tool",
      arguments: typeof raw.arguments === "string" ? raw.arguments : JSON.stringify(raw.args || {}),
    };
  }
  if (t === "tool_result" || t === "tool_end") {
    return {
      seq,
      turn_id,
      type: "tool_result",
      call_id: raw.call_id || raw.id,
      name: raw.name || raw.tool,
      result: raw.result ?? raw.output ?? "",
      error: raw.ok === false ? raw.error || "failed" : raw.error,
      elapsed_s: raw.elapsed_s,
    };
  }
  if (t === "subagent") {
    return {
      seq,
      turn_id,
      type: "subagent",
      parent: raw.parent,
      index: raw.index,
      task: raw.task,
      kind: raw.kind,
      name: raw.name,
      call_id: raw.call_id,
      arguments: raw.arguments,
      result: raw.result,
      error: raw.error,
      round: raw.round,
    };
  }
  if (t === "done" || t === "turn_done" || t === "turn_end") {
    return {
      seq,
      turn_id,
      type: "done",
      stopped: Boolean(raw.stopped),
      elapsed_s: raw.elapsed_s,
      answer: raw.answer,
    };
  }
  if (t === "error") {
    return { seq, turn_id, type: "error", error: raw.error || raw.message || "执行出错" };
  }
  return null;
}

export function buildTerminalWsUrl(workspace: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const qs = new URLSearchParams();
  if (workspace) qs.set("workspace", workspace);
  return `${proto}//${location.host}/ws/terminal?${qs.toString()}`;
}
