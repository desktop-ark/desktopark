// ============================================================================
// Centralized limits & launcher configuration (single source of truth).
// Mirrored server-side in src-tauri/src/lib.rs — keep the two in lock-step.
// ============================================================================

/** Maximum length for the RDP username input. */
export const RDP_USERNAME_MAX_LENGTH = 255;

/** Maximum length for the RDP password input. */
export const RDP_PASSWORD_MAX_LENGTH = 256;

/**
 * Minimum RDP password length accepted before we'll even attempt a connect.
 *
 * Deliberately 1 (i.e. "not blank") rather than a real policy floor: this client
 * connects to local, workgroup and kiosk accounts as well as domain ones, and a
 * client-side floor that's higher than the target's actual policy would block a
 * VALID login with no way around it. Raise it here — one place — if every target
 * in your estate is domain-joined with a known minimum.
 */
export const RDP_PASSWORD_MIN_LENGTH = 1;

// ── Target (entered in the UI; tunneled through the relay) ──────────────────
/** Default RDP port. */
export const RDP_DEFAULT_PORT = 3389;
/** Maximum length for a host/IP input. */
export const RDP_HOST_MAX_LENGTH = 255;
/** Allowed RDP port range. */
export const RDP_PORT_MIN = 1;
export const RDP_PORT_MAX = 65535;

/** How often we poll the backend to see if the native session is still alive (ms). */
export const CONNECTION_POLL_INTERVAL_MS = 800;

/** How many recent usernames to remember for quick re-entry. */
export const MAX_RECENT_USERS = 5;

/** Maximum number of saved connection profiles. MUST NOT exceed the server's
 *  MAX_SAVED_MACHINES_PER_USER (web/lib/tunnel-limits.ts, currently 20) — the
 *  list is shared with the web Quick Connect and the server rejects the whole
 *  save if the combined list is over its cap. */
export const MAX_PROFILES = 20;

/** Maximum length for a profile name/alias. */
export const PROFILE_ALIAS_MAX_LENGTH = 50;

// ── Web control-plane (auth + entitled desktops) ──────────────────────
/** Server address PRE-FILLED on the sign-in screen. Optional: a build may bake one
 *  in with VITE_API_URL (e.g. https://desktopark.corp.example.com) for a managed
 *  rollout; the published installer leaves it empty and the user types their
 *  server's address. Either way the user can change it, and the address they last
 *  signed in to is remembered (Tauri store, auth.rs). Dev pre-fills the local
 *  server. Never a silent default: with nothing typed, sign-in doesn't start. */
export const DEFAULT_API_URL = import.meta.env.VITE_API_URL
  ?? (import.meta.env.DEV ? "http://localhost:3016" : "");
/** Max length of the server address (src-tauri/src/lib.rs API_URL_MAX_LEN). */
export const API_URL_MAX_LENGTH = 2048;
/** Polling interval for the auth-popup completion check (ms). */
export const AUTH_POLL_INTERVAL_MS = 1_000;
/** Android: after returning from the browser, how long to wait for the sign-in
 *  deep link before re-enabling the Sign in button (ms). */
export const NATIVE_AUTH_RESUME_GRACE_MS = 5_000;
/** How often to re-check session validity (ms). */
export const SESSION_CHECK_INTERVAL_MS = 300_000; // 5 min
/** How often to refresh the entitled-desktop list (ms). */
export const DESKTOP_REFRESH_INTERVAL_MS = 1_200_000; // 20 min
/** Max desktops to request/display. */
export const MAX_DESKTOPS_DISPLAY = 200;
/** Maximum length for the RDP domain input. */
export const RDP_DOMAIN_MAX_LENGTH = 255;

