// ============================================================================
// VDI pool entitlement — which users may claim from which pool (SERVER-SIDE).
//
// IDENTITY = os_username, the WINDOWS sign-in name the user logs into the desktop
// with. NOT the app's OAuth email: that exists only to authenticate API callers and
// has no relationship to the Windows account (there is no mapping between them, by
// design). The username is checked at CONNECT time, where the connect form already
// supplies it — see ensureManagedAssignment in broker.ts.
//
// Pure DB over vdi_pool_members. The admin API routes call add/remove/list; the
// broker calls isUserEntitled before handing over a desktop. All ops are
// workspace-scoped (row-level isolation) and removes are SOFT (deleted_at).
//
// Every read AND write normalizes through normalizeOsUsername(), so `jdoe`,
// `CORP\jdoe` and `jdoe@corp.com` all resolve to the one stored row.
// ============================================================================

import { query, queryOne } from "@/lib/db";
import { normalizeOsUsername } from "@/lib/validation";

export interface PoolMemberContext {
  dbIdentifier: string;
  workspace: string;
}

export interface PoolMember {
  osUsername: string;
  createdBy: string;
  createdAt: string;
}

interface PoolMemberRow {
  os_username: string;
  created_by: string;
  created_at: string;
}

/**
 * True if the WINDOWS user has an active entitlement to the pool.
 * A blank/unusable username is ALWAYS false — never an implicit allow.
 */
export async function isUserEntitled(
  ctx: PoolMemberContext,
  poolId: string,
  osUsername: string
): Promise<boolean> {
  const user = normalizeOsUsername(osUsername);
  if (!user) return false;
  const row = await queryOne<{ ok: number }>(
    `SELECT 1 AS ok
       FROM vdi_pool_members
      WHERE workspace = $1 AND pool_id = $2 AND os_username = $3 AND deleted_at IS NULL
      LIMIT 1`,
    [ctx.workspace, poolId, user],
    ctx.dbIdentifier
  );
  return !!row;
}

/** List a pool's entitled members (bounded by `limit`). */
export async function listPoolMembers(
  ctx: PoolMemberContext,
  poolId: string,
  limit: number
): Promise<PoolMember[]> {
  const rows = await query<PoolMemberRow>(
    `SELECT os_username, created_by, created_at
       FROM vdi_pool_members
      WHERE workspace = $1 AND pool_id = $2 AND deleted_at IS NULL
      ORDER BY created_at ASC
      LIMIT $3`,
    [ctx.workspace, poolId, limit],
    ctx.dbIdentifier
  );
  return rows.map((r) => ({
    osUsername: r.os_username,
    createdBy: r.created_by,
    createdAt: r.created_at,
  }));
}

export interface WorkspaceEntitlementRow {
  osUsername: string;
  poolId: string;
  poolName: string;
  createdAt: string;
}

/**
 * Workspace-wide entitlement listing for the Access tab: every active (user, pool)
 * pair joined to its pool name, in ONE query (never per-pool — no N+1). Both tables
 * are workspace-scoped for row-level isolation; soft-deleted members and pools are
 * excluded. Bounded by `limit`.
 */
export async function listWorkspaceEntitlements(
  ctx: PoolMemberContext,
  limit: number
): Promise<WorkspaceEntitlementRow[]> {
  const rows = await query<{
    os_username: string;
    pool_id: string;
    pool_name: string;
    created_at: string;
  }>(
    `SELECT m.os_username, m.pool_id, p.name AS pool_name, m.created_at
       FROM vdi_pool_members m
       JOIN vdi_pools p
         ON p.id = m.pool_id
        AND p.workspace = m.workspace
        AND p.deleted_at IS NULL
      WHERE m.workspace = $1
        AND m.deleted_at IS NULL
      ORDER BY m.os_username ASC, p.name ASC
      LIMIT $2`,
    [ctx.workspace, limit],
    ctx.dbIdentifier
  );
  return rows.map((r) => ({
    osUsername: r.os_username,
    poolId: r.pool_id,
    poolName: r.pool_name,
    createdAt: r.created_at,
  }));
}

export interface EntitledPoolRow {
  id: string;
  name: string;
  description: string;
  assignmentModel: "pooled" | "personal";
  enabled: boolean;
}

