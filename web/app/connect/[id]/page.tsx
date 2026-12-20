"use client";

import { useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import nextDynamic from "next/dynamic";
import { Monitor, Loader2, AlertCircle, X } from "lucide-react";
import {
  CONNECT_HANDOFF_CREDS,
  CONNECT_HANDOFF_READY,
  type ConnectCreds,
} from "@/lib/connect-handoff";

const RemoteDesktop = nextDynamic(() => import("./remote-desktop"), { ssr: false });
const WasmDesktop = nextDynamic(() => import("./wasm-desktop"), { ssr: false });
// BENCHED 2026-07-27 — noVNC + IronRDP browser clients. See the BENCHED headers
// in ./vnc-desktop.tsx and ./ironrdp-desktop.tsx for why and how to revive.
// const VncDesktop = nextDynamic(() => import("./vnc-desktop"), { ssr: false });
// const IronRdpDesktop = nextDynamic(() => import("./ironrdp-desktop"), { ssr: false });

// Reads useSearchParams + useSession — always client/dynamic. Force-dynamic so
// the build never tries to prerender it (would trip the useSearchParams bailout).
export const dynamic = "force-dynamic";

// This tab no longer collects credentials — the dashboard <ConnectDialog> does,
// then hands them here in-memory (see lib/connect-handoff.ts). We wait for that
// handoff, connect, then render the full-viewport canvas.
type ViewState = "waiting" | "connecting" | "connected" | "error" | "blocked";

/** Close this tab, or navigate back if it was opened in the same tab. */
function closeTab() {
  window.close();
  setTimeout(() => {
    window.location.href = "/dashboard/desktops";
  }, 300);
}

export default function ConnectPage() {
  const { id } = useParams<{ id: string }>();
  // ?pool=<poolId> (set by the pool launcher) lets us release the lease on
  // disconnect so the desktop returns to the pool immediately. ?handoff=1 marks
  // that credentials are arriving via postMessage from the opener tab.
  const searchParams = useSearchParams();
  const poolId = searchParams.get("pool");
  const isHandoff = searchParams.get("handoff") === "1";
  const { status } = useSession({ required: true });

  const [state, setState] = useState<ViewState>(isHandoff ? "waiting" : "blocked");
  const [wsUrl, setWsUrl] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  // BENCHED 2026-07-27: "novnc" and "ironrdp" removed — only the two live
  // server-side decode paths remain (guacd, and the FreeRDP→WASM RemoteFX bridge).
  const [connectionMode, setConnectionMode] = useState<"guac" | "wasm">("guac");
  // Credentials received from the dialog are held in `credsRef` only (below) —
  // Try Again is the sole consumer, and nothing renders from them. Keeping them
  // out of state avoids a re-render that would carry a password into the
  // component's render output for no reason.

  const connectingRef = useRef(false);
  const credsRef = useRef<ConnectCreds | null>(null);
  // Teardown fires from two places (Disconnect button, and the beforeunload beacon
  // that the button's own closeTab() then triggers). Latch it so the pair doesn't
  // send every teardown request twice — the second one always found the session
  // already ended (rows=0) and was pure noise.
  const tornDownRef = useRef(false);

  // Release the pool lease (best-effort). `keepalive` lets it survive tab close.
  // No-op for direct per-desktop connects (no ?pool). Broker reclaims on TTL if
  // this never lands, so a failure here is never fatal.
  function releaseLease(keepalive = false) {
    if (!poolId) return;
    try {
      void fetch(`/api/pools/${encodeURIComponent(poolId)}/lease`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        // The Windows account is the lease-holder identity, so the server needs it to know
        // whose reservation this is. Without it the release is refused and the lease simply
        // lapses on its own — the safe direction.
        body: JSON.stringify({ desktopId: id, username: credsRef.current?.rdpUsername ?? "" }),
        keepalive,
      });
    } catch {
      // Best-effort — reclaim backstops it.
    }
  }

  function handleClose() {
    if (tornDownRef.current) return;
    tornDownRef.current = true;
    releaseLease(true);
    closeTab();
  }

  async function handleConnect(c: ConnectCreds) {
    if (connectingRef.current) return;
    connectingRef.current = true;
    credsRef.current = c;
    setState("connecting");

    try {
      // RDP rendering: server-side (guacd) by default, or the FreeRDP→WASM
      // RemoteFX bridge when the user picked it.
      // BENCHED 2026-07-27: the "client" (IronRDP) decode mode and the VNC
      // protocol path are gone — the API rejects both now. See the BENCHED
      // headers in ./ironrdp-desktop.tsx and ./vnc-desktop.tsx.
      const rdpMode = c.decodeMode === "wasm" ? "wasm" : "guac";
      const body: Record<string, unknown> = {
        mode: rdpMode,
        protocol: "rdp",
        rdpUsername: c.rdpUsername.trim(),
        rdpPassword: c.rdpPassword,
        rdpDomain: c.rdpDomain?.trim() || undefined,
        quality: c.quality,
        network: c.network, // WASM bridge → FreeRDP /network:
      };

      const res = await fetch(`/api/desktops/${id}/rdp-info`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setErrorMessage(data.error ?? `Connection failed (${res.status})`);
        setState("error");
        connectingRef.current = false;
        return;
      }

      const data = await res.json();
      setSessionId(data.sessionId);
      setWsUrl(data.wsUrl ?? data.tunnelUrl);
      setToken(data.token);
      setConnectionMode(rdpMode === "wasm" ? "wasm" : "guac");
      setState("connected");
    } catch {
      setErrorMessage("Network error — could not reach the server.");
      setState("error");
      connectingRef.current = false;
    }
  }

  // Handoff receiver: the opener tab posts credentials; validate origin + that
  // they came from OUR opener, then connect. We ping READY first so the opener
  // knows we're listening. Runs once on mount.
  useEffect(() => {
    if (!isHandoff) return;

    function onMessage(e: MessageEvent) {
      if (e.origin !== window.location.origin) return;
      if (e.source !== window.opener) return;
      const data = e.data as { type?: string; creds?: ConnectCreds } | null;
      if (!data || data.type !== CONNECT_HANDOFF_CREDS || !data.creds) return;
      if (connectingRef.current) return; // accept the handoff exactly once
      handleConnect(data.creds);
    }

    window.addEventListener("message", onMessage);

    if (window.opener) {
      window.opener.postMessage(
        { type: CONNECT_HANDOFF_READY, desktopId: id },
        window.location.origin
      );
    } else {
      // Opened directly (bookmark / lost opener) — there's nothing to hand off.
      setState("blocked");
    }

    return () => window.removeEventListener("message", onMessage);
    // handleConnect closes over stable `id`; intentionally run once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isHandoff, id]);

  // Cleanup on tab close / navigation. Skipped entirely if the user already hit
  // Disconnect — that path sent both requests and then closed the tab, so without
  // the latch this beacon repeated them against an already-ended session.
  useEffect(() => {
    function handleBeforeUnload() {
      if (tornDownRef.current) return;
      tornDownRef.current = true;
      if (sessionId) {
        const payload = JSON.stringify({ sessionId });
        navigator.sendBeacon(
          `/api/desktops/${id}/tunnel-disconnect`,
          new Blob([payload], { type: "application/json" })
        );
      }
      releaseLease(true);
    }

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, id, poolId]);

  const handleDisconnect = async () => {
    if (tornDownRef.current) return;
    tornDownRef.current = true;
    if (sessionId) {
      try {
        await fetch(`/api/desktops/${id}/tunnel-disconnect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId }),
        });
      } catch {
        // Best-effort disconnect
      }
    }
    releaseLease(true);
    closeTab();
  };

  // Retry with the same credentials — good for transient network errors. A wrong
  // password means relaunching from the dashboard (this tab has no form).
  const handleRetry = () => {
    connectingRef.current = false;
    setErrorMessage("");
    if (credsRef.current) {
      handleConnect(credsRef.current);
    } else {
      setState("blocked");
    }
  };

  const handleRemoteError = (message: string) => {
    setErrorMessage(message);
    setState("error");
  };

  // Auth still loading and we haven't started connecting — hold with a spinner.
  if (status === "loading" && (state === "waiting" || state === "blocked")) {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background">
        <Loader2 className="h-6 w-6 animate-spin text-teal" />
      </div>
    );
  }

  // Waiting for the credentials handoff from the dashboard dialog.
  if (state === "waiting") {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="h-8 w-8 animate-spin text-teal" />
          <p className="text-sm text-muted-foreground">Preparing session…</p>
        </div>
      </div>
    );
  }

  // Opened directly without a handoff — point the user back to the dashboard.
  if (state === "blocked") {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background">
        <div className="mx-4 w-full max-w-md rounded-xl border border-border bg-card p-6 text-center shadow-lg">
          <div className="mx-auto mb-4 w-fit rounded-full bg-teal/10 p-3">
            <Monitor className="h-6 w-6 text-teal" />
          </div>
          <h2 className="text-lg font-semibold text-card-foreground">Start from your desktops</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Open a desktop from the dashboard to launch a session.
          </p>
          <a
            href="/dashboard/desktops"
            className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal/90"
          >
            Go to Desktops
          </a>
        </div>
      </div>
    );
  }

  // Connecting
  if (state === "connecting") {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="h-8 w-8 animate-spin text-teal" />
          <p className="text-sm text-muted-foreground">Connecting to desktop...</p>
        </div>
      </div>
    );
  }

  // Error
  if (state === "error") {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background">
        <div className="mx-4 w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg">
          <div className="mb-4 flex items-center gap-3">
            <div className="rounded-full bg-red-100 p-2 dark:bg-red-500/10">
              <AlertCircle className="h-5 w-5 text-red-500" />
            </div>
            <h2 className="text-lg font-semibold text-card-foreground">Connection Failed</h2>
          </div>
          <p className="mb-6 text-sm text-muted-foreground">{errorMessage}</p>
          <div className="flex items-center justify-between">
            <button
              onClick={handleClose}
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted"
            >
              <X className="h-3.5 w-3.5" /> Close
            </button>
            <button
              onClick={handleRetry}
              className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal/90"
            >
              Try Again
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Connected — full-viewport canvas, nothing else
  return (
    <div className="flex h-screen w-full flex-col bg-black">
      {/* No top bar: its only control was Disconnect, and closing the tab does the same
          (the beforeunload beacon / relay close event ends the session + lease). */}

      {/* BENCHED 2026-07-27: the <VncDesktop> and <IronRdpDesktop> branches that
          used to live here are gone with their components — see the BENCHED
          headers in ./vnc-desktop.tsx and ./ironrdp-desktop.tsx. */}
      {wsUrl && token && connectionMode === "guac" && (
        <RemoteDesktop wsUrl={wsUrl} token={token} onDisconnect={handleDisconnect} onError={handleRemoteError} />
      )}
      {wsUrl && token && connectionMode === "wasm" && (
        <WasmDesktop wsUrl={wsUrl} token={token} onDisconnect={handleDisconnect} onError={handleRemoteError} />
      )}
    </div>
  );
}
