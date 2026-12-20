import { useEffect, useRef, useState } from "react";
import { Monitor } from "lucide-react";
import { useRdpConnect } from "@/hooks/use-rdp-connect";
import { validateRdpUsername, validateRdpPassword } from "@/lib/validation";
import { DEFAULT_PREFS, RDP_DOMAIN_MAX_LENGTH } from "@/lib/config";
import type { Desktop } from "@/lib/types";

interface ConnectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Target to connect to — an entitled desktop, or a desktop leased from a pool
   *  (only id + name are needed to mint the tunnel + label the dialog). */
  desktop: Pick<Desktop, "id" | "name"> | null;
  /** Called once the session has launched (sdl-freerdp window is opening).
   *  Carries the server session id so the parent can release the slot on
   *  disconnect. */
  onConnected: (sessionId?: string) => void;
}

/**
 * Collects the RDP credentials for an entitled desktop and hands off to
 * useRdpConnect (server-minted tunnel → sdl-freerdp). Credentials stay local —
 * only the RDP *username* is sent to the server (to mint the tunnel token); the
 * password goes straight to the local engine, never to the control plane.
 */
export function ConnectDialog({ open, onOpenChange, desktop, onConnected }: ConnectDialogProps) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [domain, setDomain] = useState("");
  const [fieldError, setFieldError] = useState("");
  const usernameRef = useRef<HTMLInputElement>(null);
  const rdpConnect = useRdpConnect();

  // Reset the form whenever the dialog opens or the target desktop changes.
  useEffect(() => {
    if (open) {
      setUsername("");
      setPassword("");
      setDomain("");
      setFieldError("");
      rdpConnect.reset();
      setTimeout(() => usernameRef.current?.focus(), 50);
    }
  }, [open, desktop?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open || !desktop) return null;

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
    if (domain.length > RDP_DOMAIN_MAX_LENGTH) {
      setFieldError("Domain is too long.");
      return;
    }

    rdpConnect.mutate(
      { desktopId: desktop!.id, username, password, domain, prefs: DEFAULT_PREFS },
      {
        onSuccess: (result) => {
          setPassword(""); // don't keep the secret in memory longer than needed
          onOpenChange(false);
          onConnected(result.serverSessionId);
        },
      }
    );
  }

  const isConnecting = rdpConnect.isPending;
  const errorMsg =
    fieldError ||
    (rdpConnect.isError ? String(rdpConnect.error?.message ?? "Connection failed") : "");
  const req = <span className="text-coral">*</span>;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-[oklch(0.12_0.04_254/0.55)] backdrop-blur-sm"
        onClick={() => !isConnecting && onOpenChange(false)}
      />

      {/* Dialog */}
      <div className="relative z-10 w-full max-w-md overflow-hidden rounded-2xl border border-border bg-card shadow-[var(--shadow-lg)]">
        <div className="flex items-center gap-3 border-b border-border px-6 py-5">
          <div className="grid h-11 w-11 place-items-center rounded-xl bg-gradient-to-br from-ocean to-aqua text-white shadow-[var(--shadow-buoy)]">
            <Monitor className="h-5 w-5" />
          </div>
          <div>
            <h3 className="font-display text-lg font-bold text-card-foreground">Connect to Desktop</h3>
            <p className="font-mono text-xs text-muted-foreground">{desktop.name}</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="px-6 py-5">
          <label className="mb-3.5 block">
            <span className="ark-label">Username {req}</span>
            <input
              ref={usernameRef}
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="e.g. admin or user@domain.com"
              disabled={isConnecting}
              className="ark-input mt-1.5"
            />
          </label>

          <label className="mb-3.5 block">
            <span className="ark-label">Password {req}</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter RDP password"
              disabled={isConnecting}
              className="ark-input mt-1.5"
            />
          </label>

          <label className="mb-4 block">
            <span className="ark-label">Domain</span>
            <input
              type="text"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="e.g. CORP (optional)"
              disabled={isConnecting}
              className="ark-input mt-1.5"
            />
          </label>

          {errorMsg && <p className="mb-3 text-sm font-medium text-danger">{errorMsg}</p>}

          <div className="flex items-center justify-end gap-3">
            <button
              type="button"
              className="ark-btn ark-btn--secondary"
              onClick={() => onOpenChange(false)}
              disabled={isConnecting}
            >
              Cancel
            </button>
            <button type="submit" disabled={isConnecting} className="ark-btn ark-btn--primary">
              {isConnecting && <span className="ark-spinner ark-spinner--sm" />}
              {isConnecting ? "Connecting…" : "Connect"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
