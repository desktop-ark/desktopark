"use client";

import { useState } from "react";
import { signIn } from "next-auth/react";
import { validateLocalUsername, validateLocalLoginPassword } from "@/lib/validation";
import { LOCAL_LOGIN_LIMITS } from "@/lib/local-login-limits";

// Local username/password sign-in (NextAuth Credentials provider "local").
// INTERNAL ADMIN ACCOUNTS ONLY. The server does all real checks (rate limits,
// lockout, scrypt, audit) in lib/local-login.ts; this form only pre-validates
// shape. Every failure shows the SAME generic message — no hint whether the
// username exists.

const GENERIC_ERROR = "We couldn't sign you in. Check your details and try again.";
const DEFAULT_DESTINATION = "/dashboard/desktops";

/** Same-origin relative paths only — never follow an absolute/protocol-relative URL. */
function safeDestination(callbackUrl: string): string {
  if (!callbackUrl.startsWith("/") || callbackUrl.startsWith("//") || callbackUrl.startsWith("/\\")) {
    return DEFAULT_DESTINATION;
  }
  return callbackUrl;
}

export function LocalLoginForm({ callbackUrl }: { callbackUrl: string }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanUser = username.trim().toLowerCase();
    if (!validateLocalUsername(cleanUser).valid || !validateLocalLoginPassword(password).valid) {
      setError(GENERIC_ERROR);
      return;
    }
    setPending(true);
    try {
      const res = await signIn("local", { username: cleanUser, password, redirect: false });
      if (!res || res.error) {
        setError(GENERIC_ERROR);
        setPassword("");
        return;
      }
      // Full navigation so the new session cookie is picked up everywhere
      // (and middleware routes to MFA if the workspace requires it).
      window.location.href = safeDestination(callbackUrl);
    } catch {
      setError(GENERIC_ERROR);
    } finally {
      setPending(false);
    }
  };

  const inputClass =
    "w-full rounded-lg border border-slate-200 dark:border-white/15 bg-white dark:bg-white/5 px-3 py-2.5 text-sm text-navy dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-teal/50";

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <input
        type="text"
        autoComplete="username"
        placeholder="Username"
        value={username}
        maxLength={LOCAL_LOGIN_LIMITS.usernameMaxLength}
        onChange={(e) => setUsername(e.target.value)}
        className={inputClass}
        disabled={pending}
      />
      <input
        type="password"
        autoComplete="current-password"
        placeholder="Password"
        value={password}
        maxLength={LOCAL_LOGIN_LIMITS.passwordMaxLength}
        onChange={(e) => setPassword(e.target.value)}
        className={inputClass}
        disabled={pending}
      />
      {error && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <button
        type="submit"
        className="w-full rounded-lg bg-teal py-3 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
        disabled={pending}
      >
        {pending ? "Signing in..." : "Sign in"}
      </button>
    </form>
  );
}
