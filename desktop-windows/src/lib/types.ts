// ============================================================================
// Desktop types — subset needed for the entitled-desktop list + connect flow.
// This client launches sdl-freerdp over the WSS tunnel instead of rendering in-app.
// ============================================================================

export type ProviderType = "ras" | "aws-workspaces" | "azure-avd";

/**
 * One entry in the server-side `savedMachines` list
 * (workspace_members.preferences JSONB, via /api/user/preferences).
 *
 * SHARED with the web Quick Connect, which is why this is a superset of what
 * this client uses: `protocol: "vnc"` entries and the VNC/decode fields are
 * web-only and must be preserved untouched on write — see use-profiles.ts.
 * `connectionMode` and `prefs` are the desktop client's additions; the web
 * ignores them.
 */
export interface SavedMachine {
  id: string;
  alias: string;
  protocol: "rdp" | "vnc";
  host: string;
  port?: number;
  rdpUsername?: string;
  rdpDomain?: string;
  vncUsername?: string;
  decodeMode?: "server" | "client" | "wasm";
  enableProgressive?: boolean;
  connectionMode?: "relay" | "direct";
  prefs?: Partial<import("./config").LauncherPrefs>;
}

/** GET /api/user/preferences — only the keys this client reads. */
export interface UserPreferences {
  savedMachines?: SavedMachine[];
}

export type DesktopStatus =
  | "running"
  | "stopped"
  | "provisioning"
  | "error"
  | "unknown"
  | "starting"
  | "stopping"
  | "terminated";

export interface Desktop {
  id: string;
  name: string;
  description: string;
  status: DesktopStatus;
  enabled: boolean;
  cpuLoad: number | null;
  memoryUsage: number | null;
  diskUsage: number | null;
  activeSessions: number;
  maxSessions: number;
  os: string | null;
  providerData?: Record<string, unknown>;
}

/** A pool the signed-in user is entitled to (GET /api/pools/mine). */
export interface EntitledPool {
  id: string;
  name: string;
  description: string;
  assignmentModel: "pooled" | "personal";
  enabled: boolean;
  /** Ready-to-lease desktops currently available in the pool. */
  available: number;
  /** The desktop already assigned to this Windows account in this pool (null =
   *  none). A used desktop never returns to the pool, so `available` says
   *  nothing about a returning user's reconnect — this does. Advisory only; the
   *  lease re-derives the real assignment server-side. Optional for back-compat
   *  with a server that predates the field. */
  yourDesktopName?: string | null;
}

/** Result of leasing a desktop from a pool (POST /api/pools/:id/lease). */
export interface LeaseResult {
  desktopId: string;
  desktopName: string;
  assignmentModel: "pooled" | "personal";
  reused: boolean;
  /**
   * The AD domain this desktop signs in against, decided SERVER-SIDE from the pool's
   * domain-join account. Used verbatim — never typed, never editable, never shown as a setting:
   * a pool desktop can only authenticate against the domain it was joined to.
   *
   * null = workgroup pool. Sign in with the bare account, no domain qualifier.
   */
  domain: string | null;
  /** Last-known IP of the desktop we were given. Logged on connect so a failure names a
   *  machine you can actually go look at. May be null if the snapshot has no IP yet. */
  ipAddress: string | null;
  /**
   * Per-pool routing policy, stated by the SERVER with each lease:
   *  - "auto" (default): probe the desktop's IP and dial direct when reachable AND the
   *    RDP cert names this exact desktop; anything else falls back to the relay.
   *  - "relay-only": never probe, always relay.
   *  - "direct-only": LAN dial with NO relay fallback (on-prem estates).
   * Optional for back-compat with a server that predates the field (treated as "auto").
   */
  connectMode?: "auto" | "relay-only" | "direct-only";
}

export interface ProviderMetrics {
  totalDesktops: number;
  onlineDesktops: number;
  totalSessions: number;
  activeSessions: number;
  publishedApps: number;
  providerDisplayName: string;
  extra?: Record<string, unknown>;
}

export interface RdpConnectionInfo {
  /** wss:// URL of the DMZ tunnel endpoint. */
  tunnelUrl: string;
  /** Short-lived HMAC-signed JWT that authorizes the tunnel. */
  token: string;
  /** Human-readable desktop name for logging/UI. */
  desktopName: string;
  /** Token lifetime in seconds. */
  expiresIn: number;
  /**
   * Server-side session row id. Written before the RDP handshake, so a failed
   * connect must release it (via /api/tunnel/disconnect) or it holds a
   * concurrency slot until the server-side timeout.
   */
  sessionId?: string;
}

/** A workspace the signed-in user belongs to (GET /api/workspaces). Powers the
 *  header workspace switcher; the chosen id is sent as X-Workspace-Id. */
export interface Workspace {
  id: string;
  name: string;
  slug: string;
  role: string;
}

/** A relay endpoint the workspace can tunnel through (GET /api/relays).
 *  East/West/backup etc. The client only ever sends the `id` back on connect;
 *  the server owns the actual wss:// URL and re-validates the id per workspace. */
export interface RelayEndpoint {
  id: string;
  /** Human label shown in the switcher, e.g. "East", "West", "Backup". */
  label: string;
  /** Optional region tag (shown as a hover hint). */
  region?: string | null;
  /** The server's default pick when the user hasn't chosen one. */
  isDefault: boolean;
}
