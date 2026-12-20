"use client";

import { Monitor, LogIn, Eye, EyeOff, X } from "lucide-react";
import type { RdpQualityPreset, RdpNetworkType } from "@/lib/tunnel-limits";
import { WASM_PERF_TIERS, type WasmTier } from "@/lib/tunnel-limits";

// RDP connection type — mirrors the desktop client's Network toggle exactly.
const NETWORK_OPTIONS: { value: RdpNetworkType; label: string }[] = [
  { value: "broadband-low", label: "BB Low" },
  { value: "broadband-high", label: "BB High" },
  { value: "wan", label: "WAN" },
  { value: "lan", label: "LAN" },
];

// ============================================================================
// ConnectForm — the ONE styled connect form, shared by Quick Connect
// (/connect/test) and the dashboard <ConnectDialog>. Presentational + fully
// controlled: the parent owns all state + the submit behaviour (Quick Connect
// mints via /api/test-tunnel; the dialog hands creds to the canvas tab). Config
// flags toggle the parts that differ (host/name, domain, server-quality picker).
//
// This is the reuse boundary — neither surface should re-style the form again;
// change the look HERE and both update.
// ============================================================================

// BENCHED 2026-07-27: "client" (IronRDP browser decode) is no longer selectable —
// its toggle button is gone and the API rejects mode="ironrdp". The literal is
// KEPT in the union on purpose: saved profiles persist `decodeMode` into the
// preferences JSONB, so removing it would invalidate stored rows. Callers coerce
// a stale "client" back to "server" on load. Same story for protocol "vnc".
// See the BENCHED headers in app/connect/[id]/ironrdp-desktop.tsx + vnc-desktop.tsx.
export type ConnectDecodeMode = "server" | "client" | "wasm";

export interface ConnectFormProps {
  eyebrow?: string;
  title: string;

  protocol: "rdp" | "vnc";
  onProtocol: (p: "rdp" | "vnc") => void;

  // Host + Name row — Quick Connect only (a pooled desktop has no user-facing host).
  showHostName?: boolean;
  /** Show the "Name" (alias) field alongside Host. Defaults to shown; the launcher
   *  dialog turns it off to keep a bare host+creds form. */
  showAlias?: boolean;
  alias?: string;
  onAlias?: (v: string) => void;
  host?: string;
  onHost?: (v: string) => void;
  hostPlaceholder?: string;

  // Target mode — Quick Connect only. Lets the user connect to a raw IP OR pick
  // one of the pools they're entitled to (the broker leases a desktop server-side).
  showTargetMode?: boolean;
  targetMode?: "ip" | "pool";
  onTargetMode?: (m: "ip" | "pool") => void;
  // Pool picker — shown when targetMode === "pool".
  pools?: { id: string; name: string; available: number; enabled: boolean }[];
  poolsLoading?: boolean;
  selectedPoolId?: string;
  onSelectPool?: (id: string) => void;

  decodeMode: ConnectDecodeMode;
  onDecodeMode: (m: ConnectDecodeMode) => void;

  // Server-side (guacd) quality preset — shown for `server` mode when enabled.
  showServerQuality?: boolean;
  serverQuality?: RdpQualityPreset;
  onServerQuality?: (q: RdpQualityPreset) => void;

  // WASM perf tier — shown for `wasm` mode.
  wasmTier?: WasmTier;
  onWasmTier?: (t: WasmTier) => void;

  // RDP connection type (WASM bridge → FreeRDP /network:). Shown for `wasm` mode.
  showNetwork?: boolean;
  network?: RdpNetworkType;
  onNetwork?: (n: RdpNetworkType) => void;

  // IronRDP progressive codec — shown for `client` mode when enabled.
  showProgressive?: boolean;
  enableProgressive?: boolean;
  onProgressive?: (b: boolean) => void;

  rdpUsername: string;
  onRdpUsername: (v: string) => void;
  rdpPassword: string;
  onRdpPassword: (v: string) => void;
  showDomain?: boolean;
  rdpDomain?: string;
  onRdpDomain?: (v: string) => void;

  vncUsername: string;
  onVncUsername: (v: string) => void;
  vncPassword: string;
  onVncPassword: (v: string) => void;

  showPassword: boolean;
  onTogglePassword: () => void;

  error?: string;
  canSubmit: boolean;
  submitLabel?: string;
  onSubmit: () => void;
  onCancel: () => void;
}

const QUALITY_PRESETS: RdpQualityPreset[] = ["performance", "balanced", "quality"];

