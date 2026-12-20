// ============================================================================
// RDP tunnel limits — shared between the rdp-info endpoint and tunnel helpers
// ============================================================================

/** How long a minted tunnel JWT is valid, in seconds. */
export const TUNNEL_TOKEN_TTL_SECONDS = 60;

/** Allowed backend ports. The DMZ relay enforces this again server-side. */
export const TUNNEL_ALLOWED_PORTS = [3389, 5900] as const;

/** Default RDP port when no per-desktop override is present. */
export const TUNNEL_DEFAULT_PORT = 3389;

/** Default VNC port. */
export const TUNNEL_DEFAULT_VNC_PORT = 5900;

/** Supported tunnel protocols. */
export type TunnelProtocol = "rdp" | "vnc";

// NOTE: There is exactly ONE relay (the DMZ relay). The old "home" vs "dc"
// relay-location concept was removed — we don't run a home relay. These
// resolvers read a single pair of env vars and fail loud if unset.

/**
 * Resolves the raw tunnel URL (JWS/HS256 path). Fails loud if the env var is missing.
 */
export function resolveRawTunnelUrl(): string | null {
  return process.env.TUNNEL_DMZ_URL || null;
}

/**
 * Resolves the VNC tunnel URL (JWS/HS256, raw byte pump). Derives from the raw
 * tunnel URL but uses the /vnc-tunnel path.
 *
 * BENCHED 2026-07-27 — no callers. Both routes that used it now refuse
 * protocol="vnc". Kept (it only reads env and mints nothing) so reviving VNC
 * doesn't need this URL derivation rewritten.
 */
export function resolveVncTunnelUrl(): string | null {
  const rawUrl = resolveRawTunnelUrl();
  if (!rawUrl) return null;
  // Replace /rdp-tunnel path with /vnc-tunnel. If URL doesn't have /rdp-tunnel,
  // strip trailing slash and append /vnc-tunnel.
  if (/\/rdp-tunnel\/?$/.test(rawUrl)) {
    return rawUrl.replace(/\/rdp-tunnel\/?$/, "/vnc-tunnel");
  }
  return rawUrl.replace(/\/+$/, "") + "/vnc-tunnel";
}

/**
 * Resolves the IronRDP RDCleanPath tunnel URL (/ironrdp). Derives from the raw
 * tunnel URL (same JWS/HS256 token), just swapping the path. The browser runs
 * IronRDP via WASM and does TLS+NLA itself — the relay only does the RDCleanPath
 * handshake then a raw byte pump. Fails loud if the base env var is missing.
 *
 * BENCHED 2026-07-27 — no callers. Both routes that used it now refuse
 * mode="ironrdp". Kept (it only reads env and mints nothing) so reviving the
 * IronRDP path doesn't need this URL derivation rewritten.
 */
export function resolveIronRdpTunnelUrl(): string | null {
  const rawUrl = resolveRawTunnelUrl();
  if (!rawUrl) return null;
  if (/\/rdp-tunnel\/?$/.test(rawUrl)) {
    return rawUrl.replace(/\/rdp-tunnel\/?$/, "/ironrdp");
  }
  return rawUrl.replace(/\/+$/, "") + "/ironrdp";
}

/**
 * Resolves the guac tunnel URL (JWE path). Fails loud if the env var is missing.
 */
export function resolveGuacTunnelUrl(): string | null {
  return process.env.TUNNEL_DMZ_GUAC_URL || null;
}

/**
 * Resolves the WASM-bridge tunnel URL. Like guac it's a server-side decoder
 * (native FreeRDP on the DMZ) and carries creds in a JWE — but it forwards
 * encoded RemoteFX tiles for the browser to decode in WASM. It's its own service
 * (own env var), not a path on the relay. Fails soft (null).
 */
export function resolveBridgeTunnelUrl(): string | null {
  return process.env.TUNNEL_DMZ_BRIDGE_URL || null;
}

/** Max length of a hostname we're willing to put in a tunnel token. */
export const TUNNEL_HOSTNAME_MAX_LENGTH = 255;

/** Max length of the Windows sign-in name we store for occupancy display (DOMAIN\user). */
export const TUNNEL_OS_USERNAME_MAX_LENGTH = 255;

/** Minimum length we require for the HMAC secret. Anything shorter is refused. */
export const TUNNEL_HMAC_SECRET_MIN_LENGTH = 32;

// ---------------------------------------------------------------------------
// Guacamole (browser) mode — JWE-based token for credentials-carrying tokens
// ---------------------------------------------------------------------------

/** Minimum length we require for the base64-encoded JWE key (32 bytes → 44 chars). */
export const TUNNEL_ENC_KEY_MIN_B64_LENGTH = 43;

/** How long a minted guac-mode JWE is valid, in seconds. Same TTL as raw. */
export const TUNNEL_GUAC_TOKEN_TTL_SECONDS = 60;

