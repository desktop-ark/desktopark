import { useRef, useState } from "react";
import { LauncherForm, Segmented, Toggle } from "@/components/launcher-form";
import { SavedProfiles } from "@/components/saved-profiles";
import { PoolList } from "@/components/pool-list";
import { OpenH264Toggle } from "@/components/session-prefs";
import { RelaySelector } from "@/components/relay-selector";
import { connectDirect, connectTunnel } from "@/lib/tauri";
import { apiMutate } from "@/lib/api";
import { loadAdvancedModes, loadRelaySelection, saveAdvancedModes } from "@/lib/storage";
import { useRelays } from "@/hooks/use-relays";
import type { RdpConnectionInfo } from "@/lib/types";
import {
  DEFAULT_PREFS,
  NETWORK_OPTIONS,
  AVAILABLE_CONNECT_MODES,
  DEFAULT_CONNECT_MODE,
  LAN_ONLY,
  RDP_DEFAULT_PORT,
  SECRET_TOGGLE_CLICKS,
  SECRET_TOGGLE_WINDOW_MS,
  type LauncherPrefs,
  type ConnectMode,
  type ConnectionMode,
  type Profile,
} from "@/lib/config";
import { tauriErrorMessage } from "@/lib/utils";

/**
 * Can this build hide the manual Direct/Relay tabs behind the secret hotspot?
 * Only when Pools is actually on offer — hiding the manual paths in a build with
 * no Pools (LAN-only, or VITE_ENABLE_POOLS=0) would leave the user nothing.
 * When false, everything renders exactly as before and no hotspot exists.
 */
const CAN_GATE_MANUAL_MODES =
  !LAN_ONLY && AVAILABLE_CONNECT_MODES.some((o) => o.value === "pools");

interface QuickConnectProps {
  /** Called once a session has launched (parent flips to the connected view).
   *  Carries the server session id for relay/pool sessions so the parent can
   *  release the concurrency slot on disconnect; undefined for Direct-LAN. */
  onConnected: (sessionId?: string) => void;
}

/**
 * The native connect experience. A single mode selector (Direct / Relay / Pools)
 * replaces the old Quick-Connect vs Pools tab bar and the Desktop-ID target:
 *   - Direct — dial an internal IP straight on the LAN (no relay).
 *   - Relay  — tunnel a manual IP through the DMZ relay (SERVER-brokered: the
 *              webapp authenticates + mints a short-lived token; the client holds
 *              no HMAC secret and never learns the DMZ address).
 *   - Pools  — pick from the pools you're entitled to (the managed, gated path).
 *
 * The web-only decode modes (guacd / WASM) don't apply here — the native client
 * always renders via sdl-freerdp — so this is protocol/codec/perf only.
 */