export function ConnectForm(props: ConnectFormProps) {
  const {
    eyebrow = "Set sail",
    title,
    protocol,
    onProtocol,
    showHostName,
    showAlias = true,
    alias = "",
    onAlias,
    host = "",
    onHost,
    hostPlaceholder,
    showTargetMode,
    targetMode = "ip",
    onTargetMode,
    pools = [],
    poolsLoading,
    selectedPoolId = "",
    onSelectPool,
    decodeMode,
    onDecodeMode,
    showServerQuality,
    serverQuality = "balanced",
    onServerQuality,
    wasmTier = "quality",
    onWasmTier,
    showNetwork,
    network = "lan",
    onNetwork,
    showProgressive,
    enableProgressive = false,
    onProgressive,
    rdpUsername,
    onRdpUsername,
    rdpPassword,
    onRdpPassword,
    showDomain,
    rdpDomain = "",
    onRdpDomain,
    vncUsername,
    onVncUsername,
    vncPassword,
    onVncPassword,
    showPassword,
    onTogglePassword,
    error,
    canSubmit,
    submitLabel = "Connect",
    onSubmit,
    onCancel,
  } = props;

  const seg = (active: boolean) =>
    `flex-1 rounded-full py-1.5 text-xs font-semibold transition-all ${
      active ? "bg-card text-ocean shadow-[var(--shadow-sm)]" : "text-muted-foreground hover:text-foreground"
    }`;

  // Pool mode swaps the Host field for a pool picker (Quick Connect only).
  const poolMode = !!showTargetMode && targetMode === "pool";

  return (
    <div className="ark-card w-full flex-1 overflow-hidden border border-border bg-card shadow-[var(--shadow-lg)] md:max-w-md">
      <div className="ark-waterline" />
      <div className="flex items-center gap-3 px-6 pb-4">
        <div className="grid h-11 w-11 place-items-center rounded-xl bg-gradient-to-br from-ocean to-aqua text-white shadow-[var(--shadow-buoy)]">
          <Monitor className="h-5 w-5" />
        </div>
        <div>
          <p className="ark-eyebrow">{eyebrow}</p>
          <h2 className="font-display text-xl font-bold text-card-foreground">{title}</h2>
        </div>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
        className="space-y-4 px-6 pb-6"
      >
        {/* BENCHED 2026-07-27 — the RDP/VNC protocol toggle lived here. VNC is
            benched end-to-end (browser client, and the API now rejects
            protocol="vnc"), so RDP is the only reachable protocol and a toggle
            with one option is just noise. Restore this block to revive VNC:
              <button ... onClick={() => onProtocol("vnc")}>VNC</button>
              <button ... onClick={() => onProtocol("rdp")}>RDP</button> */}

        {/* Target — Quick Connect only. Connect to a raw IP, or lease from a pool
            you're entitled to (the broker assigns the desktop server-side). */}
        {showTargetMode && (
          <div>
            <label className="ark-label mb-1.5 block">Target</label>
            <div className="flex gap-1 rounded-full border border-border bg-secondary p-1">
              <button type="button" className={seg(targetMode === "ip")} onClick={() => onTargetMode?.("ip")}>IP address</button>
              <button type="button" className={seg(targetMode === "pool")} onClick={() => onTargetMode?.("pool")}>Pool</button>
            </div>
          </div>
        )}

        {/* Pool picker (pool mode) — the only entitled pools, with live ready-counts.
            A pool with 0 ready or disabled can't be selected. */}
        {poolMode ? (
          <div>
            <label className="ark-label mb-1.5 block">Pool</label>
            <select
              className="ark-input"
              value={selectedPoolId}
              onChange={(e) => onSelectPool?.(e.target.value)}
            >
              <option value="" disabled>
                {poolsLoading ? "Loading pools…" : "Select a pool…"}
              </option>
              {pools.map((p) => {
                const unavailable = !p.enabled || p.available < 1;
                return (
                  <option key={p.id} value={p.id} disabled={unavailable}>
                    {p.name}
                    {!p.enabled ? " (disabled)" : p.available < 1 ? " (none ready)" : ` (${p.available} ready)`}
                  </option>
                );
              })}
            </select>
            {!poolsLoading && pools.length === 0 && (
              <p className="mt-1 text-xs text-muted-foreground">You&apos;re not assigned to any pools yet.</p>
            )}
          </div>
        ) : (
          /* Name (any saved-profile surface) + Host (launcher / Quick Connect only).
             Name is independent of Host: a row connect shows Name but no Host. */
          (showAlias || showHostName) && (
            <div className="flex gap-3">
              {showAlias && (
                <div className="flex-1">
                  <label className="ark-label mb-1.5 block">Name</label>
                  <input
                    type="text"
                    className="ark-input"
                    placeholder="e.g. Office PC"
                    value={alias}
                    onChange={(e) => onAlias?.(e.target.value)}
                    maxLength={50}
                  />
                </div>
              )}
              {showHostName && (
                <div className="flex-1">
                  <label className="ark-label mb-1.5 block">Host</label>
                  <input
                    type="text"
                    className="ark-input"
                    placeholder={hostPlaceholder ?? (protocol === "vnc" ? "192.168.1.50" : "10.1.2.3")}
                    value={host}
                    onChange={(e) => onHost?.(e.target.value)}
                    maxLength={255}
                    autoFocus
                  />
                </div>
              )}
            </div>
          )
        )}

        {/* VNC fields — BENCHED 2026-07-27: unreachable, because the protocol
            toggle above is gone and every caller now pins protocol to "rdp".
            Left in place (rather than commented out) so reviving VNC is just a
            matter of restoring the toggle. */}
        {protocol === "vnc" && (
          <>
            <div>
              <label className="ark-label mb-1.5 block">
                Username <span className="normal-case text-muted-foreground/70">(macOS login)</span>
              </label>
              <input
                type="text"
                className="ark-input"
                placeholder="e.g. john"
                value={vncUsername}
                onChange={(e) => onVncUsername(e.target.value)}
                maxLength={255}
                autoComplete="username"
              />
            </div>
            <div>
              <label className="ark-label mb-1.5 block">Password</label>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  className="ark-input pr-10"
                  placeholder="Screen Sharing password"
                  value={vncPassword}
                  onChange={(e) => onVncPassword(e.target.value)}
                  maxLength={255}
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground transition-colors"
                  onClick={onTogglePassword}
                  tabIndex={-1}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>
          </>
        )}

        {/* RDP fields */}
        {protocol === "rdp" && (
          <>
            <div>
              <label className="ark-label mb-1.5 block">Mode</label>
              <div className="flex gap-1 rounded-full border border-border bg-secondary p-1">
                {/* BENCHED 2026-07-27: the "Client-side RDP" (IronRDP) button sat
                    between these two. Restore alongside its component to revive:
                    <button ... onClick={() => onDecodeMode("client")}>Client-side RDP</button> */}
                <button type="button" className={seg(decodeMode === "server")} onClick={() => onDecodeMode("server")}>Server-side RDP</button>
                <button type="button" className={seg(decodeMode === "wasm")} onClick={() => onDecodeMode("wasm")}>WASM (RemoteFX)</button>
              </div>
            </div>

            {showServerQuality && decodeMode === "server" && (
              <div>
                <label className="ark-label mb-1.5 block">Quality</label>
                <div className="flex gap-1 rounded-full border border-border bg-secondary p-1">
                  {QUALITY_PRESETS.map((q) => (
                    <button key={q} type="button" className={`${seg(serverQuality === q)} capitalize`} onClick={() => onServerQuality?.(q)}>{q}</button>
                  ))}
                </div>
              </div>
            )}

            {/* BENCHED 2026-07-27 — the IronRDP "Progressive Codec (EGFX)" picker
                lived here. It only ever applied to decodeMode === "client", which
                is benched, so it can never render. The props (showProgressive /
                enableProgressive / onProgressive) are kept on ConnectFormProps
                because savedMachines still persists `enableProgressive`. */}

            {decodeMode === "wasm" && (
              <div>
                <label className="ark-label mb-1.5 block">Quality · all 1920×1080</label>
                <div className="flex gap-1 rounded-full border border-border bg-secondary p-1">
                  {(Object.keys(WASM_PERF_TIERS) as WasmTier[]).map((t) => (
                    <button key={t} type="button" className={`${seg(wasmTier === t)} capitalize`} onClick={() => onWasmTier?.(t)}>{t}</button>
                  ))}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">Lower tiers turn off wallpaper / themes / animations for smoother performance — same resolution.</p>
              </div>
            )}

            {showNetwork && decodeMode === "wasm" && (
              <div>
                <label className="ark-label mb-1.5 block">Network</label>
                <div className="flex gap-1 rounded-full border border-border bg-secondary p-1">
                  {NETWORK_OPTIONS.map((n) => (
                    <button
                      key={n.value}
                      type="button"
                      className={seg(network === n.value)}
                      onClick={() => onNetwork?.(n.value)}
                    >
                      {n.label}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">Connection type — LAN gives the most headroom (best fps); BB Low is the most conservative on a slow link.</p>
              </div>
            )}

            <div>
              <label className="ark-label mb-1.5 block">Username</label>
              <input
                type="text"
                className="ark-input"
                placeholder="e.g. jdoe or DOMAIN\jdoe"
                value={rdpUsername}
                onChange={(e) => onRdpUsername(e.target.value)}
                maxLength={255}
                autoComplete="username"
              />
            </div>
            <div>
              <label className="ark-label mb-1.5 block">Password</label>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  className="ark-input pr-10"
                  placeholder="Windows password"
                  value={rdpPassword}
                  onChange={(e) => onRdpPassword(e.target.value)}
                  maxLength={255}
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground transition-colors"
                  onClick={onTogglePassword}
                  tabIndex={-1}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {showDomain && (
              <div>
                <label className="ark-label mb-1.5 block">Domain <span className="normal-case text-muted-foreground/70">(optional)</span></label>
                <input
                  type="text"
                  className="ark-input"
                  placeholder="e.g. CORP"
                  value={rdpDomain}
                  onChange={(e) => onRdpDomain?.(e.target.value)}
                  maxLength={255}
                />
              </div>
            )}
          </>
        )}

        {error && <p className="text-xs text-destructive">{error}</p>}

        <div className="flex items-center justify-between pt-2">
          <button type="button" className="ark-btn ark-btn--ghost ark-btn--sm" onClick={onCancel}>
            <X className="h-3.5 w-3.5" /> Cancel
          </button>
          <button type="submit" className="ark-btn ark-btn--primary ark-btn--sm" disabled={!canSubmit}>
            <LogIn className="h-3.5 w-3.5" /> {submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
