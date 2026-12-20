// ============================================================================
// Machine keys — per-workspace credentials for on-prem MACHINES (not people).
//
// Replaces the single global VDI_INTERNAL_SECRET for anything that runs on a
// customer's own hardware. The global secret authenticated every agent and relay
// for EVERY tenant, and check-in took the tenant from the request body — so
// whoever held it (any customer with root on their agent box) could act as any
// workspace. A machine key instead IS the identity: the server derives the
// workspace (and cluster / relay) from the key row and never from the body.
//
// TWO KINDS:
//   'agent' — an on-prem provider agent (Proxmox / Hyper-V). Bound to ONE
//             cluster_id in ONE workspace. Usable only on the agent routes.
//   'relay' — a DMZ relay's session-event callback. Bound to ONE relay_endpoints
//             row; may only touch that workspace's sessions.
//
// Plaintext is returned ONCE at mint and never stored — only its sha256. Keys do
// not expire (an agent has nobody to re-auth it); revocation is the kill switch.
// The global secret stays valid ONLY for our own infrastructure (Service Bus
// scheduler, lab agents) and must never be handed to a customer.
// ============================================================================

import { randomBytes } from "crypto";
import { systemQuery, systemQueryOne, systemExecuteCounted } from "@/lib/db";
import { hashToken } from "@/lib/desktop-tokens";
import { MACHINE_KEY_LIMITS } from "@/lib/machine-key-limits";

export type MachineKeyKind = "agent" | "relay";

/** Prefixes make a key's kind recognisable in a config file and route the auth check. */
const KEY_PREFIX: Record<MachineKeyKind, string> = { agent: "dak_", relay: "drk_" };

/** True when a presented secret is shaped like a machine key (vs the legacy global secret). */
export function looksLikeMachineKey(presented: string): boolean {
  return presented.startsWith(KEY_PREFIX.agent) || presented.startsWith(KEY_PREFIX.relay);
}

/** Identity resolved from a valid machine key. Everything here comes from the DB row. */
export interface MachineIdentity {
  keyId: string;
  kind: MachineKeyKind;
  workspaceId: string;
  workspace: string; // slug
  dbIdentifier: string;
  clusterId: string | null; // agent keys only
  relayEndpointId: string | null; // relay keys only
}

export interface MachineKeySummary {
  id: string;
  kind: MachineKeyKind;
  label: string;
  clusterId: string | null;
  relayEndpointId: string | null;
  relayLabel: string | null;
  keyPrefix: string;
  createdAt: string;
  createdBy: string | null;
  lastUsedAt: string | null;
}

export class MachineKeyLimitError extends Error {
  constructor(public readonly current: number) {
    super("Machine key limit reached");
    this.name = "MachineKeyLimitError";
  }
}

/** Thrown when a relay key names a relay that isn't a live endpoint of the workspace. */
export class MachineKeyTargetError extends Error {}

/**
 * Mint a machine key. Caller must be a workspace admin (checked by the route).
 *
 * ONE statement: the cap check, the relay-ownership check and the insert run
 * together, so two concurrent mints can't both see room, and a relay id from
 * another workspace inserts nothing.
 */
export async function createMachineKey(params: {
  workspaceId: string;
  kind: MachineKeyKind;
  label: string;
  clusterId: string | null;
  relayEndpointId: string | null;
  createdBy: string;
}): Promise<{ id: string; key: string }> {
  const { workspaceId, kind, label, clusterId, relayEndpointId, createdBy } = params;

  const secret = randomBytes(MACHINE_KEY_LIMITS.SECRET_BYTES).toString("base64url");
  const plaintext = `${KEY_PREFIX[kind]}${secret}`;
  // Admin-visible hint so a key in a config file can be matched to its row.
  const keyPrefix = plaintext.slice(0, KEY_PREFIX[kind].length + 6);

  const rows = await systemQuery<{ id: string | null; live: number; relay_ok: boolean }>(
    `WITH live AS (
       SELECT COUNT(*)::int AS n FROM machine_keys
        WHERE workspace_id = $1::uuid AND revoked_at IS NULL
     ),
     relay AS (
       SELECT EXISTS (
         SELECT 1 FROM relay_endpoints
          WHERE id = $5::uuid AND workspace_id = $1::uuid AND deleted_at IS NULL
       ) AS ok
     ),
     ins AS (
       INSERT INTO machine_keys
         (workspace_id, kind, label, cluster_id, relay_endpoint_id, key_hash, key_prefix, created_by)
       SELECT $1::uuid, $2::text, $3::text, $4::text, $5::uuid, $6::text, $7::text, $8::text
        WHERE (SELECT n FROM live) < $9::int
          AND ($2::text <> 'relay' OR (SELECT ok FROM relay))
       RETURNING id
     )
     SELECT (SELECT id FROM ins) AS id, (SELECT n FROM live) AS live, (SELECT ok FROM relay) AS relay_ok`,
    [
      workspaceId,
      kind,
      label.trim(),
      clusterId,
      relayEndpointId,
      hashToken(plaintext),
      keyPrefix,
      createdBy.toLowerCase(),
      MACHINE_KEY_LIMITS.MAX_ACTIVE_PER_WORKSPACE,
    ]
  );
  const row = rows[0];
  if (!row?.id) {
    if (kind === "relay" && !row?.relay_ok) throw new MachineKeyTargetError("Relay not found");
    throw new MachineKeyLimitError(row?.live ?? 0);
  }
  console.log(
    `[MACHINE_KEY] Minted ${kind} key ${keyPrefix}… "${label.trim()}" (workspace=${workspaceId}, by=${createdBy}) — 1 row written`
  );
  return { id: row.id, key: plaintext };
}

