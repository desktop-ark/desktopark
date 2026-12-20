"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { useSession } from "next-auth/react";
import dynamic from "next/dynamic";
import { AlertCircle, X } from "lucide-react";
import { type WasmTier, type RdpNetworkType } from "@/lib/tunnel-limits";
import { SavedProfilesPanel, type SavedMachine } from "@/app/components/saved-profiles-panel";
import { ConnectForm } from "@/app/components/connect-form";
import {
  CONNECT_HANDOFF_CREDS,
  CONNECT_HANDOFF_READY,
  type ConnectCreds,
} from "@/lib/connect-handoff";

const RemoteDesktop = dynamic(() => import("../[id]/remote-desktop"), { ssr: false });
const WasmDesktop = dynamic(() => import("../[id]/wasm-desktop"), { ssr: false });
// BENCHED 2026-07-27 — noVNC + IronRDP browser clients. See the BENCHED headers
// in ../[id]/vnc-desktop.tsx and ../[id]/ironrdp-desktop.tsx for why and how to revive.
// const VncDesktop = dynamic(() => import("../[id]/vnc-desktop"), { ssr: false });
// const IronRdpDesktop = dynamic(() => import("../[id]/ironrdp-desktop"), { ssr: false });

// "waiting" = handoff mode, holding for the dashboard dialog to post credentials.
type ViewState = "waiting" | "credentials" | "connecting" | "connected" | "error";
// "vnc" stays in the union for saved-profile compatibility only — it is never
// selectable now (BENCHED 2026-07-27) and loadMachine coerces it to "rdp".
type Protocol = "rdp" | "vnc";

function closeTab() {
  window.close();
  setTimeout(() => {
    window.location.href = "/dashboard/desktops";
  }, 300);
}

