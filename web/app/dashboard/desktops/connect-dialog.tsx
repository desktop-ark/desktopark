"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RdpQualityPreset, RdpNetworkType } from "@/lib/tunnel-limits";
import {
  CONNECT_HANDOFF_CREDS,
  CONNECT_HANDOFF_READY,
  type ConnectCreds,
  type ConnectProtocol,
} from "@/lib/connect-handoff";
import { SavedProfilesPanel } from "@/app/components/saved-profiles-panel";
import { ConnectForm } from "@/app/components/connect-form";
import { useMyPools, useLeasePool } from "@/lib/hooks/use-vdi-pools";

// ============================================================================
// ConnectDialog — credentials form shown right on the dashboard for a MANAGED
// (pooled) desktop. It renders the SHARED <ConnectForm> (same one Quick Connect
// uses) so the look is identical — this component only owns the state, the
// saved-profile plumbing, and the credential handoff.
//
// On submit it opens the full-screen canvas tab and hands the credentials over
// in-memory via postMessage (see lib/connect-handoff.ts) — never through the
// URL. The canvas tab owns the actual session.
// ============================================================================

/**
 * A saved connect profile. Superset of the two stores this dialog uses:
 *  - MANAGED / fixed-host mode → credential-only (no host; IP comes from the
 *    snapshot). Remembers `quality`. Stored under `connectProfiles`.
 *  - LAUNCHER mode (hostEditable, the sidebar "Test Connect") → host-based, the
 *    SAME `savedMachines` store the Quick Connect page uses, so the IP + domain
 *    are saved and shared between the dialog and that page.
 */
interface ConnectProfile {
  id: string;
  alias: string;
  protocol: "rdp" | "vnc";
  rdpUsername: string;
  vncUsername: string;
  decodeMode: "server" | "client" | "wasm";
  quality?: RdpQualityPreset; // credential profiles only
  host?: string;              // launcher (savedMachines) only — the saved IP
  rdpDomain?: string;         // launcher (savedMachines) only
  enableProgressive?: boolean; // savedMachines field — preserved on round-trip
}