/**
 * The pools a given WINDOWS user may connect to. One JOIN of that user's active
 * entitlements to their (enabled, non-deleted) pools — never a per-pool loop.
 * Workspace-scoped for row-level isolation; soft-deleted members and pools are
 * excluded. Bounded by `limit`.
 *
 * NOT reachable from the web launcher: that surface has only an OAuth session, and
 * an email can't be turned into a Windows username. It stays for callers that DO
 * know the username (the connect path), and returns nothing for a blank one.
 */
export async function listEntitledPools(
  ctx: PoolMemberContext,
  osUsername: string,
  limit: number
): Promise<EntitledPoolRow[]> {
  const user = normalizeOsUsername(osUsername);
  if (!user) return [];
  const rows = await query<{
    id: string;
    name: string;
    description: string | null;
    assignment_model: string;
    enabled: boolean;
  }>(
    `SELECT p.id, p.name, p.description, p.assignment_model, p.enabled
       FROM vdi_pool_members m
       JOIN vdi_pools p
         ON p.id = m.pool_id
        AND p.workspace = m.workspace
        AND p.deleted_at IS NULL
      WHERE m.workspace = $1
        AND m.os_username = $2
        AND m.deleted_at IS NULL
      ORDER BY p.name ASC
      LIMIT $3`,
    [ctx.workspace, user, limit],
    ctx.dbIdentifier
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description ?? "",
    assignmentModel: r.assignment_model === "personal" ? "personal" : "pooled",
    enabled: r.enabled,
  }));
}

export async function countPoolMembers(
  ctx: PoolMemberContext,
  poolId: string
): Promise<number> {
  const row = await queryOne<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM vdi_pool_members
      WHERE workspace = $1 AND pool_id = $2 AND deleted_at IS NULL`,
    [ctx.workspace, poolId],
    ctx.dbIdentifier
  );
  return row?.cnt ?? 0;
}

/**
 * Entitle a WINDOWS user to a pool. Idempotent: returns added=false if an active
 * membership already exists. (Soft-deleted rows don't conflict — the partial
 * unique index only guards the active set — so a fresh active row is inserted on
 * re-add, which is fine.)
 */
export async function addPoolMember(
  ctx: PoolMemberContext,
  poolId: string,
  osUsername: string,
  createdBy: string
): Promise<{ added: boolean }> {
  const user = normalizeOsUsername(osUsername);
  if (!user) throw new Error("addPoolMember: empty os_username");
  const existing = await queryOne<{ id: string }>(
    `SELECT id FROM vdi_pool_members
      WHERE workspace = $1 AND pool_id = $2 AND os_username = $3 AND deleted_at IS NULL
      LIMIT 1`,
    [ctx.workspace, poolId, user],
    ctx.dbIdentifier
  );
  if (existing) return { added: false };

  const rows = await query<{ id: string }>(
    `INSERT INTO vdi_pool_members (workspace, pool_id, os_username, created_by)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [ctx.workspace, poolId, user, createdBy.toLowerCase()],
    ctx.dbIdentifier
  );
  console.log(
    `[API CALL] addPoolMember workspace=${ctx.workspace} pool=${poolId} osUser=${user} added=${rows.length > 0} rows=${rows.length}`
  );
  return { added: rows.length > 0 };
}

/** Remove a Windows user's entitlement (soft-delete). True if one was removed. */
export async function removePoolMember(
  ctx: PoolMemberContext,
  poolId: string,
  osUsername: string
): Promise<boolean> {
  const user = normalizeOsUsername(osUsername);
  if (!user) throw new Error("removePoolMember: empty os_username");
  const rows = await query<{ id: string }>(
    `UPDATE vdi_pool_members
        SET deleted_at = now()
      WHERE workspace = $1 AND pool_id = $2 AND os_username = $3 AND deleted_at IS NULL
      RETURNING id`,
    [ctx.workspace, poolId, user],
    ctx.dbIdentifier
  );
  console.log(
    `[API CALL] removePoolMember workspace=${ctx.workspace} pool=${poolId} osUser=${user} removed=${rows.length > 0} rows=${rows.length}`
  );
  return rows.length > 0;
}