/**
 * REMOVED 2026-07-31: RDP_DOMAIN / VITE_RDP_DOMAIN — the single AD domain baked into each build.
 *
 * Pool sessions get their domain from the SERVER now: it rides back on the lease, resolved from
 * that pool's domain-join account, which is by construction the domain those desktops were
 * actually joined to. It is used verbatim and never exposed as a setting — a pool desktop can
 * only authenticate against the domain it was joined to, so offering a choice could only produce
 * a wrong one. A pool with no join account returns null: a WORKGROUP pool, which signs in with a
 * bare local account and is a perfectly valid configuration.
 *
 * Right per pool instead of right per installer, and one fewer thing that can be wrong in a
 * shipped binary — a tiny string never justified a rebuild.
 *
 * Direct-LAN and manual-relay connects are UNCHANGED: they keep their own user-entered domain
 * field (see RDP_DOMAIN_MAX_LENGTH). Those are admin paths and were deliberately left alone.
 */

// ── Pool auto-routing (direct LAN vs relay) ─────────────────────────────────
/** Budget for the pool direct-path probe (ms): TCP connect + TLS handshake +
 *  cert read against the leased desktop's IP. Small on purpose — a REMOTE user
 *  pays this once per connect before relay fallback, while a LAN user finishes
 *  well inside it. The Rust side clamps to [100, 5000]. */
export const POOL_PROBE_TIMEOUT_MS = 800;

/** Server-stated per-pool routing policy (rides on each lease; missing field
 *  from an older server = "auto"). */
export type PoolConnectMode = "auto" | "relay-only" | "direct-only";

/** localStorage keys. */
export const PREFS_STORAGE_KEY = "desktopark.launcher.prefs";
export const RECENT_USERS_STORAGE_KEY = "desktopark.launcher.recentUsers";
/** LEGACY — where saved profiles lived before they moved server-side (see
 *  hooks/use-profiles.ts). Nothing reads this any more; kept only so any
 *  leftover local data is findable if a one-time migration is ever wanted. */
export const PROFILES_STORAGE_KEY = "desktopark.launcher.profiles";
/** Chosen relay endpoint id (absent = Auto / server default). */
export const RELAY_SELECTION_STORAGE_KEY = "desktopark.launcher.relay";
/** Max relay endpoints to show in the switcher. */
export const MAX_RELAY_ENDPOINTS_DISPLAY = 20;
/** Active workspace id (sent as X-Workspace-Id; absent = the token's default). */
export const ACTIVE_WORKSPACE_STORAGE_KEY = "desktopark.launcher.workspace";
/** Whether the manual Direct/Relay tabs are revealed on this device ("1" = yes).
 *  Absent = hidden: normal users get the pool-only UI. Toggled by the invisible
 *  right-edge hotspot (see QuickConnect). UI-gating only — every server-side
 *  check stands on its own regardless. */
export const ADVANCED_MODES_STORAGE_KEY = "desktopark.launcher.advancedModes";
/** Clicks on the invisible right-edge hotspot needed to toggle Direct/Relay
 *  visibility, and how close together they must land. >1 so a stray click near
 *  the window edge can't flash admin tabs at a normal user. */
export const SECRET_TOGGLE_CLICKS = 3;
export const SECRET_TOGGLE_WINDOW_MS = 1500;

export type Codec = "progressive" | "rfx" | "h264" | "bitmap";
export type Perf = "speed" | "quality";
/** RDP connection type — seeds the server's bitrate budget + FreeRDP perf
 *  baseline. Higher = more headroom (better fps on a good link). */
export type NetworkType = "broadband-low" | "broadband-high" | "wan" | "lan";
/** Manual IP-session transport. "relay" = tunnel through the DMZ relay (works
 *  anywhere it's reachable). "direct" = no relay/token/loopback — sdl-freerdp
 *  connects straight to host:port; LAN / internal-IP only. Persisted per-profile. */
export type ConnectionMode = "relay" | "direct";

/** Top-level connect method chosen in Quick Connect. "direct"/"relay" drive a
 *  manual IP session (a ConnectionMode); "pools" shows the entitled pool list
 *  instead of the manual form. Replaces the old Quick-Connect/Pools tab bar. */
export type ConnectMode = "direct" | "relay" | "pools";

