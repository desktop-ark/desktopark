import { useCallback, useEffect, useRef, useState } from "react";
import { CONNECTION_POLL_INTERVAL_MS } from "@/lib/config";
import { disconnect as disconnectSession, isConnected } from "@/lib/tauri";
import { apiMutate } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { useWindowsIdentity } from "@/hooks/use-windows-identity";
import { LoginScreen } from "@/components/login-screen";
import { QuickConnect } from "@/components/quick-connect";
import { WorkspaceSwitcher } from "@/components/workspace-switcher";

function App() {
  const auth = useAuth();
  const { signOut: clearWindowsIdentity } = useWindowsIdentity();
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // Server-side session id for the CURRENT tunnel (undefined for Direct-LAN, which
  // has no server row). Held in a ref so the poll loop + disconnect handler always
  // read the latest without re-subscribing the interval.
  const sessionIdRef = useRef<string | null>(null);

  // Best-effort: tell the control plane the tunnel is over so it frees the
  // concurrency slot IMMEDIATELY, rather than waiting on the relay's fire-and-forget
  // close event (which never reaches a dev web origin, so the row would linger).
  // Idempotent: clears the ref so a later poll/disconnect can't double-release.
  const releaseServerSession = useCallback(async () => {
    const sid = sessionIdRef.current;
    sessionIdRef.current = null;
    if (!sid) return; // Direct-LAN session — no server row to release.
    try {
      await apiMutate("/api/tunnel/disconnect", "POST", { sessionId: sid });
    } catch (e) {
      // Never mask the disconnect UX on a release failure — the relay/expiry
      // backstop still reaps it; we just lose the fast path.
      console.warn("[disconnect] server session release failed:", String(e));
    }
  }, []);

  // While connected, poll the backend so closing the native session window
  // flips us back to the desktop list (mirrors the egui launcher's try_wait).
  useEffect(() => {
    if (!connected) return;
    const id = setInterval(async () => {
      try {
        if (!(await isConnected())) {
          setConnected(false);
          setStatus("Session ended.");
          void releaseServerSession();
        }
      } catch {
        /* transient poll failure — ignore */
      }
    }, CONNECTION_POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [connected, releaseServerSession]);

  const handleDisconnect = useCallback(async () => {
    try {
      await disconnectSession();
    } catch (e) {
      console.error("[disconnect] failed:", String(e));
    }
    void releaseServerSession();
    setConnected(false);
    setStatus("Disconnected.");
  }, [releaseServerSession]);

  const handleConnected = useCallback((sessionId?: string) => {
    sessionIdRef.current = sessionId ?? null;
    setStatus(null);
    setConnected(true);
  }, []);

  // Signing out of DesktopArk also drops the Windows credentials held in memory
  // for the pool flow — one sign-out button, both identities cleared.
  const handleSignOut = useCallback(async () => {
    clearWindowsIdentity();
    await auth.logout();
  }, [auth, clearWindowsIdentity]);

  // ── Auth gate ──────────────────────────────────────────────────────────────
  if (auth.isLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <span className="ark-spinner" />
      </div>
    );
  }
  if (!auth.isAuthenticated) {
    return (
      <LoginScreen
        onLogin={auth.login}
        serverUrl={auth.apiUrl}
        isAuthenticating={auth.isAuthenticating}
        error={auth.error}
      />
    );
  }

  // ── Authenticated shell ─────────────────────────────────────────────────────
  return (
    <div className="relative min-h-screen overflow-y-auto bg-background px-6 py-9">
      {/* soft ocean glow backdrop */}
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(60%_45%_at_50%_-8%,var(--primary-soft),transparent)]" />

      <div className="relative mx-auto w-full max-w-3xl">
        {/* Header — logo + wordmark + signed-in user */}
        <div className="mb-7 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <img src="/logoNoBak.png" alt="DesktopArk" className="h-12 w-12" />
            <div>
              <h1 className="font-display text-2xl font-bold tracking-tight text-foreground">
                Desktop<span className="text-ocean">Ark</span>
              </h1>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <WorkspaceSwitcher />
            {auth.user?.email && (
              <span className="text-xs text-muted-foreground">{auth.user.email}</span>
            )}
            <button type="button" className="ark-btn ark-btn--secondary" onClick={handleSignOut}>
              Sign out
            </button>
          </div>
        </div>

        {status && <p className="mb-4 text-sm text-muted-foreground">{status}</p>}

        {connected ? (
          <div className="ark-card mx-auto max-w-md border border-border bg-card p-6 shadow-[var(--shadow-sm)]">
            <p className="font-display text-lg font-bold text-foreground">Connected</p>
            <p className="mt-1 text-sm text-muted-foreground">
              The remote desktop window is open. Closing it ends the session.
            </p>
            <button
              type="button"
              className="ark-btn ark-btn--secondary mt-5 w-full"
              onClick={handleDisconnect}
            >
              Disconnect
            </button>
          </div>
        ) : (
          // Direct/Relay manual IP session or pick an entitled pool — chosen by
          // the single mode selector inside QuickConnect (the old top tab bar).
          <QuickConnect onConnected={handleConnected} />
        )}
      </div>
    </div>
  );
}

export default App;