/** Default display width for browser-side Guacamole sessions. */
export const TUNNEL_GUAC_DEFAULT_WIDTH = 1920;

/** Default display height for browser-side Guacamole sessions. */
export const TUNNEL_GUAC_DEFAULT_HEIGHT = 1080;

/** Default DPI. */
export const TUNNEL_GUAC_DEFAULT_DPI = 96;

/** Default RDP security mode. Matches Windows 10/11 default. */
export const TUNNEL_GUAC_DEFAULT_SECURITY = "nla";

/** Whether we tell guacd to ignore RDP certificate errors by default. */
export const TUNNEL_GUAC_IGNORE_CERT_DEFAULT = true;

// ---------------------------------------------------------------------------
// RDP quality presets (browser / guacd server-side render)
// ---------------------------------------------------------------------------
//
// ONE knob bundles the perf-relevant guacd settings — resolution + color depth +
// font smoothing — so the connect form shows a single "Quality" choice instead of
// several toggles. Pixel count (resolution) is ~80% of guacd's encode cost; lower
// color depth and disabled font smoothing make each image tile cheaper to compress.
// The relay reads color-depth / font-smoothing out of the token, so tuning these is
// app-side only (no relay redeploy). To change a preset, edit it HERE — one place.

export type RdpQualityPreset = "performance" | "balanced" | "quality";

export interface RdpQualitySettings {
  /** Remote render resolution. Fewer pixels = less guacd encode + bandwidth. */
  width: number;
  height: number;
  /** guacd color-depth: 16 = lighter tiles (mild banding), 32 = full color. */
  colorDepth: 16 | 24 | 32;
  /** ClearType sub-pixel smoothing — crisper text but bulkier, less-compressible tiles. */
  fontSmoothing: boolean;
}

export const RDP_QUALITY_PRESETS: Record<RdpQualityPreset, RdpQualitySettings> = {
  performance: { width: 1280, height: 720, colorDepth: 16, fontSmoothing: false },
  balanced: { width: 1600, height: 900, colorDepth: 32, fontSmoothing: false },
  quality: { width: 1920, height: 1080, colorDepth: 32, fontSmoothing: true },
};

/** Default preset when the client sends none / an unrecognized value. */
export const RDP_QUALITY_DEFAULT: RdpQualityPreset = "balanced";

/** Resolve a (possibly untrusted) preset name to its settings, defaulting safely. */
export function resolveRdpQuality(name: unknown): RdpQualitySettings {
  if (typeof name === "string" && name in RDP_QUALITY_PRESETS) {
    return RDP_QUALITY_PRESETS[name as RdpQualityPreset];
  }
  return RDP_QUALITY_PRESETS[RDP_QUALITY_DEFAULT];
}

// ============================================================================
// WASM route tiers — client-side decode is FIXED at 1920x1080 (lower resolutions
// hit codec edge cases). Instead, the tiers trade DESKTOP POLISH for performance
// using RDP's own performance flags — wallpaper / themes / animations / full-
// window-drag / font-smoothing. Lower tier = less to encode + send = smoother.
// ============================================================================
export type WasmTier = "performance" | "balanced" | "quality";
export interface WasmPerfFlags {
  wallpaper: boolean;     // desktop background image
  themes: boolean;        // visual styles
  menuAnims: boolean;     // menu/window animations
  windowDrag: boolean;    // show full window contents while dragging
  fonts: boolean;         // font smoothing (ClearType)
}
export const WASM_RESOLUTION = { width: 1920, height: 1080 } as const;
// menuAnims + windowDrag are OFF on ALL tiers — window/menu/min-max animations and
// full-window-drag are pure motion cost with no real value, so we never send them.
// Tiers differ by wallpaper / themes / font-smoothing only.
export const WASM_PERF_TIERS: Record<WasmTier, WasmPerfFlags> = {
  performance: { wallpaper: false, themes: false, menuAnims: false, windowDrag: false, fonts: false },
  balanced:    { wallpaper: false, themes: true,  menuAnims: false, windowDrag: false, fonts: false },
  quality:     { wallpaper: true,  themes: true,  menuAnims: false, windowDrag: false, fonts: true },
};
export const WASM_TIER_DEFAULT: WasmTier = "quality";
export function resolveWasmPerf(name: unknown): WasmPerfFlags {
  const key = (typeof name === "string" && name in WASM_PERF_TIERS ? name : WASM_TIER_DEFAULT) as WasmTier;
  return WASM_PERF_TIERS[key];
}