/** Canonical GUID length (8-4-4-4-12). */
export const RDP_GUID_LENGTH = 36;
/** How the remote display fits the client window. Dynamic and Smart are two
 *  mutually-exclusive strategies, so this is a single choice — not toggles. */
export type Sizing = "dynamic" | "smart" | "off";

/** Requested remote desktop resolution for a WINDOWED session (ignored under
 *  Fullscreen/Use-all-monitors, which derive their size from the monitor(s)).
 *  "auto" = match the local primary monitor; the rest are fixed common sizes.
 *  The Rust side validates against exactly this set (no arg injection). */
export type Resolution =
  | "auto"
  | "1280x720"
  | "1920x1080"
  | "2560x1440"
  | "3840x2160";

export interface LauncherPrefs {
  codec: Codec;
  perf: Perf;
  fullscreen: boolean;
  /** Span the session across all local monitors (FreeRDP /multimon). */
  multimon: boolean;
  sizing: Sizing;
  /** Windowed remote-desktop resolution (see Resolution). */
  resolution: Resolution;
  network: NetworkType;
  /** Show the perf HUD (green metrics strip, top-left of the session window). */
  showMetrics: boolean;
  /** Use Cisco's OpenH264, downloaded from Cisco at runtime (src-tauri/src/openh264.rs).
   *  Cisco's binary license requires that the user can turn it off and on again,
   *  with OPENH264_ATTRIBUTION shown next to the control. Device-level: loading a
   *  saved profile never changes it. */
  openh264: boolean;
}

export const DEFAULT_PREFS: LauncherPrefs = {
  codec: "progressive",
  perf: "quality",
  fullscreen: false,
  multimon: false,
  // Leanest sizing: keep the negotiated resolution, no client-side scaling and
  // no dynamic-resolution channel. The Sizing control is hidden in the UI but
  // the backend still honours this value. (Smart = scaling cost; Dynamic = extra
  // channel + adapts on resize — both heavier than Off.)
  sizing: "off",
  // Auto = match the local primary monitor for windowed sessions (replaces the
  // old hardcoded 1920x1080). Ignored when Fullscreen/multimon are on.
  resolution: "auto",
  // LAN = most bitrate headroom (best fps on a low-latency link). Was pinned to
  // broadband-low, which throttled video to ~1fps even with idle CPU/bandwidth.
  network: "lan",
  // Perf HUD OFF for customer releases (end users shouldn't see the debug strip).
  // Flip to true only for internal perf-tuning builds.
  showMetrics: false,
  // On by default; the user can turn it off (Cisco binary license condition).
  openh264: true,
};

/** Exact attribution Cisco's OpenH264 binary license requires wherever the user
 *  enables or disables the codec. Do not reword. */
export const OPENH264_ATTRIBUTION = "OpenH264 Video Codec provided by Cisco Systems, Inc.";

/** A saved preset: name + target (host/port) + username + display prefs.
 *  Passwords are NEVER stored. */
export interface Profile {
  id: string;
  alias: string;
  /** Relay vs direct connection path. Optional for back-compat with profiles
   *  saved before direct mode existed (treated as "relay" when absent). */
  connectionMode?: ConnectionMode;
  /** An IP/hostname. */
  host: string;
  port: number;
  username: string;
  prefs: LauncherPrefs;
}

/** A segmented-control option, with an optional hover hint for jargon-y choices. */
export interface SegOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

export const CONNECT_MODE_OPTIONS: SegOption<ConnectMode>[] = [
  {
    value: "direct",
    label: "Direct (LAN)",
    hint: "Dial the target IP straight on the local network — no relay (host must be reachable)",
  },
  {
    value: "relay",
    label: "Relay (DMZ)",
    hint: "Tunnel through the DMZ relay — works from anywhere it's reachable",
  },
  {
    value: "pools",
    label: "Pools",
    hint: "Pick from the desktop pools you're entitled to",
  },
];

