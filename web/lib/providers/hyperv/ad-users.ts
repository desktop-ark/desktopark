// ============================================================================
// AD provisioning — create/disable VDI users + per-pool grant groups (SERVER-SIDE).
//
// PHILOSOPHY: we are a PROVISIONER, not a directory manager. Every function here
// ISSUES a one-way command (an agent job) and forgets. We NEVER read AD back, sync,
// or reconcile — what's actually in AD is not our business. The only truth we own is
// our OWN state: broker entitlement (vdi_pool_members) + the pool→grant-group DN
// mapping (our pool config). vdi_ad_users is an ACTION LOG (what we did + our last
// job's outcome), explicitly NON-authoritative and allowed to be stale.
//
// IDENTITY: broker entitlement is keyed on the sAMAccountName (the Windows sign-in
// name), NOT the UPN/email — that's the identity the user presents at connect.
//
// Two access layers a working user needs (both seeded here at create time):
//   1. Broker entitlement — vdi_pool_members (who may LEASE a desktop).
//   2. OS logon right — membership in the pool's AD grant group (a one-time manual
//      GPO maps that group to the desktops' local "Remote Desktop Users").
//
// All ops are workspace-scoped (row-level isolation). No secret is ever stored: the
// admin supplies the initial password, the account is "must change at next logon",
// and the password is redacted from the job payload once the job completes.
// ============================================================================

import { query, queryOne, execute, executeCounted } from "@/lib/db";
import { enqueueJob, type JobContext } from "@/lib/providers/hyperv/jobs";
import { AD_FIELD_LIMITS } from "@/lib/validation";
import {
  VDI_JOB_PRIORITY_ADMIN,
  VDI_AD_JOB_MAX_ATTEMPTS,
  VDI_MAX_AD_USERS_LIST,
} from "@/lib/vdi-broker-limits";

/**
 * A business-rule failure whose message is SAFE to return to the admin client (no
 * secrets / infra / stack detail — just app-level guidance like "provision the group
 * first"). Routes surface these; any OTHER thrown error stays generic + server-logged.
 */
export class AdProvisioningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdProvisioningError";
  }
}

// Default grant-group name derived from the pool name — slugged to the AD-safe
// charset (validateAdGroupName rules), prefixed VDI-, and length-capped. Falls back
// to the pool id when the name has no safe characters.
function defaultGroupName(poolName: string, poolId: string): string {
  const slug = poolName.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const base = slug ? `VDI-${slug}` : `VDI-Pool-${poolId.slice(0, 8)}`;
  return base.slice(0, AD_FIELD_LIMITS.groupName);
}

// ---------------------------------------------------------------------------
// Grant group (one per pool)
// ---------------------------------------------------------------------------

/**
 * Enqueue creation of a pool's AD grant group (idempotent per pool). No-op if the
 * pool already has a group DN, or a create is already in flight. The agent creates
 * the group object and reports its DN back, which completeJob stamps onto the pool.
 * FAILS LOUD if the pool's domain-join account has no group_ou (no silent fallback).
 */