// ---------------------------------------------------------------------------
// RDP connection type (FreeRDP /network:) — WASM-bridge route only
// ---------------------------------------------------------------------------
//
// Seeds FreeRDP's perf baseline + the server's bitrate budget. Mirrors the
// desktop client's Network toggle EXACTLY (same 4 values, same names). LAN = most
// headroom (best fps on a low-latency link); broadband-low = most conservative.
// The bridge passes this straight through as `/network:<value>`, so it MUST stay in
// FreeRDP's vocabulary and be validated against this set before it reaches a CLI arg.
export type RdpNetworkType = "broadband-low" | "broadband-high" | "wan" | "lan";
export const RDP_NETWORK_TYPES: readonly RdpNetworkType[] = [
  "broadband-low",
  "broadband-high",
  "wan",
  "lan",
] as const;
export const RDP_NETWORK_DEFAULT: RdpNetworkType = "lan";
/** Resolve an untrusted network name to a known FreeRDP connection type (safe default). */
export function resolveRdpNetwork(name: unknown): RdpNetworkType {
  return typeof name === "string" && (RDP_NETWORK_TYPES as readonly string[]).includes(name)
    ? (name as RdpNetworkType)
    : RDP_NETWORK_DEFAULT;
}

// ---------------------------------------------------------------------------
// Clipboard sync limits (browser ↔ remote, text + images only — no files)
// ---------------------------------------------------------------------------

/** Max characters of text we'll sync in either clipboard direction. */
export const TUNNEL_GUAC_CLIPBOARD_MAX_TEXT_CHARS = 1_000_000;

/** Max image payload (bytes) we'll sync in either clipboard direction. */
export const TUNNEL_GUAC_CLIPBOARD_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** Chunk size (characters) when streaming clipboard text to the remote. */
export const TUNNEL_GUAC_CLIPBOARD_CHUNK_CHARS = 4096;

/**
 * WASM viewer: max clipboard text (UTF-8 BYTES) sent to the bridge in one message.
 * Hard ceiling — must stay under the bridge's 64 KiB input buffer
 * (rdp-bridge tf_channels.c BRIDGE_CLIP_MAX_BYTES = 60 KiB). Bigger text is refused,
 * not truncated, so a paste is never silently cut short.
 */
export const WASM_CLIPBOARD_MAX_BYTES = 60 * 1024;

/**
 * WASM viewer: how long Ctrl+V waits for the browser's paste event before sending
 * the keystroke anyway (ms). The text must reach the remote BEFORE the V key, or the
 * remote pastes its old clipboard.
 */
export const WASM_CLIPBOARD_PASTE_WAIT_MS = 150;

/** WASM viewer: gap between sending clipboard text and the V key (ms) — lets the
 *  format list land on the remote first (clipboard and input are separate RDP channels). */
export const WASM_CLIPBOARD_KEY_DELAY_MS = 40;

// ---------------------------------------------------------------------------
// Session limits
// ---------------------------------------------------------------------------
//
// REMOVED: TUNNEL_MAX_CONCURRENT_SESSIONS_PER_USER / _PER_WORKSPACE /
// _PER_DEVICE_TOKEN. They fed a COUNT(*) over desktop_sessions that gated every
// connect — a second occupancy ledger beside the tenant db's
// lease -> occupy -> recycle lifecycle, which already decides who holds what.
// Nothing time-expires an OPENED session row, and its release rides on a
// fire-and-forget relay report plus a client-side disconnect call, so the count
// drifted in one direction only. A cap on a number that never comes down is an
// outage waiting for a quiet enough failure. Occupancy is enforced once now,
// against ground truth. The windows below are lifecycle timers, not caps.

/**
 * Mint window (minutes) — how long a freshly minted session may sit with NO relay
 * "opened" before cleanup treats it as a FAILED connect (bad password / unreachable)
 * and releases its occupancy so the user can retry. Short on purpose: a never-opened
 * session must free the target IP fast. Once the relay confirms open, the row is
 * extended to the reservation grace below.
 */
export const TUNNEL_MINT_WINDOW_MINUTES = 5;

/**
 * Session-row lifetime (minutes) once the relay confirms the pump actually opened. Purely
 * how long the desktop_sessions TELEMETRY row stays live; promoting off the short mint
 * window is what stops a genuine session being reaped as a failed connect.
 *
 * NO LONGER A LIFECYCLE TIMER. This was the "reservation grace": a disconnected box was
 * HELD for this long, then the abandonment sweep recycled it. That clock only started from
 * the relay's close callback, so it ran for REMOTE users and never for a LAN user connecting
 * direct — same action, different outcome, depending on network path. The resume window now
 * lives in VDI_IDLE_RECYCLE_MINUTES and is measured from the guest's OWN idle time, which
 * reads the same for everyone. Keep this >= that value so the telemetry row does not expire
 * while the desktop is still being held.
 */
export const TUNNEL_SESSION_TTL_MINUTES = 1440; // 24h

// ---------------------------------------------------------------------------
// User preferences limits
// ---------------------------------------------------------------------------

/** Max number of saved machines a user can store in preferences. */
export const MAX_SAVED_MACHINES_PER_USER = 20;