export default function QuickConnectPage() {
  const { status } = useSession({ required: true });

  const [state, setState] = useState<ViewState>("credentials");
  const [wsUrl, setWsUrl] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  // BENCHED 2026-07-27: "novnc" and "ironrdp" dropped — only the two live
  // server-side decode paths remain (guacd, and the FreeRDP→WASM RemoteFX bridge).
  const [connectionMode, setConnectionMode] = useState<"guac" | "wasm">("wasm"); // default WASM (RemoteFX)
  // The token is minted before credentials are verified, so the canvas mounts
  // and only *then* the remote may reject a bad password. Keep a "Connecting…"
  // overlay until the child reports a live session, so the canvas never flashes.
  const [remoteReady, setRemoteReady] = useState(false);

  // BENCHED 2026-07-27: VNC is no longer reachable, so RDP is the only default.
  const [protocol, setProtocol] = useState<Protocol>("rdp");
  const [host, setHost] = useState("");
  const [rdpUsername, setRdpUsername] = useState("");
  const [rdpPassword, setRdpPassword] = useState("");
  const [rdpDomain, setRdpDomain] = useState("");
  // RDP rendering: server-side (guacd, default) vs client-side (IronRDP WASM).
  const [decodeMode, setDecodeMode] = useState<"server" | "client" | "wasm">("server");
  // WASM tier: fixed 1920x1080; the tier trades desktop polish (wallpaper/animations)
  // for performance via RDP flags. Default = highest polish.
  const [quality, setQuality] = useState<WasmTier>("quality");
  const [network, setNetwork] = useState<RdpNetworkType>("lan");
  // `enableProgressive` only ever fed the benched IronRDP canvas, but it is still
  // persisted on savedMachines — keep the round-trip intact so reviving IronRDP
  // doesn't find every stored profile stripped of the setting.
  const [enableProgressive, setEnableProgressive] = useState(false);
  // BENCHED 2026-07-27: `rdpPort` state removed with the IronRDP canvas (it was
  // the only consumer — the guacd and WASM paths get their port from the token).
  const [vncUsername, setVncUsername] = useState("");
  const [vncPassword, setVncPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const connectingRef = useRef(false);
  // True once we've pre-filled from ?host= — so the saved-machine auto-restore
  // below doesn't clobber a host handed in via the URL (e.g. Connect from the
  // desktops list). Set synchronously on mount, before the async prefs load lands.
  const prefilledRef = useRef(false);
  // Last creds used (handoff mode) — lets "Try Again" reconnect without a form.
  const handoffCredsRef = useRef<ConnectCreds | null>(null);

  // Query-driven boot: figure out handoff vs. standalone-form BEFORE first paint
  // so the credentials form never flashes on a handoff (dialog-driven) launch.
  const [booted, setBooted] = useState(false);
  const [isHandoff, setIsHandoff] = useState(false);

  // Pre-fill host/protocol from the query string (?host=<ip>&protocol=rdp|vnc) and
  // detect handoff mode (?handoff=1). Read from window (not useSearchParams) to
  // avoid a Suspense/CSR-bailout at build and any hydration mismatch — this is a
  // client-only page anyway.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const h = params.get("host");
    if (h) {
      prefilledRef.current = true;
      setHost(h);
      // BENCHED 2026-07-27: ?protocol=vnc is accepted but coerced to RDP —
      // an old bookmark/deep-link must not strand the form on a dead protocol.
      const p = params.get("protocol");
      if (p === "rdp" || p === "vnc") setProtocol("rdp");
    }
    if (params.get("handoff") === "1") {
      setIsHandoff(true);
      setState("waiting"); // wait for the dialog's credential handoff
    }
    setBooted(true);
  }, []);

  // Handoff receiver: the dashboard ConnectDialog opened us and will post the
  // credentials in-memory (origin-locked, from our opener). We ping READY so it
  // knows we're listening, then connect with whatever it sends. Creds never touch
  // the URL. Mirrors the /connect/[id] handoff, but connects to the raw host.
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
        { type: CONNECT_HANDOFF_READY, desktopId: "raw" },
        window.location.origin
      );
    } else {
      setErrorMessage("Opened without a session handoff — start from your desktops.");
      setState("error");
    }
    return () => window.removeEventListener("message", onMessage);
    // handleConnect closes over the prefilled host; engage once handoff is on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isHandoff]);

  // Saved machines (DB-backed)
  const [machines, setMachines] = useState<SavedMachine[]>([]);
  const [selectedMachineId, setSelectedMachineId] = useState<string>("");
  const [aliasInput, setAliasInput] = useState("");
  const [loadingPrefs, setLoadingPrefs] = useState(true);

  // Fetch saved machines from DB
  useEffect(() => {
    async function fetchPrefs() {
      try {
        const res = await fetch("/api/user/preferences");
        if (!res.ok) {
          console.error(`[QuickConnect] Failed to load preferences: ${res.status}`);
          setLoadingPrefs(false);
          return;
        }
        const data = await res.json();
        const saved = data.preferences?.savedMachines;
        const lastId = data.preferences?.lastMachineId;
        if (Array.isArray(saved)) {
          console.log(`[QuickConnect] Loaded ${saved.length} saved machine(s)`);
          setMachines(saved);
          // Auto-restore the last-used machine so the form is pre-filled
          // (protocol/relay/host/username/domain). Password is never stored.
          // Falls back to the most-recently-saved machine when no pointer exists.
          const last =
            (typeof lastId === "string" && saved.find((m: SavedMachine) => m.id === lastId)) ||
            saved[saved.length - 1];
          // Don't override a host explicitly passed via ?host= (Connect deep-link).
          if (last && !prefilledRef.current) loadMachine(last);
        }
      } catch (err) {
        console.error(`[QuickConnect] Error loading preferences: ${String(err)}`);
      } finally {
        setLoadingPrefs(false);
      }
    }
    if (status === "authenticated") fetchPrefs();
  }, [status]);

  // Persist machines to DB
  const persistMachines = useCallback(async (updated: SavedMachine[], lastMachineId?: string) => {
    try {
      const payload: Record<string, unknown> = { savedMachines: updated };
      if (lastMachineId) payload.lastMachineId = lastMachineId;
      const res = await fetch("/api/user/preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        console.error(`[QuickConnect] Failed to save machines: ${res.status}`);
      } else {
        console.log(`[QuickConnect] Saved ${updated.length} machine(s)`);
      }
    } catch (err) {
      console.error(`[QuickConnect] Error saving machines: ${String(err)}`);
    }
  }, []);

  function loadMachine(machine: SavedMachine) {
    // BENCHED 2026-07-27: profiles saved before VNC / client-side RDP were
    // benched still carry those values in the preferences JSONB. Coerce them to
    // the live equivalents so a stale profile can't strand the form on a dead
    // protocol or decode mode. The stored row is left untouched until the user
    // re-saves, so reviving either feature restores their old choice.
    setProtocol(machine.protocol === "vnc" ? "rdp" : machine.protocol);
    setHost(machine.host ?? "");
    setVncUsername(machine.vncUsername);
    setRdpUsername(machine.rdpUsername);
    setRdpDomain(machine.rdpDomain);
    // Older profiles predate these fields — fall back to the form defaults.
    setDecodeMode(machine.decodeMode === "client" ? "server" : machine.decodeMode ?? "server");
    setEnableProgressive(machine.enableProgressive ?? false);
    setSelectedMachineId(machine.id);
    setAliasInput(machine.alias);
  }

  function handleDeleteMachine(id: string) {
    const updated = machines.filter((m) => m.id !== id);
    setMachines(updated);
    persistMachines(updated);
    if (selectedMachineId === id) setSelectedMachineId("");
  }

  // Clear the form to start a fresh profile (deselects any loaded machine).
  function handleNewProfile() {
    setSelectedMachineId("");
    setAliasInput("");
    setHost("");
    setRdpUsername("");
    setRdpDomain("");
    setRdpPassword("");
    setVncUsername("");
    setVncPassword("");
    setDecodeMode("server");
    setEnableProgressive(false);
  }

  // Explicitly save the current form as a profile WITHOUT connecting.
  // Reuses the same upsert path as connect-time auto-save.
  function handleSaveCurrent() {
    if (!host.trim()) return;
    const { updated, activeId } = autoSaveMachine();
    persistMachines(updated, activeId);
  }

  // Auto-save: upsert current machine into saved list.
  // Returns the updated list + the active machine's id (for last-used restore).
  function autoSaveMachine(): { updated: SavedMachine[]; activeId: string } {
    const hostVal = host.trim();
    if (!hostVal) return { updated: machines, activeId: selectedMachineId };

    const alias = aliasInput.trim() || hostVal;

    // Fields persisted on every profile (everything except id + password).
    const fields = {
      alias,
      protocol,
      host: hostVal,
      vncUsername: vncUsername.trim(),
      rdpUsername: rdpUsername.trim(),
      rdpDomain: rdpDomain.trim(),
      decodeMode,
      enableProgressive,
    };

    // If we have a selected machine, update it
    if (selectedMachineId) {
      const updated = machines.map((m) =>
        m.id === selectedMachineId ? { ...m, ...fields } : m
      );
      setMachines(updated);
      return { updated, activeId: selectedMachineId };
    }

    // Check if same host+protocol already exists
    const existing = machines.find((m) => m.host === hostVal && m.protocol === protocol);
    if (existing) {
      const updated = machines.map((m) =>
        m.id === existing.id ? { ...m, ...fields } : m
      );
      setMachines(updated);
      setSelectedMachineId(existing.id);
      return { updated, activeId: existing.id };
    }

    // Create new entry
    const newMachine: SavedMachine = {
      id: crypto.randomUUID(),
      ...fields,
    };
    const updated = [...machines, newMachine];
    setMachines(updated);
    setSelectedMachineId(newMachine.id);
    return { updated, activeId: newMachine.id };
  }

  async function handleConnect(override?: ConnectCreds) {
    if (connectingRef.current) return;
    connectingRef.current = true;
    handoffCredsRef.current = override ?? null;
    setRemoteReady(false);
    setState("connecting");

    // Handoff (dialog) creds win over form state. Use them directly for the mint
    // body (dodges the setState async race) AND mirror the ones the client-side
    // canvases read (VNC/IronRDP auth in-browser) into state. decodeMode/quality
    // only steer the mint body, so they stay local — no state write needed.
    // BENCHED 2026-07-27: VNC and client-side (IronRDP) decode are rejected by
    // the API now, so pin both to their live equivalents rather than sending a
    // request we know will 400 — a stale saved profile or an old handoff payload
    // should degrade to server-side RDP, not fail the connect.
    const p: Protocol = "rdp";
    const dmRaw = override?.decodeMode ?? decodeMode;
    const dm = dmRaw === "client" ? "server" : dmRaw;
    const q = override?.quality ?? quality;
    const net = override?.network ?? network;
    const rUser = (override?.rdpUsername ?? rdpUsername).trim();
    const rPass = override?.rdpPassword ?? rdpPassword;
    const rDom = (override?.rdpDomain ?? rdpDomain ?? "").trim();
    const vUser = (override?.vncUsername ?? vncUsername).trim();
    const vPass = override?.vncPassword ?? vncPassword;

    if (override) {
      setProtocol(p);
      setNetwork(net);
      setRdpUsername(rUser);
      setRdpPassword(rPass);
      setRdpDomain(rDom);
      setVncUsername(vUser);
      setVncPassword(vPass);
    } else {
      // Auto-save on connect + remember this as the last-used machine (form path only)
      const { updated: updatedMachines, activeId } = autoSaveMachine();
      persistMachines(updatedMachines, activeId);
    }

    try {
      const body: Record<string, unknown> = {
        host: host.trim(),
        protocol: p,
      };

      // BENCHED 2026-07-27: the VNC branch (body.vncUsername/vncPassword) and the
      // `dm === "client"` → body.mode = "ironrdp" line lived here. Both are
      // rejected by /api/test-tunnel now.
      body.rdpUsername = rUser;
      body.rdpPassword = rPass;
      body.rdpDomain = rDom || undefined;
      body.network = net; // WASM bridge → FreeRDP /network: (ignored by other modes)
      // WASM-bridge → native FreeRDP on the DMZ forwards RemoteFX tiles for
      // in-browser WASM decode (creds carried in the guac-style JWE).
      if (dm === "wasm") { body.mode = "wasm"; body.quality = q; }

      const res = await fetch("/api/test-tunnel", {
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
      setWsUrl(data.wsUrl);
      setToken(data.token);
      setConnectionMode(data.mode === "wasm" ? "wasm" : "guac");
      // WASM bridge streams a keyframe immediately on connect — no handshake overlay.
      if (data.mode === "wasm") setRemoteReady(true);
      setState("connected");
    } catch {
      setErrorMessage("Network error — could not reach the server.");
      setState("error");
      connectingRef.current = false;
    }
  }

  const handleDisconnect = () => closeTab();
  const handleRetry = () => {
    connectingRef.current = false;
    setErrorMessage("");
    setRemoteReady(false);
    // Handoff has no form to fall back to — reconnect with the same creds.
    if (isHandoff) {
      if (handoffCredsRef.current) handleConnect(handoffCredsRef.current);
      else setState("waiting");
    } else {
      setState("credentials");
    }
  };
  const handleRemoteError = (msg: string) => { connectingRef.current = false; setErrorMessage(msg); setState("error"); };
  const handleRemoteReady = () => setRemoteReady(true);

  // BENCHED 2026-07-27: the VNC arm (host + vncPassword) is gone — RDP is the
  // only reachable protocol, so the RDP requirements are the only gate.
  const canSubmit = host.trim() && rdpUsername.trim() && rdpPassword;

  // Hold until we've read the query (handoff vs form) so the form never flashes on
  // a dialog-driven launch; also cover auth/prefs loading on the standalone form.
  if (!booted || ((status === "loading" || loadingPrefs) && state === "credentials")) {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background">
        <span className="ark-spinner" />
      </div>
    );
  }

  // Handoff mode: waiting for the dashboard dialog to post credentials.
  if (state === "waiting") {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <span className="ark-spinner ark-spinner--lg" />
          <p className="text-sm text-muted-foreground">Preparing session…</p>
        </div>
      </div>
    );
  }

  if (state === "credentials") {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background p-4">
        <div className="flex w-full max-w-3xl flex-col gap-4 md:flex-row md:items-stretch">
          {/* The ONE connect form — shared with the dashboard ConnectDialog */}
          <ConnectForm
            eyebrow="Set sail"
            title="Quick Connect"
            protocol={protocol}
            onProtocol={setProtocol}
            showHostName
            alias={aliasInput}
            onAlias={setAliasInput}
            host={host}
            onHost={setHost}
            decodeMode={decodeMode}
            onDecodeMode={setDecodeMode}
            wasmTier={quality}
            onWasmTier={setQuality}
            showNetwork
            network={network}
            onNetwork={setNetwork}
            // BENCHED 2026-07-27: `showProgressive` dropped — the EGFX picker it
            // gated only applied to the benched client-side (IronRDP) mode. The
            // value is still wired through so savedMachines round-trips it.
            enableProgressive={enableProgressive}
            onProgressive={setEnableProgressive}
            rdpUsername={rdpUsername}
            onRdpUsername={setRdpUsername}
            rdpPassword={rdpPassword}
            onRdpPassword={setRdpPassword}
            showDomain
            rdpDomain={rdpDomain}
            onRdpDomain={setRdpDomain}
            vncUsername={vncUsername}
            onVncUsername={setVncUsername}
            vncPassword={vncPassword}
            onVncPassword={setVncPassword}
            showPassword={showPassword}
            onTogglePassword={() => setShowPassword(!showPassword)}
            canSubmit={!!canSubmit}
            submitLabel="Connect"
            onSubmit={handleConnect}
            onCancel={closeTab}
          />

          {/* Saved profiles side panel — shared with the dashboard ConnectDialog */}
          <SavedProfilesPanel
            machines={machines}
            selectedId={selectedMachineId}
            onLoad={loadMachine}
            onDelete={handleDeleteMachine}
            onNew={handleNewProfile}
            onSave={handleSaveCurrent}
            canSave={!!host.trim()}
            saveLabel={selectedMachineId ? "Update profile" : "Save profile"}
          />
        </div>
      </div>
    );
  }

  if (state === "connecting") {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <span className="ark-spinner ark-spinner--lg" />
          <p className="text-sm text-muted-foreground">Connecting to {host} ({protocol.toUpperCase()})…</p>
        </div>
      </div>
    );
  }

  if (state === "error") {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-background p-4">
        <div className="ark-card w-full max-w-md border border-border bg-card p-6 shadow-[var(--shadow-lg)]">
          <div className="mb-4 flex items-center gap-3">
            <div className="grid h-11 w-11 place-items-center rounded-xl bg-destructive/10">
              <AlertCircle className="h-5 w-5 text-destructive" />
            </div>
            <h2 className="font-display text-lg font-bold text-card-foreground">Connection Failed</h2>
          </div>
          <p className="mb-6 text-sm text-muted-foreground">{errorMessage}</p>
          <div className="flex items-center justify-between">
            <button onClick={closeTab} className="ark-btn ark-btn--ghost ark-btn--sm">
              <X className="h-3.5 w-3.5" /> Close
            </button>
            <button onClick={handleRetry} className="ark-btn ark-btn--primary ark-btn--sm">
              Try Again
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-screen w-full flex-col bg-black">
      {/* No top bar: its only control was Disconnect, and closing the tab does the same
          (the beforeunload beacon / relay close event ends the session + lease). */}
      {/* BENCHED 2026-07-27: the <VncDesktop> and <IronRdpDesktop> branches that
          used to live here are gone with their components — see the BENCHED
          headers in ../[id]/vnc-desktop.tsx and ../[id]/ironrdp-desktop.tsx. */}
      {wsUrl && token && connectionMode === "guac" && (
        <RemoteDesktop wsUrl={wsUrl} token={token} onDisconnect={handleDisconnect} onError={handleRemoteError} onReady={handleRemoteReady} />
      )}
      {wsUrl && token && connectionMode === "wasm" && (
        <WasmDesktop wsUrl={wsUrl} token={token} onDisconnect={handleDisconnect} onError={handleRemoteError} />
      )}
      {/* Cover the canvas until the remote session is actually live. On a bad
          password the child errors before this clears, so we jump straight to
          the error screen without flashing the desktop. */}
      {!remoteReady && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-background">
          <div className="flex flex-col items-center gap-4">
            <span className="ark-spinner ark-spinner--lg" />
            <p className="text-sm text-muted-foreground">Connecting to {host} ({protocol.toUpperCase()})…</p>
          </div>
        </div>
      )}
    </div>
  );
}