/** LAN-only build flag — set `VITE_LAN_ONLY=1` at build time to ship the on-prem
 *  Direct-LAN client. Trims the connect-mode selector to Direct only (Relay/Pools
 *  removed) and defaults the mode to Direct. Unset in the dev/managed builds, so
 *  those stay byte-for-byte unchanged. */
export const LAN_ONLY = import.meta.env.VITE_LAN_ONLY === "1";

/**
 * Pools mode visibility. ON by default since 2026-07-31 — set VITE_ENABLE_POOLS=0 to ship a
 * build without it.
 *
 * It was hidden while the entitlement flow was incomplete: leasing did not check pool
 * membership at all (only the later connect did), so an unentitled user could still reserve
 * desktops out of a pool. Leasing now takes the Windows account and gates on it server-side,
 * and the lease lifecycle behind it is finished — a reservation nobody signs into returns to
 * the pool on its own instead of stranding a desktop.
 *
 * Still purely a UI gate: every server-side check stands on its own regardless of this flag.
 */
export const POOLS_ENABLED = import.meta.env.VITE_ENABLE_POOLS !== "0";

/** Connect modes actually offered in this build. LAN-only ships Direct alone;
 *  Pools appears only when explicitly enabled (see POOLS_ENABLED). */
export const AVAILABLE_CONNECT_MODES: SegOption<ConnectMode>[] = LAN_ONLY
  ? CONNECT_MODE_OPTIONS.filter((o) => o.value === "direct")
  : CONNECT_MODE_OPTIONS.filter((o) => o.value !== "pools" || POOLS_ENABLED);

/** Default connect mode — Direct in LAN-only builds, Relay otherwise (unchanged). */
export const DEFAULT_CONNECT_MODE: ConnectMode = LAN_ONLY ? "direct" : "relay";

export const CODEC_OPTIONS: SegOption<Codec>[] = [
  { value: "progressive", label: "Progressive" },
  {
    value: "h264",
    label: "H.264",
    hint: "GPU-encoded H.264 (AVC444) desktop — bandwidth scales with resolution, so prefer 1080p on relay/WAN sessions; the server falls back to per-region codecs if AVC is unavailable",
  },
  { value: "rfx", label: "RemoteFX" },
  { value: "bitmap", label: "Bitmap" },
];

export const PERF_OPTIONS: SegOption<Perf>[] = [
  { value: "speed", label: "Speed", hint: "Leanest — wallpaper/themes/fonts off for maximum responsiveness" },
  { value: "quality", label: "Quality", hint: "Full static visuals (wallpaper/themes/fonts); motion cost off (outline drag, no animations)" },
];

export const NETWORK_OPTIONS: SegOption<NetworkType>[] = [
  { value: "broadband-low", label: "BB Low", hint: "Most conservative bitrate — smoothest on a slow/lossy link, but throttles video hard" },
  { value: "broadband-high", label: "BB High", hint: "Moderate bitrate budget — a balanced step up from BB Low" },
  { value: "wan", label: "WAN", hint: "High-bandwidth, latency-tolerant profile for remote links" },
  { value: "lan", label: "LAN", hint: "Most headroom / best fps on a low-latency link (may re-enable some animations)" },
];

export const RESOLUTION_OPTIONS: SegOption<Resolution>[] = [
  { value: "auto", label: "Auto", hint: "Match your monitor's resolution (windowed sessions)" },
  { value: "1280x720", label: "720p", hint: "1280 × 720" },
  { value: "1920x1080", label: "1080p", hint: "1920 × 1080 (Full HD)" },
  { value: "2560x1440", label: "1440p", hint: "2560 × 1440 (QHD)" },
  { value: "3840x2160", label: "4K", hint: "3840 × 2160 (2160p UHD)" },
];

export const SIZING_OPTIONS: SegOption<Sizing>[] = [
  {
    value: "dynamic",
    label: "Dynamic",
    hint: "Remote resolution follows the window size (crisp; needs server support)",
  },
  { value: "smart", label: "Smart", hint: "Scale the remote image to fit the window (may soften)" },
  { value: "off", label: "Off", hint: "Keep the remote's fixed resolution" },
];
