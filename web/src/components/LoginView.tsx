import React, { useState } from "react";
import { TerminalSquare, Loader2 } from "lucide-react";
import { login, type AuthUser } from "../lib/api";

interface LoginViewProps {
  onSuccess: (user: AuthUser) => void;
}

export const LoginView: React.FC<LoginViewProps> = ({ onSuccess }) => {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const u = await login(username.trim(), password);
      onSuccess(u);
    } catch (err: any) {
      setError(err?.message || "登录失败，请检查用户名或密码");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="h-full w-full flex items-center justify-center bg-[var(--bg-canvas)] px-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-[360px] rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--bg-surface)] shadow-[var(--shadow-md)] p-6 space-y-4"
      >
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-[9px] bg-[#18181b] text-white flex items-center justify-center shadow-[var(--shadow-sm)]">
            <TerminalSquare className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-[16px] font-semibold text-[var(--fg)]">豆沙包 Coding v2</h1>
            <p className="text-[12px] text-[var(--fg-muted)]">登录以进入工程工作台</p>
          </div>
        </div>

        <div className="space-y-3 pt-1">
          <div>
            <label className="block text-[12px] text-[var(--fg-muted)] mb-1">用户名</label>
            <input
              type="text"
              required
              autoFocus
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full px-3 py-2 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[13.5px] text-[var(--fg)] focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="block text-[12px] text-[var(--fg-muted)] mb-1">密码</label>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-3 py-2 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[13.5px] text-[var(--fg)] focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
        </div>

        {error && (
          <div className="text-[12px] text-[var(--danger)] bg-[var(--danger)]/10 px-3 py-2 rounded-[var(--radius-sm)]">
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={loading}
          className="w-full py-2.5 rounded-[var(--radius-sm)] bg-[var(--fg)] text-[var(--bg-surface)] text-[13.5px] font-medium hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
        >
          {loading && <Loader2 className="w-4 h-4 animate-spin" />}
          <span>登录</span>
        </button>
      </form>
    </div>
  );
};