export function QuickConnect({ onConnected }: QuickConnectProps) {
  // Manual Direct/Relay tabs hidden by default — normal users only ever need
  // Pools. Revealed per-device via the invisible right-edge hotspot below.
  const [advanced, setAdvanced] = useState<boolean>(
    () => !CAN_GATE_MANUAL_MODES || loadAdvancedModes()
  );
  const [mode, setMode] = useState<ConnectMode>(() =>
    CAN_GATE_MANUAL_MODES && !loadAdvancedModes() ? "pools" : DEFAULT_CONNECT_MODE
  );
  const [host, setHost] = useState("");
  const [port] = useState(RDP_DEFAULT_PORT);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [prefs, setPrefs] = useState<LauncherPrefs>(DEFAULT_PREFS);
  const [connecting, setConnecting] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [statusIsError, setStatusIsError] = useState(false);

  // Click accumulator for the secret hotspot — SECRET_TOGGLE_CLICKS clicks
  // landing within SECRET_TOGGLE_WINDOW_MS of each other flip the reveal. A ref,
  // not state: intermediate counts must never cause a render (nothing visible
  // changes until the toggle itself).
  const secretClicks = useRef({ count: 0, last: 0 });

  const handleSecretClick = () => {
    const now = Date.now();
    const s = secretClicks.current;
    s.count = now - s.last <= SECRET_TOGGLE_WINDOW_MS ? s.count + 1 : 1;
    s.last = now;
    if (s.count < SECRET_TOGGLE_CLICKS) return;
    s.count = 0;
    const next = !advanced;
    setAdvanced(next);
    saveAdvancedModes(next);
    // Re-hiding while parked on a manual tab would strand an invisible mode —
    // snap back to the only tab that still exists.
    if (!next && mode !== "pools") setMode("pools");
    console.log(`[ui] advanced connect modes ${next ? "revealed" : "hidden"}`);
  };

  // The tabs actually on offer right now. Hidden = Pools alone, which also
  // collapses the mode selector entirely (it only renders with 2+ options).
  const visibleModes = advanced
    ? AVAILABLE_CONNECT_MODES
    : AVAILABLE_CONNECT_MODES.filter((o) => o.value === "pools");

  // Manual Relay mode always tunnels, so with no relay configured it can't work —
  // block the connect and say why. Pools DON'T need one: a direct-only / auto pool
  // on the LAN dials the desktop straight, so the pool list stays usable and the
  // relay requirement is checked per launch (PoolList, after the route decision).
  const { data: relays } = useRelays();
  const relaysKnownEmpty = Array.isArray(relays) && relays.length === 0;
  const noRelay = mode === "relay" && relaysKnownEmpty;

  const handleLoad = (p: Profile) => {
    // Profiles only ever store the manual paths (direct/relay), never "pools".
    // In a LAN-only build the mode is pinned to Direct regardless of what the
    // saved profile carried.
    setMode(LAN_ONLY ? "direct" : p.connectionMode ?? "relay");
    setHost(p.host);
    setUsername(p.username);
    // Merge over defaults so profiles saved before a pref existed (e.g. network)
    // still get a valid value. Also coerce the retired "balanced" tier → quality.
    // OpenH264 is a device-level choice (Cisco license opt-out): a profile never
    // overrides what the user set on this machine.
    const merged = { ...DEFAULT_PREFS, ...p.prefs, openh264: prefs.openh264 };
    if (merged.perf !== "speed") merged.perf = "quality";
    setPrefs(merged);
  };

  const handleConnect = async () => {
    setStatus(null);
    setStatusIsError(false);
    if (noRelay) {
      setStatus("No relay is configured for this workspace. Ask an admin to add one in Settings.");
      setStatusIsError(true);
      return;
    }
    setConnecting(true);
    // Server session id for the relay path — passed to onConnected so the parent
    // can release the slot on disconnect. Direct-LAN stays undefined (no server row).
    let sessionId: string | undefined;
    try {
      if (mode === "direct") {
        // Straight to the target on the LAN — no relay/token. IP/hostname only.
        await connectDirect(host.trim(), port, username.trim(), password, prefs);
      } else {
        // Relay path — SERVER-BROKERED. Ask the webapp (auth'd) to authorize this
        // manual target: it applies its target policy, picks the relay, and mints a
        // short-lived token. The client never holds the HMAC secret or the DMZ
        // address. Mirrors the pool path (useRdpConnect) but for a typed-in IP.
        const info = await apiMutate<RdpConnectionInfo>("/api/tunnel/connect", "POST", {
          host: host.trim(),
          port,
          // Windows sign-in name only (for the "who's on this box" display); the
          // password stays local and is never sent to the server.
          username: username.trim(),
          // Chosen relay endpoint (undefined = Auto). Server re-validates it.
          relayEndpointId: loadRelaySelection() ?? undefined,
        });
        sessionId = info.sessionId;
        try {
          await connectTunnel(info.tunnelUrl, info.token, username.trim(), password, prefs);
        } catch (e) {
          // Release the reserved session slot so a bad password doesn't hold it
          // until the server-side timeout.
          if (info.sessionId) {
            apiMutate("/api/tunnel/disconnect", "POST", { sessionId: info.sessionId }).catch(
              (err) => console.warn("[relay] session release failed:", String(err))
            );
          }
          throw e;
        }
      }
      setPassword(""); // don't keep the secret around longer than needed
      onConnected(sessionId);
    } catch (e) {
      setStatus(tauriErrorMessage(e, "Couldn't start the session. Check your details and try again."));
      setStatusIsError(true);
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Single mode selector — replaces the old tab bar, the Connection toggle,
          and the Desktop-ID target in one control. Hidden in LAN-only builds
          (Direct is the only option) and whenever the manual tabs are veiled
          (Pools is the only option). */}
      {visibleModes.length > 1 && (
        <Segmented
          value={mode}
          options={visibleModes}
          onChange={setMode}
          disabled={connecting}
        />
      )}

      {/* Secret hotspot — an invisible strip on the right edge, vertically
          centered. SECRET_TOGGLE_CLICKS quick clicks toggles the Direct/Relay
          tabs; deliberately unfocusable and cursor-neutral so it can't be found
          by tabbing or hover. UI-gating only: server-side checks are unaffected. */}
      {CAN_GATE_MANUAL_MODES && (
        <div
          aria-hidden="true"
          onClick={handleSecretClick}
          className="fixed right-0 top-1/2 z-40 h-24 w-5 -translate-y-1/2 cursor-default"
        />
      )}

      {/* Relay endpoint switcher — applies to both Relay (manual) and Pools, not
          Direct (no relay involved). Hidden by RelaySelector when <2 endpoints. */}
      {mode !== "direct" && (
        <RelaySelector disabled={connecting} relayOptional={mode === "pools"} />
      )}

      {mode === "pools" ? (
        <PoolList onConnected={onConnected} hasRelay={!relaysKnownEmpty} />
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_320px]">
          <LauncherForm
            host={host}
            onHost={setHost}
            username={username}
            password={password}
            onUsername={setUsername}
            onPassword={setPassword}
            prefs={prefs}
            onPrefs={setPrefs}
            onConnect={handleConnect}
            connecting={connecting}
            disabled={noRelay}
            status={status}
            statusIsError={statusIsError}
          />

          <div className="ark-card flex flex-col border border-border bg-card p-4 shadow-[var(--shadow-sm)]">
            {/* Network (connection type) — bitrate budget / perf baseline. */}
            <h3 className="ark-eyebrow mb-2">Network</h3>
            <Segmented
              value={prefs.network}
              options={NETWORK_OPTIONS}
              onChange={(v) => setPrefs({ ...prefs, network: v })}
              disabled={connecting}
            />

            <div className="mt-3 flex flex-col gap-3">
              <Toggle
                label="Show metrics (top-left)"
                checked={prefs.showMetrics}
                onChange={(v) => setPrefs({ ...prefs, showMetrics: v })}
                disabled={connecting}
              />
              <OpenH264Toggle
                checked={prefs.openh264}
                onChange={(v) => setPrefs({ ...prefs, openh264: v })}
                disabled={connecting}
              />
            </div>

            <div className="my-4 border-t border-border-soft" />

            <h3 className="ark-eyebrow mb-2">Saved Profiles</h3>
            <SavedProfiles
              currentConnectionMode={mode as ConnectionMode}
              currentHost={host}
              currentPort={port}
              currentUsername={username}
              currentPrefs={prefs}
              onLoad={handleLoad}
            />
          </div>
        </div>
      )}
    </div>
  );
}