export async function provisionPoolGroup(
  ctx: JobContext,
  poolId: string,
  groupNameOverride: string | null
): Promise<{ enqueued: boolean; groupName: string; reason?: string }> {
  const pool = await queryOne<{
    name: string;
    cluster_id: string | null;
    grant_group_dn: string | null;
    grant_group_name: string | null;
    group_ou: string | null;
  }>(
    `SELECT p.name, p.cluster_id, p.grant_group_dn, p.grant_group_name, d.group_ou
       FROM vdi_pools p
       LEFT JOIN vdi_domain_join_accounts d
         ON d.id = p.domain_join_account_id AND d.workspace = p.workspace AND d.deleted_at IS NULL
      WHERE p.id = $1::uuid AND p.workspace = $2::text AND p.deleted_at IS NULL
      LIMIT 1`,
    [poolId, ctx.workspace],
    ctx.dbIdentifier
  );
  if (!pool) throw new Error("Pool not found");

  // Already provisioned → don't create a second group.
  if (pool.grant_group_dn) {
    return { enqueued: false, groupName: pool.grant_group_name ?? "", reason: "already_provisioned" };
  }
  if (!pool.group_ou) {
    throw new AdProvisioningError("The pool's domain-join account has no group OU (group_ou) configured");
  }

  // Guard against a double-submit while a create is queued/running (lets a FAILED
  // one be retried, since its state is no longer queued/running).
  const inflight = await queryOne<{ id: string }>(
    `SELECT id FROM vdi_provisioning_jobs
      WHERE workspace = $1::text AND pool_id = $2::uuid
        AND job_type = 'create_ad_group' AND state IN ('queued','running')
      LIMIT 1`,
    [ctx.workspace, poolId],
    ctx.dbIdentifier
  );
  if (inflight) {
    return { enqueued: false, groupName: pool.grant_group_name ?? "", reason: "in_flight" };
  }

  const groupName = (groupNameOverride?.trim() || defaultGroupName(pool.name, poolId)).slice(0, AD_FIELD_LIMITS.groupName);

  // Stamp the pending name so the UI can show it before the job finishes.
  await execute(
    `UPDATE vdi_pools SET grant_group_name = $3::text, updated_at = now()
      WHERE id = $1::uuid AND workspace = $2::text AND deleted_at IS NULL`,
    [poolId, ctx.workspace, groupName],
    ctx.dbIdentifier
  );

  await enqueueJob(ctx, {
    jobType: "create_ad_group",
    clusterId: pool.cluster_id,
    poolId,
    payload: { adGroup: { name: groupName, ou: pool.group_ou } },
    priority: VDI_JOB_PRIORITY_ADMIN,
    maxAttempts: VDI_AD_JOB_MAX_ATTEMPTS,
    idempotencyKey: `create_ad_group:${poolId}:${Date.now()}`,
  });

  console.log(`[API CALL] provisionPoolGroup workspace=${ctx.workspace} pool=${poolId} group=${groupName} enqueued=1`);
  return { enqueued: true, groupName };
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export interface CreateAdUserInput {
  sam: string;
  displayName: string;
  password: string;
  mustChangePassword: boolean;
  poolIds: string[];
}

/**
 * Create a VDI user: mint the AD account (agent, with the admin's initial password +
 * must-change), seed its grant-group membership for every selected pool (inline in the
 * create job), AND record our own broker entitlement for each pool. All the DB work is
 * set-based — the entitlement insert uses a single JSONB param, never a per-pool loop.
 *
 * Requires every selected pool to (a) share one domain + user OU, and (b) already have
 * its grant group provisioned. Fails loud otherwise (no silent fallback).
 */
export async function createAdUser(
  ctx: JobContext,
  input: CreateAdUserInput,
  actor: string
): Promise<{ sam: string; upn: string }> {
  const sam = input.sam.trim();
  const displayName = input.displayName.trim();
  const poolIds = [...new Set(input.poolIds.map((p) => p.trim()).filter(Boolean))];
  if (poolIds.length === 0) throw new Error("At least one pool is required");

  // Resolve all selected pools + their domain account (domain + user OU) in ONE query.
  // pool ids arrive as a single JSONB param (asyncpg gateway doesn't bind array params).
  const pools = await query<{
    id: string;
    cluster_id: string | null;
    grant_group_dn: string | null;
    domain: string | null;
    user_ou: string | null;
  }>(
    `SELECT p.id, p.cluster_id, p.grant_group_dn, d.domain, d.user_ou
       FROM vdi_pools p
       LEFT JOIN vdi_domain_join_accounts d
         ON d.id = p.domain_join_account_id AND d.workspace = p.workspace AND d.deleted_at IS NULL
      WHERE p.workspace = $1::text
        AND p.id IN (SELECT pid::uuid FROM jsonb_array_elements_text($2::jsonb) AS pid)
        AND p.deleted_at IS NULL`,
    [ctx.workspace, JSON.stringify(poolIds)],
    ctx.dbIdentifier
  );
  if (pools.length !== poolIds.length) throw new Error("One or more pools not found");

  // A user has ONE UPN + home OU, so all selected pools must share one domain + user OU.
  const domain = pools[0].domain;
  const userOu = pools[0].user_ou;
  if (!domain || !userOu) {
    throw new AdProvisioningError("The pool's domain-join account is missing a domain or user OU");
  }
  if (pools.some((p) => p.domain !== domain || p.user_ou !== userOu)) {
    throw new AdProvisioningError("Selected pools span different domains — create the user per domain");
  }
  // Every pool's grant group must exist so we can seed membership at create time.
  if (pools.some((p) => !p.grant_group_dn)) {
    throw new AdProvisioningError("Provision the grant group for every selected pool first");
  }

  const upn = `${sam}@${domain}`.toLowerCase();
  // DEDUPE group DNs: with a single central grant group shared across pools, a user
  // entitled to N pools would otherwise get the same DN N times → the agent's per-group
  // .Add() throws on the duplicate. One membership per distinct group.
  const groups = [...new Set(pools.map((p) => p.grant_group_dn as string))];
  const clusterId = pools[0].cluster_id;

  // Our action log: one ACTIVE row per sam. Reuse an errored row (retry), else insert.
  const existing = await queryOne<{ id: string; status: string }>(
    `SELECT id, status FROM vdi_ad_users
      WHERE workspace = $1::text AND sam = $2::text AND deleted_at IS NULL LIMIT 1`,
    [ctx.workspace, sam],
    ctx.dbIdentifier
  );
  if (existing && existing.status !== "error") {
    throw new AdProvisioningError("A user with that login already exists");
  }
  if (existing) {
    await execute(
      `UPDATE vdi_ad_users
          SET status = 'provisioning', upn = $3::text, display_name = $4::text,
              error_message = NULL, updated_at = now()
        WHERE id = $1::uuid AND workspace = $2::text`,
      [existing.id, ctx.workspace, upn, displayName],
      ctx.dbIdentifier
    );
  } else {
    await execute(
      `INSERT INTO vdi_ad_users (workspace, sam, upn, display_name, status, created_by)
       VALUES ($1::text, $2::text, $3::text, $4::text, 'provisioning', $5::text)`,
      [ctx.workspace, sam, upn, displayName, actor.toLowerCase()],
      ctx.dbIdentifier
    );
  }

  // Fire the create (agent mints the account + adds it to each grant group inline). The
  // password rides the payload → env-var into PowerShell (never argv) → redacted on
  // completion. idempotencyKey carries a timestamp so a retry after failure isn't blocked.
  await enqueueJob(ctx, {
    jobType: "create_ad_user",
    clusterId,
    payload: {
      adUser: {
        sam,
        upn,
        displayName,
        userOu,
        password: input.password,
        mustChangePassword: input.mustChangePassword,
        groups,
      },
    },
    priority: VDI_JOB_PRIORITY_ADMIN,
    maxAttempts: VDI_AD_JOB_MAX_ATTEMPTS,
    idempotencyKey: `create_ad_user:${sam}:${Date.now()}`,
  });

  // Broker entitlement (OUR state) for every pool — ONE set-based insert, no loop.
  // Keyed on the sAMAccountName: the same Windows sign-in name the user types at
  // connect, which is what the entitlement check compares against.
  const entitled = await executeCounted(
    `INSERT INTO vdi_pool_members (workspace, pool_id, os_username, created_by)
     SELECT $1::text, pid::uuid, $3::text, $4::text
       FROM jsonb_array_elements_text($2::jsonb) AS pid
      WHERE NOT EXISTS (
        SELECT 1 FROM vdi_pool_members m
         WHERE m.workspace = $1::text AND m.pool_id = pid::uuid
           AND m.os_username = $3::text AND m.deleted_at IS NULL)
     RETURNING id`,
    [ctx.workspace, JSON.stringify(poolIds), sam.toLowerCase(), actor.toLowerCase()],
    ctx.dbIdentifier
  );

  console.log(
    `[API CALL] createAdUser workspace=${ctx.workspace} sam=${sam} pools=${poolIds.length} entitled=${entitled}`
  );
  return { sam, upn };
}

/**
 * Disable a VDI user (fire-and-forget). Enqueues disable_ad_user (agent soft-disables
 * the account — userAccountControl 514, never DeleteTree). Routes to a cluster that
 * actually serves this user (via their pool entitlements); null lets any domain agent
 * run this domain-wide op. Does NOT touch entitlements — a disabled account can't log
 * in regardless; removing pool access is a separate action. status → 'disabled' is
 * stamped when the job result lands.
 */
export async function disableAdUser(ctx: JobContext, sam: string): Promise<void> {
  const user = await queryOne<{ upn: string }>(
    `SELECT upn FROM vdi_ad_users
      WHERE workspace = $1::text AND sam = $2::text AND deleted_at IS NULL LIMIT 1`,
    [ctx.workspace, sam],
    ctx.dbIdentifier
  );
  if (!user) throw new Error("User not found");

  const clusterRow = await queryOne<{ cluster_id: string | null }>(
    `SELECT p.cluster_id
       FROM vdi_pool_members m
       JOIN vdi_pools p ON p.id = m.pool_id AND p.workspace = m.workspace AND p.deleted_at IS NULL
      WHERE m.workspace = $1::text AND m.os_username = $2::text
        AND m.deleted_at IS NULL AND p.cluster_id IS NOT NULL
      LIMIT 1`,
    [ctx.workspace, sam.toLowerCase()],
    ctx.dbIdentifier
  );

  await enqueueJob(ctx, {
    jobType: "disable_ad_user",
    clusterId: clusterRow?.cluster_id ?? null,
    payload: { adUser: { sam } },
    priority: VDI_JOB_PRIORITY_ADMIN,
    maxAttempts: VDI_AD_JOB_MAX_ATTEMPTS,
    idempotencyKey: `disable_ad_user:${sam}:${Date.now()}`,
  });
  console.log(`[API CALL] disableAdUser workspace=${ctx.workspace} sam=${sam} enqueued=1`);
}

export interface AdUserListRow {
  sam: string;
  upn: string;
  displayName: string;
  status: string;
  userDn: string | null;
  errorMessage: string | null;
  createdBy: string;
  createdAt: string;
}

/** List the workspace's provisioned users (our action log). Bounded. */
export async function listAdUsers(ctx: JobContext): Promise<AdUserListRow[]> {
  const rows = await query<{
    sam: string;
    upn: string;
    display_name: string;
    status: string;
    user_dn: string | null;
    error_message: string | null;
    created_by: string;
    created_at: string;
  }>(
    `SELECT sam, upn, display_name, status, user_dn, error_message, created_by, created_at
       FROM vdi_ad_users
      WHERE workspace = $1::text AND deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT $2`,
    [ctx.workspace, VDI_MAX_AD_USERS_LIST],
    ctx.dbIdentifier
  );
  console.log(`[API CALL] listAdUsers workspace=${ctx.workspace} — ${rows.length} users`);
  return rows.map((r) => ({
    sam: r.sam,
    upn: r.upn,
    displayName: r.display_name,
    status: r.status,
    userDn: r.user_dn,
    errorMessage: r.error_message,
    createdBy: r.created_by,
    createdAt: r.created_at,
  }));
}

// ---------------------------------------------------------------------------
// Membership sync for the entitlement routes (assign/unassign an EXISTING user)
// ---------------------------------------------------------------------------

/**
 * Enqueue an AD grant-group add/remove that mirrors a broker entitlement change on the
 * pool-members routes — so entitling an EXISTING user to a pool also grants OS logon
 * (and un-entitling revokes it). Best-effort + explicit: resolves the pool's group DN +
 * the user's sam (from our action log) in ONE query, and no-ops with a reason when the
 * group isn't provisioned or the user wasn't created by us (a pre-existing AD account
 * whose group membership the admin manages directly). NEVER throws — the caller's
 * entitlement change is the source of truth; the group sync is a convenience.
 */
export async function syncPoolGroupMembership(
  ctx: JobContext,
  poolId: string,
  osUsername: string,
  add: boolean
): Promise<{ enqueued: boolean; reason?: string }> {
  try {
    // Matched on sam (the entitlement identity) rather than the UPN — the same
    // string the admin granted. Previously this joined on UPN, so it reported
    // "user_not_managed" for anyone whose UPN differed from their sign-in name.
    const row = await queryOne<{
      grant_group_dn: string | null;
      cluster_id: string | null;
      sam: string | null;
    }>(
      `SELECT p.grant_group_dn, p.cluster_id, u.sam
         FROM vdi_pools p
         LEFT JOIN vdi_ad_users u
           ON u.workspace = p.workspace AND lower(u.sam) = $3::text AND u.deleted_at IS NULL
        WHERE p.workspace = $1::text AND p.id = $2::uuid AND p.deleted_at IS NULL
        LIMIT 1`,
      [ctx.workspace, poolId, osUsername.toLowerCase()],
      ctx.dbIdentifier
    );
    if (!row) return { enqueued: false, reason: "pool_not_found" };
    if (!row.grant_group_dn) return { enqueued: false, reason: "group_not_provisioned" };
    if (!row.sam) return { enqueued: false, reason: "user_not_managed" };

    await enqueueJob(ctx, {
      jobType: add ? "add_ad_group_member" : "remove_ad_group_member",
      clusterId: row.cluster_id,
      poolId,
      payload: { adMember: { groupDn: row.grant_group_dn, sam: row.sam } },
      priority: VDI_JOB_PRIORITY_ADMIN,
      maxAttempts: VDI_AD_JOB_MAX_ATTEMPTS,
      idempotencyKey: `grpmember:${add ? "add" : "del"}:${poolId}:${row.sam}:${Date.now()}`,
    });
    return { enqueued: true };
  } catch (e) {
    // Convenience layer — never break the entitlement change on a sync hiccup.
    console.error(`[API CALL] syncPoolGroupMembership non-fatal error: ${String(e)}`);
    return { enqueued: false, reason: "error" };
  }
}
