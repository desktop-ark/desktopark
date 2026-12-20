import { useEffect, useRef, useState } from "react";
import { useWindowsIdentity } from "@/hooks/use-windows-identity";
import { validateRdpUsername, validateRdpPassword } from "@/lib/validation";

/**
 * One-time Windows sign-in for the pool flow.
 *
 * Collects the account the user actually logs into their desktop with. That
 * account is the pool ENTITLEMENT identity (unrelated to the OAuth email that
 * authenticates API calls), so it has to be supplied before we can resolve which
 * pools this person may connect to.
 *
 * Entered once per app session: the username goes to the control plane to look
 * up entitlements, the password stays in memory and is replayed into the local
 * RDP engine at connect time, so picking a pool launches straight into the
 * session with no second prompt.
 *
 * No domain field, and there will not be one: the domain is a property of the POOL, not of the
 * person. It arrives with each lease, resolved from that pool's domain-join account — the only
 * domain its desktops can possibly authenticate against. Asking the user could only introduce a
 * wrong answer to a question the server already knows.
 */
export function DesktopSignIn() {
  const { signIn } = useWindowsIdentity();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [fieldError, setFieldError] = useState("");
  const usernameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setTimeout(() => usernameRef.current?.focus(), 50);
  }, []);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFieldError("");

    const u = validateRdpUsername(username);
    if (!u.valid) {
      setFieldError(u.error ?? "Invalid username");
      return;
    }
    const p = validateRdpPassword(password);
    if (!p.valid) {
      setFieldError(p.error ?? "Invalid password");
      return;
    }

    signIn({ username, password });
  }

  const req = <span className="text-coral">*</span>;

  return (
    <div className="ark-card mx-auto w-full max-w-md border border-border bg-card p-6 shadow-[var(--shadow-sm)]">
      <div className="mb-5">
        <h3 className="font-display text-lg font-bold text-card-foreground">
          Sign in to your desktop
        </h3>
        <p className="mt-1 text-xs text-muted-foreground">
          Your Windows account — we&apos;ll use it for every session this visit.
        </p>
      </div>

      <form onSubmit={handleSubmit}>
        <label className="mb-3.5 block">
          <span className="ark-label">Windows username {req}</span>
          <input
            ref={usernameRef}
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="e.g. jdoe"
            autoComplete="off"
            spellCheck={false}
            className="ark-input mt-1.5"
          />
        </label>

        <label className="mb-4 block">
          <span className="ark-label">Password {req}</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Your Windows password"
            autoComplete="off"
            className="ark-input mt-1.5"
          />
        </label>

        {fieldError && <p className="mb-3 text-sm font-medium text-danger">{fieldError}</p>}

        <button type="submit" className="ark-btn ark-btn--primary w-full">
          Continue
        </button>

        <p className="mt-4 text-center text-xs text-muted-foreground">
          Your password stays on this device and is never sent to DesktopArk.
        </p>
      </form>
    </div>
  );
}