/** Live keys for the admin list. Never returns the hash. */
export async function listMachineKeys(workspaceId: string): Promise<MachineKeySummary[]> {
  const rows = await systemQuery<{
    id: string;
    kind: MachineKeyKind;
    label: string;
    cluster_id: string | null;
    relay_endpoint_id: string | null;
    relay_label: string | null;
    key_prefix: string;
    created_at: Date;
    created_by: string | null;
    last_used_at: Date | null;
  }>(
    `SELECT mk.id, mk.kind, mk.label, mk.cluster_id, mk.relay_endpoint_id,
            re.label AS relay_label, mk.key_prefix, mk.created_at, mk.created_by, mk.last_used_at
       FROM machine_keys mk
       LEFT JOIN relay_endpoints re
         ON re.id = mk.relay_endpoint_id AND re.workspace_id = mk.workspace_id AND re.deleted_at IS NULL
      WHERE mk.workspace_id = $1::uuid AND mk.revoked_at IS NULL
      ORDER BY mk.created_at DESC
      LIMIT $2::int`,
    [workspaceId, MACHINE_KEY_LIMITS.LIST_MAX_ROWS]
  );
  console.log(`[MACHINE_KEY] Listed ${rows.length} key(s) for workspace ${workspaceId}`);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    label: r.label,
    clusterId: r.cluster_id,
    relayEndpointId: r.relay_endpoint_id,
    relayLabel: r.relay_label,
    keyPrefix: r.key_prefix,
    createdAt: new Date(r.created_at).toISOString(),
    createdBy: r.created_by,
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  }));
}

/** Soft-revoke (sets revoked_at; row kept for audit). Workspace-scoped. */
export async function revokeMachineKey(id: string, workspaceId: string): Promise<boolean> {
  // RETURNING + executeCounted — a bare UPDATE reports 0 through the gateway.
  const affected = await systemExecuteCounted(
    `UPDATE machine_keys SET revoked_at = now()
      WHERE id = $1::uuid AND workspace_id = $2::uuid AND revoked_at IS NULL
      RETURNING id`,
    [id, workspaceId]
  );
  console.log(`[MACHINE_KEY] Revoke id=${id.slice(0, 8)} workspace=${workspaceId} — ${affected} row(s) updated`);
  return affected > 0;
}

/**
 * Resolve a presented key to its identity, or null. ONE round trip: the lookup,
 * the relay-still-exists check and the (throttled) last_used_at stamp share a
 * statement. A relay key whose endpoint was deleted stops working with it.
 */
export async function authenticateMachineKey(presented: string): Promise<MachineIdentity | null> {
  const row = await systemQueryOne<{
    id: string;
    kind: MachineKeyKind;
    workspace_id: string;
    slug: string;
    db_identifier: string;
    cluster_id: string | null;
    relay_endpoint_id: string | null;
  }>(
    `WITH k AS (
       SELECT mk.id, mk.kind, mk.workspace_id, w.slug, w.db_identifier,
              mk.cluster_id, mk.relay_endpoint_id
         FROM machine_keys mk
         JOIN workspaces w ON w.id = mk.workspace_id
         LEFT JOIN relay_endpoints re
           ON re.id = mk.relay_endpoint_id AND re.workspace_id = mk.workspace_id
          AND re.deleted_at IS NULL
        WHERE mk.key_hash = $1::text AND mk.revoked_at IS NULL
          AND (mk.kind = 'agent' OR re.id IS NOT NULL)
     ),
     touch AS (
       UPDATE machine_keys SET last_used_at = now()
        WHERE id = (SELECT id FROM k)
          AND (last_used_at IS NULL OR last_used_at < now() - make_interval(secs => $2::int))
       RETURNING 1
     )
     SELECT k.*, (SELECT COUNT(*) FROM touch) AS touched FROM k`,
    [hashToken(presented), MACHINE_KEY_LIMITS.LAST_USED_WRITE_INTERVAL_SECONDS]
  );
  if (!row) return null;
  return {
    keyId: row.id,
    kind: row.kind,
    workspaceId: row.workspace_id,
    workspace: row.slug,
    dbIdentifier: row.db_identifier,
    clusterId: row.cluster_id,
    relayEndpointId: row.relay_endpoint_id,
  };
}