export function ConnectDialog({
  open,
  desktopId,
  host,
  hostEditable,
  poolId,
  onClose,
  onLaunched,
}: {
  open: boolean;
  desktopId: string | null;
  /** Raw-host mode: connect straight to this IP (an unmanaged VM, no desktop row).
   *  When set, we spawn the Quick Connect canvas (/connect/test) in handoff mode
   *  instead of the managed /connect/[id] canvas. */
  host?: string | null;
  /** Launcher mode: no fixed target — show a host field so the user types any IP
   *  (the sidebar "Test Connect"). Also spawns the Quick Connect handoff canvas. */
  hostEditable?: boolean;
  poolId?: string | null;
  /** Dismissed without launching (Cancel / backdrop). */
  onClose: () => void;
  /** Credentials handed off and the session tab is launching. Falls back to
   *  onClose when not provided. Pool callers use this to keep the lease. */
  onLaunched?: () => void;
}) {
  const [protocol, setProtocol] = useState<ConnectProtocol>("rdp");
  // Defaults: WASM (RemoteFX) + Quality + LAN - the best-looking path on the lab network.
  // A saved connect profile still overrides these (see the pre-fill effect below).
  const [decodeMode, setDecodeMode] = useState<"server" | "client" | "wasm">("wasm");
  const [quality, setQuality] = useState<RdpQualityPreset>("quality");
  const [network, setNetwork] = useState<RdpNetworkType>("lan");
  const [rdpUsername, setRdpUsername] = useState("");
  const [rdpPassword, setRdpPassword] = useState("");
  const [rdpDomain, setRdpDomain] = useState("");
  const [vncUsername, setVncUsername] = useState("");
  const [vncPassword, setVncPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [popupError, setPopupError] = useState("");
  // Host-editable (launcher) mode only: the user types the target + a friendly
  // name here. In fixed-host / managed mode these stay unused.
  const [hostInput, setHostInput] = useState("");
  const [aliasInput, setAliasInput] = useState("");
  // Pool mode (Quick Connect only): pick an entitled pool; we lease a desktop from
  // it on submit. leasedRef holds a lease that hasn't reached a session tab yet, so
  // a cancel can hand it straight back to the pool (not wait for the TTL reclaim).
  const [targetMode, setTargetMode] = useState<"ip" | "pool">("ip");
  const [selectedPoolId, setSelectedPoolId] = useState("");
  const [leasing, setLeasing] = useState(false);
  // osUsername rides along because releasing a lease requires the holder's Windows account —
  // the OAuth session can't identify them (appliances share one token).
  const leasedRef = useRef<{
    desktopId: string;
    poolId: string;
    osUsername: string;
  } | null>(null);
  // Only the launcher (Quick Connect) offers pools, and only while it's open — so
  // the managed / pool-card usages of this dialog never fire /api/pools/mine.
  const { data: myPools, isLoading: poolsLoading } = useMyPools(!!hostEditable && open);
  const leasePool = useLeasePool();
  const poolMode = !!hostEditable && targetMode === "pool";
  // Saved profiles (shared with the Quick Connect page) — pre-fill so a connect
  // doesn't retype host/protocol/mode/username each time.
  const [profiles, setProfiles] = useState<ConnectProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState("");

  // Which preferences store to use. Launcher mode shares the Quick Connect page's
  // host-based machines (so the IP is saved); everything else uses the dialog's
  // credential-only profiles (host comes from the snapshot).
  const profileKey = hostEditable ? "savedMachines" : "connectProfiles";
  const lastKey = hostEditable ? "lastMachineId" : "lastConnectProfileId";

  // Handoff bookkeeping — the child tab we opened + the creds waiting to reach
  // it. Both live only in memory; cleared as soon as the creds are delivered.
  const childRef = useRef<Window | null>(null);
  const credsRef = useRef<ConnectCreds | null>(null);

  // Clear secrets whenever the dialog is (re)opened for a new target.
  useEffect(() => {
    if (open) {
      setPopupError("");
      setRdpPassword("");
      setVncPassword("");
      setShowPassword(false);
      // Blank host + name on each open; the last-used pre-fill (below) refills them.
      setHostInput("");
      setAliasInput("");
      // Default to IP each open; a prior pool selection/lease is dropped on close.
      setTargetMode("ip");
      setSelectedPoolId("");
      setLeasing(false);
      leasedRef.current = null;
    }
  }, [open]);

  // Return a leased-but-not-launched desktop to the pool (best-effort). Fired when
  // the user dismisses the dialog before the session tab has taken the lease.
  const releaseHeldLease = useCallback(() => {
    const held = leasedRef.current;
    if (!held) return;
    leasedRef.current = null;
    void fetch(`/api/pools/${encodeURIComponent(held.poolId)}/lease`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      // Windows account = the lease-holder identity the server matches on.
      body: JSON.stringify({ desktopId: held.desktopId, username: held.osUsername }),
      keepalive: true,
    }).catch(() => {});
  }, []);

  const handleDismiss = useCallback(() => {
    releaseHeldLease();
    onClose();
  }, [releaseHeldLease, onClose]);

  // Pre-fill protocol / mode / username (+ host & domain in launcher mode) from a
  // saved profile (never the password).
  const applyProfile = useCallback(
    (p: ConnectProfile) => {
      setSelectedProfileId(p.id);
      // BENCHED 2026-07-27: profiles saved before VNC / client-side (IronRDP)
      // decode were benched still carry those values in the preferences JSONB.
      // Coerce to the live equivalents so a stale profile can't put the dialog
      // into a state the API will refuse. The stored row is untouched until the
      // user re-saves, so reviving either feature restores their old choice.
      setProtocol("rdp");
      if (p.decodeMode === "server" || p.decodeMode === "wasm") setDecodeMode(p.decodeMode);
      else if (p.decodeMode === "client") setDecodeMode("server");
      if (p.quality) setQuality(p.quality);
      setRdpUsername(p.rdpUsername ?? "");
      setVncUsername(p.vncUsername ?? "");
      setAliasInput(p.alias ?? ""); // Name shows in both modes now
      if (hostEditable) {
        setHostInput(p.host ?? "");
        setRdpDomain(p.rdpDomain ?? "");
      }
    },
    [hostEditable]
  );

  // Persist the profile list to the active store (+ remember the last one used).
  const persistProfiles = useCallback(
    async (updated: ConnectProfile[], lastId?: string) => {
      setProfiles(updated);
      try {
        const payload: Record<string, unknown> = { [profileKey]: updated };
        if (lastId) payload[lastKey] = lastId;
        await fetch("/api/user/preferences", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      } catch {
        // Best-effort — the in-memory list still reflects the change this session.
      }
    },
    [profileKey, lastKey]
  );

  const handleDeleteProfile = useCallback(
    (id: string) => {
      persistProfiles(profiles.filter((m) => m.id !== id));
      setSelectedProfileId((cur) => (cur === id ? "" : cur));
    },
    [profiles, persistProfiles]
  );

  // UPSERT the current form as a profile — no separate "New" step. Launcher mode
  // saves the HOST (IP) + domain into the shared `savedMachines` store; row/managed
  // mode saves a host-less credential profile (IP comes from the row). Identity is
  // the Name: a matching name (or the loaded profile) updates in place, else a new
  // one is created. Password is never saved.
  const handleSaveProfile = useCallback(() => {
    const user = protocol === "vnc" ? vncUsername.trim() : rdpUsername.trim();
    const hostVal = hostInput.trim();
    // Launcher needs a host to save; row/managed needs a username.
    if (hostEditable ? !hostVal : !user) return;
    const alias = (aliasInput.trim() || (hostEditable ? hostVal : user)).trim();
    if (!alias) return;
    const id =
      selectedProfileId ||
      profiles.find((m) => m.alias.trim().toLowerCase() === alias.toLowerCase())?.id ||
      (hostEditable
        ? profiles.find((m) => m.host === hostVal && m.protocol === protocol)?.id
        : undefined) ||
      (crypto.randomUUID?.() ?? String(Date.now()));
    const profile: ConnectProfile = {
      id,
      alias,
      protocol,
      rdpUsername: rdpUsername.trim(),
      vncUsername: vncUsername.trim(),
      decodeMode,
      ...(hostEditable ? { host: hostVal, rdpDomain: rdpDomain.trim() } : { quality }),
    };
    const updated = profiles.some((m) => m.id === id)
      ? profiles.map((m) => (m.id === id ? profile : m))
      : [...profiles, profile];
    setSelectedProfileId(id);
    persistProfiles(updated, id);
  }, [
    protocol,
    vncUsername,
    rdpUsername,
    decodeMode,
    quality,
    hostEditable,
    hostInput,
    aliasInput,
    rdpDomain,
    selectedProfileId,
    profiles,
    persistProfiles,
  ]);

  // On open, pull the user's saved profiles and auto-load the last one used, so the
  // only thing left to type is the password. Best-effort — manual entry still works.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/user/preferences");
        if (!res.ok) return;
        const data = await res.json();
        const saved = data.preferences?.[profileKey];
        const lastId = data.preferences?.[lastKey];
        if (cancelled || !Array.isArray(saved) || saved.length === 0) return;
        setProfiles(saved);
        const last =
          (typeof lastId === "string" && saved.find((m: ConnectProfile) => m.id === lastId)) ||
          saved[saved.length - 1];
        // Launcher: don't auto-apply a saved host (blank host each open is the
        // expected UX); the user picks a profile from the panel. Credential mode
        // pre-fills the last used so only the password is left.
        if (last && !hostEditable) applyProfile(last);
      } catch {
        // Non-fatal — the form works fine with manual entry.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, applyProfile, profileKey, lastKey, hostEditable]);

  // Reply to the child tab's READY ping with the credentials (origin-locked).
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      if (e.origin !== window.location.origin) return;
      if (e.source !== childRef.current) return;
      const data = e.data as { type?: string; desktopId?: string } | null;
      if (!data || data.type !== CONNECT_HANDOFF_READY) return;
      const creds = credsRef.current;
      if (!creds || !childRef.current) return;
      childRef.current.postMessage(
        { type: CONNECT_HANDOFF_CREDS, desktopId: data.desktopId, creds },
        window.location.origin
      );
      credsRef.current = null;
      childRef.current = null;
      // Session tab is live — this is a launch, not a cancel (keep the lease). Drop
      // the held-lease marker so a later dismiss won't release an in-use desktop.
      leasedRef.current = null;
      (onLaunched ?? onClose)();
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onClose, onLaunched]);

  // The effective target host: a fixed prop, or (launcher mode) whatever's typed.
  const rawHost = (host ?? (hostEditable ? hostInput : "")).trim();

  // Pool mode needs a chosen pool; otherwise a managed desktop id or a typed host.
  const hasTarget = poolMode ? !!selectedPoolId : !!desktopId || !!rawHost;
  // BENCHED 2026-07-27: the VNC arm is gone — RDP is the only reachable protocol.
  const canSubmit =
    !leasing && !!(rdpUsername.trim() && rdpPassword) && hasTarget;

  const handleSubmit = useCallback(async () => {
    if (!canSubmit) return;
    // No `noopener` on any window.open below: we need the handle to postMessage the
    // creds to the child (same-origin) once it pings READY.
    const blockedMsg =
      "Your browser blocked the session tab. Allow pop-ups for this site, then try again.";
    const creds: ConnectCreds = {
      protocol,
      decodeMode,
      quality,
      network,
      rdpUsername: rdpUsername.trim(),
      rdpPassword,
      rdpDomain: rdpDomain.trim() || undefined,
      vncUsername: vncUsername.trim(),
      vncPassword,
    };

    // Pool mode: lease happens on submit (async). Open the tab FIRST (inside the
    // click, so it isn't popup-blocked), then lease server-side — the broker picks
    // + assigns the desktop, enforcing entitlement + capacity — and point the tab
    // at the managed canvas. The user never sees a VM IP or GUID.
    if (poolMode) {
      const child = window.open("about:blank", "_blank");
      if (!child) {
        setPopupError(blockedMsg);
        return;
      }
      credsRef.current = creds;
      childRef.current = child;
      setPopupError("");
      setLeasing(true);
      try {
        // creds.username is the Windows account they just typed — the same identity pool
        // entitlement is keyed on, so the lease can be gated on it server-side.
        const lease = await leasePool.mutateAsync({
          poolId: selectedPoolId,
          osUsername: creds.rdpUsername,
        });
        // Held (not yet launched) — a cancel returns it to the pool.
        leasedRef.current = {
          desktopId: lease.desktopId,
          poolId: selectedPoolId,
          osUsername: creds.rdpUsername,
        };
        const qs = new URLSearchParams({ handoff: "1", pool: selectedPoolId });
        child.location.href = `/connect/${encodeURIComponent(lease.desktopId)}?${qs.toString()}`;
        // The child pings READY once mounted; our listener sends the creds.
      } catch (err) {
        child.close();
        childRef.current = null;
        credsRef.current = null;
        // Generic, server-sourced message (broker maps NOT_ENTITLED / NO_CAPACITY /
        // USER_LIMIT to safe text) — nothing internal leaks to the client.
        setPopupError(err instanceof Error ? err.message : "Could not connect");
      } finally {
        setLeasing(false);
      }
      return;
    }

    // Raw-host mode (fixed IP or launcher-typed) targets the Quick Connect canvas
    // (/connect/test) in handoff mode; managed mode targets /connect/[id].
    const target = rawHost
      ? `/connect/test?host=${encodeURIComponent(rawHost)}&handoff=1`
      : desktopId
        ? (() => {
            const qs = new URLSearchParams({ handoff: "1" });
            if (poolId) qs.set("pool", poolId);
            return `/connect/${encodeURIComponent(desktopId)}?${qs.toString()}`;
          })()
        : null;
    if (!target) return;
    // Open the canvas tab during the click so it isn't treated as a popup.
    const child = window.open(target, "_blank");
    if (!child) {
      setPopupError(blockedMsg);
      return;
    }
    childRef.current = child;
    credsRef.current = creds;
    // Launcher: remember this machine (host + creds) on connect, like the old Quick
    // Connect page did — so the IP is saved without a separate "Save profile" click.
    if (hostEditable) handleSaveProfile();
    // The child pings READY once mounted; our message listener sends the creds.
  }, [
    rawHost,
    desktopId,
    canSubmit,
    protocol,
    decodeMode,
    quality,
    network,
    rdpUsername,
    rdpPassword,
    rdpDomain,
    vncUsername,
    vncPassword,
    poolId,
    hostEditable,
    handleSaveProfile,
    poolMode,
    selectedPoolId,
    leasePool,
  ]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/60" onClick={handleDismiss} />

      <div className="relative z-10 flex w-full max-w-3xl flex-col gap-4 md:flex-row md:items-stretch">
        <ConnectForm
          eyebrow="Session"
          title={hostEditable ? "Quick Connect" : host ? `Connect to ${host}` : "Connect to Desktop"}
          protocol={protocol}
          onProtocol={setProtocol}
          showHostName={!!hostEditable}
          alias={aliasInput}
          onAlias={setAliasInput}
          host={hostInput}
          onHost={setHostInput}
          showTargetMode={!!hostEditable}
          targetMode={targetMode}
          onTargetMode={setTargetMode}
          pools={myPools ?? []}
          poolsLoading={poolsLoading}
          selectedPoolId={selectedPoolId}
          onSelectPool={setSelectedPoolId}
          decodeMode={decodeMode}
          onDecodeMode={setDecodeMode}
          showServerQuality
          serverQuality={quality}
          onServerQuality={setQuality}
          wasmTier={quality}
          onWasmTier={setQuality}
          showNetwork
          network={network}
          onNetwork={setNetwork}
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
          onTogglePassword={() => setShowPassword((s) => !s)}
          error={popupError}
          canSubmit={canSubmit}
          submitLabel={leasing ? "Leasing…" : "Connect"}
          onSubmit={() => void handleSubmit()}
          onCancel={handleDismiss}
        />

        <SavedProfilesPanel
          machines={profiles}
          selectedId={selectedProfileId}
          onLoad={applyProfile}
          onDelete={handleDeleteProfile}
          onSave={handleSaveProfile}
          // BENCHED 2026-07-27: the VNC arm is gone — RDP is the only protocol.
          canSave={hostEditable ? !!hostInput.trim() : !!rdpUsername.trim()}
          saveLabel={selectedProfileId ? "Update profile" : "Save profile"}
        />
      </div>
    </div>
  );
}
