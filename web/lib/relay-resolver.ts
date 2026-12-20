import { systemQuery } from "@/lib/db";

// Which raw-relay path a session needs. All three live on the SAME relay host,
// so we just append the path to the workspace's wss_base_url.
//
// BENCHED 2026-07-27: only "rdp" is reachable now — the routes refuse VNC and
// IronRDP before they get here. The other two kinds are kept in the map so the
// relay path contract stays documented in one place and reviving either feature
// is a route-level change only.
export type RelayPathKind = "rdp" | "vnc" | "ironrdp";

const PATH_BY_KIND: Record<RelayPathKind, string> = {
  rdp: "/rdp-tunnel",
  vnc: "/vnc-tunnel",
  ironrdp: "/ironrdp",
};

/** Thrown when the client explicitly picked a relay id that isn't valid for the
 *  workspace. We never silently substitute another relay for an explicit pick. */
export class RelayUnavailableError extends Error {}

/**
 * How a relay endpoint verifies tokens (relay_endpoints.token_mode):
 *   'eddsa'        — per-relay: the web signs with an Ed25519 key that never leaves
 *                    Vercel, `aud` = the relay's id. The relay holds only the public
 *                    key, so a customer-hosted relay can mint nothing. Raw tunnel only.
 *   'legacy-hs256' — the old shared TUNNEL_HMAC_SECRET / TUNNEL_ENC_KEY pair. Our
 *                    own pre-existing relays only; a token for one is valid on all.
 */
export type RelayTokenMode = "eddsa" | "legacy-hs256";

export interface ResolvedRelay {
  id: string;
  tokenMode: RelayTokenMode;
  /** FULL url including the `kind` path. */
  url: string;
}

interface RelayRow {
  id: string;
  wss_base_url: string;
  token_mode: string;
}

/**
 * The workspaces whose relays THIS workspace may use: itself, plus — for a linked
 * GUEST workspace (lib/workspace-links.ts) — its
 * HOST. Same two-sided consent as the agent link: the guest names the host
 * (settings.clusterHostWorkspace) AND the host lists the guest
 * (settings.clusterGuestWorkspaces). Both are SQL-only keys. `p` is the
 * placeholder for the caller's workspace UUID (e.g. "$2").
 */
function relayOwnersSql(p: string): string {
  return `(SELECT ${p}::uuid
           UNION
           SELECT h.id FROM workspaces g
             JOIN workspaces h ON h.slug = g.settings->>'clusterHostWorkspace'
                              AND h.db_identifier = g.db_identifier
            WHERE g.id = ${p}::uuid
              AND COALESCE(h.settings->'clusterGuestWorkspaces', '[]'::jsonb) ? g.slug)`;
}

function toMode(v: string): RelayTokenMode {
  // Unknown values are a data error — refuse rather than guess a key scheme.
  if (v === "eddsa" || v === "legacy-hs256") return v;
  throw new Error(`relay_endpoints.token_mode has unknown value "${v}"`);
}

/**
 * Resolve the relay endpoint a session goes through, honoring an optional
 * client-picked relayEndpointId. Resolution order:
 *   1. relayEndpointId given -> that endpoint (must be enabled + in-workspace).
 *      THROWS RelayUnavailableError if it isn't — an explicit pick is never
 *      silently swapped for a different relay.
 *   2. no id                 -> the workspace default (is_default), else the
 *      lowest-priority enabled endpoint.
 *      A linked GUEST workspace with no relay of its own uses its HOST's
 *      (relayOwnersSql — two-sided link, see lib/workspace-links.ts).
 *   3. no workspace relay     -> THROWS. The wss URL is mandatory per workspace;
 *      there is NO global env fallback (multiple environments → a default would
 *      risk dialing the wrong place).
 *
 * Returns the endpoint id + token mode (the mint needs both: `aud` and the key
 * scheme) and the FULL url. Every query is workspace_id-scoped + soft-delete aware
 * (shared system table).
 */
