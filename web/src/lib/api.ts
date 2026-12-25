import type { TurnEvent } from "./projection";

const TOKEN_KEY = "auth_token";
const LEGACY_V2_TOKEN_KEY = "coding_agent_token";

export function getToken(): string {
  return localStorage.getItem(TOKEN_KEY) || localStorage.getItem(LEGACY_V2_TOKEN_KEY) || "";
}

export function setToken(token: string) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.removeItem(LEGACY_V2_TOKEN_KEY);
  } else {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(LEGACY_V2_TOKEN_KEY);
  }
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
  localStorage.setItem("auth_username", res.username);
  return { username: res.username };
}

export async function logout(): Promise<void> {
  try {
    await apiFetch("/api/auth/logout", { method: "POST" });
  } catch {
    // ignore
  }
  setToken("");
  localStorage.removeItem("auth_username");
}

/**
 * 将后端 /api/sessions/:id/messages 返回的历史消息归一化为 TurnEvent[]。
 * 遵循后端契约：跳过带 tool_calls 的中间 assistant 消息，回放 m.trace 轨迹。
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
      currentTurnId = m.mid || m.turn_id || `hist-${m.ord || turnCounter}`;
      const text = typeof m.content === "string" ? m.content : m.text || "";
      out.push({
        seq: synthSeq++,
        turn_id: currentTurnId,
        type: "turn_start",
        input: text,
        user_mid: String(m.mid || currentTurnId),
      });
      // 若该回合上次被中断且无助手回复，直接标为 done 防止残留 running
      if (m.turn_state && m.turn_state !== "running") {
        // 后续若有 assistant 会覆盖 answer，这里暂不提前关闭
      }
    } else if (role === "assistant") {
      // 中间过程说明消息（带 tool_calls）已汇总进最终回答的 trace，不单独渲染成正文
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        continue;
      }
      const tid = m.turn_id || currentTurnId;
      const trace = Array.isArray(m.trace)
        ? m.trace
        : Array.isArray(m.trace_steps)
        ? m.trace_steps
        : [];
      for (const st of trace) {
        const stType = st.type;
        if ((stType === "reasoning" || stType === "thinking") && (st.text || st.content)) {
          out.push({
            seq: synthSeq++,
            turn_id: tid,
            type: "reasoning_delta",
            delta: String(st.text || st.content),
          });
        } else if (stType === "tool" || stType === "tool_call") {
          const cid = st.call_id || `hist-tool-${synthSeq}`;
          out.push({
            seq: synthSeq++,
            turn_id: tid,
            type: "tool_call",
            call_id: cid,
            name: st.name || "tool",
            arguments:
              typeof st.arguments === "string"
                ? st.arguments
                : JSON.stringify(st.args || st.input || {}),
          });
          out.push({
            seq: synthSeq++,
            turn_id: tid,
            type: "tool_result",
            call_id: cid,
            name: st.name || "tool",
            result: st.result ?? st.output ?? "",
            error: st.ok === false || st.error ? String(st.error || "failed") : undefined,
          });
        }
      }
      if (m.reasoning) {
        out.push({
          seq: synthSeq++,
          turn_id: tid,
          type: "reasoning_delta",
          delta: String(m.reasoning),
        });
      }
      const content = typeof m.content === "string" ? m.content : "";
      if (content) {
        out.push({ seq: synthSeq++, turn_id: tid, type: "answer_delta", delta: content });
      }
      out.push({
        seq: synthSeq++,
        turn_id: tid,
        type: "done",
        elapsed_s: m.stats?.elapsed_s,
      });
    }
  }

  // 历史回放中任何没有 assistant 闭合的旧 turn，默认标为 done，防止切会话误显"执行中"
  const closed = new Set(out.filter((e) => e.type === "done" || e.type === "error").map((e) => e.turn_id));
  const started = [...new Set(out.map((e) => e.turn_id))];
  for (const tid of started) {
    if (!closed.has(tid)) {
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
  const turn_id = raw.user_mid || raw.turn_id || fallbackTurnId;
  const seq = typeof raw.seq === "number" ? raw.seq : nextLocalSeq();

  if (t === "turn_start" || t === "user_message") {
    return {
      seq,
      turn_id,
      type: "turn_start",
      input: raw.input ?? raw.text ?? raw.message ?? "",
      user_mid: raw.user_mid || turn_id,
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
  if (t === "done" || t === "turn_done" || t === "turn_end" || t === "stopped") {
    return {
      seq,
      turn_id,
      type: "done",
      stopped: Boolean(raw.stopped || t === "stopped"),
      elapsed_s: raw.elapsed_s,
      answer: raw.answer,
    };
  }
  if (t === "error" || t === "turn_error") {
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