export async function resolveWorkspaceRelay(
  workspaceId: string | null,
  relayEndpointId: string | null | undefined,
  kind: RelayPathKind
): Promise<ResolvedRelay> {
  const toResolved = (r: RelayRow): ResolvedRelay => ({
    id: r.id,
    tokenMode: toMode(r.token_mode),
    url: r.wss_base_url.replace(/\/+$/, "") + PATH_BY_KIND[kind],
  });

  // Explicit pick: must be an enabled relay in the ACTIVE workspace (workspaceId
  // reflects any X-Workspace-Id override). Invalid → hard error, never silently
  // swapped for a different relay.
  if (workspaceId && relayEndpointId) {
    const rows = await systemQuery<RelayRow>(
      `SELECT id, wss_base_url, token_mode FROM relay_endpoints
        WHERE id = $1 AND workspace_id IN ${relayOwnersSql("$2")} AND deleted_at IS NULL AND enabled = true`,
      [relayEndpointId, workspaceId]
    );
    if (rows.length === 0) {
      throw new RelayUnavailableError("Selected relay is not available");
    }
    return toResolved(rows[0]);
  }

  if (workspaceId) {
    const rows = await systemQuery<RelayRow>(
      // Own relays first; a guest with none falls through to its host's.
      `SELECT id, wss_base_url, token_mode FROM relay_endpoints
        WHERE workspace_id IN ${relayOwnersSql("$1")} AND deleted_at IS NULL AND enabled = true
        ORDER BY (workspace_id = $1::uuid) DESC, is_default DESC, priority ASC, label ASC
        LIMIT 1`,
      [workspaceId]
    );
    if (rows.length > 0) return toResolved(rows[0]);
  }

  // STRICT — the wss URL is mandatory per workspace. With multiple environments a
  // global env default could dial the WRONG place, so there is NO fallback: fail
  // loud. (The client already blocks connect when a workspace has no relay; this
  // is the server-side backstop.)
  throw new RelayUnavailableError("No relay configured for this workspace");
}

interface ServiceRow {
  url: string | null;
  token_mode: string;
}

/**
 * Resolve the browser-service URL (Guacamole `/guac` or WASM-bridge `/bridge`) for
 * a workspace, reading the per-endpoint guac_url / bridge_url column. Mirrors
 * resolveWorkspaceRelay's pick → default order. STRICT: throws if no endpoint
 * or the service URL isn't set — no global env fallback, each environment must be
 * explicit.
 *
 * LEGACY RELAYS ONLY. These services take a credential-carrying JWE that the
 * relay decrypts with the shared TUNNEL_ENC_KEY; an 'eddsa' relay holds no such
 * key (and a per-relay encryption key would let that relay forge JWEs for itself),
 * so an explicit pick of one is refused and the default pick skips them.
 */
export async function resolveWorkspaceServiceUrl(
  workspaceId: string | null,
  relayEndpointId: string | null | undefined,
  service: "guac" | "bridge"
): Promise<string> {
  // Fixed column name from a controlled ternary — never user input (no injection).
  const col = service === "guac" ? "guac_url" : "bridge_url";

  let row: ServiceRow | undefined;
  if (workspaceId && relayEndpointId) {
    const rows = await systemQuery<ServiceRow>(
      `SELECT ${col} AS url, token_mode FROM relay_endpoints
        WHERE id = $1 AND workspace_id IN ${relayOwnersSql("$2")} AND deleted_at IS NULL AND enabled = true`,
      [relayEndpointId, workspaceId]
    );
    if (rows.length === 0) throw new RelayUnavailableError("Selected relay is not available");
    if (toMode(rows[0].token_mode) !== "legacy-hs256") {
      throw new RelayUnavailableError(`${service} is not available on per-workspace key relays`);
    }
    row = rows[0];
  } else if (workspaceId) {
    // No explicit pick (browser) → the highest-priority enabled LEGACY endpoint
    // that actually HAS this service URL set (default first).
    const rows = await systemQuery<ServiceRow>(
      `SELECT ${col} AS url, token_mode FROM relay_endpoints
        WHERE workspace_id IN ${relayOwnersSql("$1")} AND deleted_at IS NULL AND enabled = true AND ${col} IS NOT NULL
          AND token_mode = 'legacy-hs256'
        ORDER BY (workspace_id = $1::uuid) DESC, is_default DESC, priority ASC, label ASC
        LIMIT 1`,
      [workspaceId]
    );
    row = rows[0];
  }

  const url = row?.url?.trim();
  if (!url) {
    throw new RelayUnavailableError(`No ${service} URL configured for this workspace`);
  }
  return url;
}
