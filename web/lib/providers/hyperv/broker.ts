// ============================================================================
// VDI Connection Broker — desktop LEASING engine (SERVER-SIDE ONLY)
//
// Layer 2 of the broker (see the 3-layer model): given a pool, decide WHICH
// desktop a user connects to, and stamp the assignment atomically. This is the
// request-time half — it runs inside the Next.js connect flow on Vercel. It
// makes NO Hyper-V / network calls.
//
// The other half — keeping `min_ready` warm, cloning VMs, recycling on logoff
// (Layer 3) — is a separate in-network Go worker that owns every lifecycle
// transition EXCEPT `available <-> assigned`. Partitioning the transitions this
// way is what makes two writers (this engine + the worker) safe on one table:
//   - this engine ONLY moves  available -> assigned  (claim)
//                  and        assigned  -> available  (release / reclaim)
//   - the worker owns         pending/cloning/.../available  (provision)
//                  and        recycling/deleting/...          (recycle/repair)
//
// Concurrency: the gateway gives us no cross-statement transaction, so the claim
// is ONE atomic statement — UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP
// LOCKED LIMIT 1). Two racing claims pick different rows; serverless-safe.
// ============================================================================

import { query, queryOne } from "@/lib/db";
import { isUserEntitled } from "./pool-members";
import { lifecycleStamp, inAgentInventorySql } from "./lifecycle";
import { normalizeOsUsername } from "@/lib/validation";
import {
  VDI_LEASE_TTL_MINUTES,
  VDI_MAX_DESKTOPS_PER_USER,
} from "@/lib/vdi-broker-limits";

export type AssignmentModel = "pooled" | "personal";

/** Per-pool client routing policy (see vdi_pools.connect_mode). Native clients only —
 *  the browser can't open raw TCP and always relays regardless of this value. */
export type PoolConnectMode = "auto" | "relay-only" | "direct-only";

/** A claimed/leased desktop handed back to the connect flow. */
export interface LeasedDesktop {
  desktopId: string;
  vmId: string | null;
  vmName: string;
  hostId: string | null;
  poolId: string;
  assignmentModel: AssignmentModel;
  /** true = reconnected to an existing assignment; false = freshly claimed. */
  reused: boolean;
  /**
   * The AD domain this desktop signs in against, resolved SERVER-SIDE from the pool's
   * domain-join account. The client uses it verbatim: it is never typed, never editable, and
   * never shown as a setting, because a pool desktop can only ever authenticate against the
   * domain it was joined to — offering a choice could only produce a wrong one.
   *
   * null = workgroup pool (no join account). A valid configuration: the session signs in with a
   * bare local account and no domain qualifier.
   *
   * Only the POOL flow reads this. Direct-LAN and manual-relay connects keep their own
   * user-entered domain field untouched — those are admin paths and are left exactly as they are.
   */
  domain: string | null;
  /** Last-known IP from the agent snapshot. Diagnostics for the client log; may be null. */
  ipAddress: string | null;
  /**
   * The pool's routing policy for the CLIENT: "auto" (probe the IP, direct-dial only when
   * the RDP cert names this exact desktop, else relay), "relay-only", or "direct-only".
   * Unknown/legacy stored values normalize to "auto" — the PUT route rejects anything
   * outside the set, so those can only be pre-validation rows.
   */
  connectMode: PoolConnectMode;
}

export type BrokerErrorCode =
  | "POOL_NOT_FOUND"
  | "POOL_DISABLED"
  | "NOT_ENTITLED"
  | "NO_CAPACITY"
  | "USER_LIMIT"
  | "BUSY"
  | "MAINTENANCE";

/** Typed broker failure so the API route can map to safe HTTP codes. */
export class BrokerError extends Error {
  constructor(public readonly code: BrokerErrorCode, message: string) {
    super(message);
    this.name = "BrokerError";
  }
}

interface BrokerContext {
  dbIdentifier: string;
  workspace: string;
}

// Cast booleans to int in SQL so we never have to guess how the gateway
// serializes a Postgres boolean (true | 't' | 'true' | 1 all become 1).
interface PoolRow {
  id: string;
  assignment_model: string;
  enabled_int: number;
  /** AD domain of the pool's domain-join account. NULL = workgroup pool (no domain). */
  join_domain: string | null;
  /** Client routing policy (auto | relay-only | direct-only); normalized on read. */
  connect_mode: string | null;
}

interface DesktopRow {
  id: string;
  vm_id: string | null;
  vm_name: string;
  host_id: string | null;
  pool_id: string;
  ip_address: string | null;
}

function normalizeModel(raw: string): AssignmentModel {
  return raw === "personal" ? "personal" : "pooled";
}

function normalizeConnectMode(raw: string | null): PoolConnectMode {
  return raw === "relay-only" || raw === "direct-only" ? raw : "auto";
}

/**
 * REMOVED 2026-07-31: presenceFreeSql, the ground-truth occupancy veto — a predicate on every
 * claim that refused to lease any desktop the guest reported someone signed into.
 *
 * OCCUPANCY IS THE LEASE NOW. A desktop that has been signed into is deleted and re-cloned when
 * its lease ends (see recycle-sweep.ts), so a box in 'available' has never been used and there is
 * nothing for a veto to protect. What it actually caught was out-of-band access — direct-to-IP
 * and Proxmox console logins, which never touch the broker — and those are deliberately outside
 * this system. Keeping it for their sake was expensive: any signed-in session made a desktop
 * permanently unleasable, so one admin console login left open silently removed a box from the
 * pool with no way back but a hand-delete.
 */

/**
 * SET fragment applied to every new lease: the desktop's presence history is wiped so the lease
 * starts with no facts about it at all.
 *
 * Both halves matter. Clearing logged_on_user / session_state / session_idle_minutes stops the
 * PREVIOUS holder's session data from instantly "confirming" this lease and marking a clean box
 * as used. Setting session_checked_at to NULL puts this desktop at the FRONT of the prober's
 * stalest-first queue (pickStaleSessions orders NULLS FIRST), so it is the next box probed —
 * which is what turns login confirmation from "within the 5-minute rotation" into "on the next
 * probe cycle", with no push channel or new plumbing to build.
 */
const LEASE_RESET_PRESENCE_SQL = `
            login_confirmed_at = NULL,
            logged_on_user = NULL, session_state = NULL, session_idle_minutes = NULL,
            session_checked_at = NULL,`;

function toLeased(
  row: DesktopRow,
  model: AssignmentModel,
  reused: boolean,
  domain: string | null,
  connectMode: PoolConnectMode
): LeasedDesktop {
  return {
    domain,
    connectMode,
    ipAddress: row.ip_address,
    desktopId: row.id,
    vmId: row.vm_id,
    vmName: row.vm_name,
    hostId: row.host_id,
    poolId: row.pool_id,
    assignmentModel: model,
    reused,
  };
}

/**
 * Load the pool, plus the domain its users sign in against.
 *
 * TWO SOURCES, in priority order, because they answer different questions:
 *
 *   1. p.sign_in_domain — an explicit "log on to THIS domain" for the pool. Wins when set.
 *   2. the domain-join account's domain — the domain WE joined these clones to, so wherever we
 *      do the joining it is correct by construction and nobody states it twice.
 *
 * Splitting them matters. A join account answers "who creates the computer object", needs
 * credentials and an OU, and exists only where WE perform the join. A pool whose template was
 * ALREADY domain-joined has no join account and is not misconfigured — it just needs a name.
 * Resolving only from the join account made those pools look like workgroups and sent their
 * users a '.\user' logon, which AD rejects instantly, with no window and no useful error.
 *
 * NULL from both = a genuine WORKGROUP pool; the client signs in against '.' (the local machine
 * authority). Still a valid configuration, not a misconfiguration.
 *
 * One LEFT JOIN, not a second query.
 */
async function loadPool(
  ctx: BrokerContext,
  poolId: string
): Promise<PoolRow> {
  const pool = await queryOne<PoolRow>(
    `SELECT p.id, p.assignment_model, p.enabled::int AS enabled_int, p.connect_mode,
            COALESCE(NULLIF(TRIM(p.sign_in_domain), ''), dja.domain) AS join_domain
       FROM vdi_pools p
       LEFT JOIN vdi_domain_join_accounts dja
              ON dja.id = p.domain_join_account_id
             AND dja.workspace = p.workspace
             AND dja.deleted_at IS NULL
      WHERE p.id = $1 AND p.workspace = $2 AND p.deleted_at IS NULL
      LIMIT 1`,
    [poolId, ctx.workspace],
    ctx.dbIdentifier
  );
  if (!pool) {
    throw new BrokerError("POOL_NOT_FOUND", "Pool not found");
  }
  if (pool.enabled_int !== 1) {
    throw new BrokerError("POOL_DISABLED", "Pool is disabled");
  }
  return pool;
}

/**
 * Return expired-but-NEVER-USED leases to the pool, inline on the claim path so a user arriving
 * at a pool whose reservations have lapsed gets a desktop immediately instead of waiting for the
 * next agent check-in. personal desktops have a NULL lease_expires_at and are never touched.
 *
 * SCOPED TO login_confirmed_at IS NULL, and that restriction is the important part. An expired
 * lease on a desktop somebody SIGNED INTO must not come back here — that box has a session and a
 * profile on it, and returning it to 'available' is precisely the double-booking this model
 * exists to prevent. Those are handled by recycleFinishedLeases, which DELETES them.
 *
 * Duplicates the never-used branch of releaseUnactivatedLeases on purpose: this one is inline and
 * pool-scoped for latency, that one is the cluster-wide sweep. Both are idempotent, so whichever
 * runs first simply wins.
 */
async function reclaimExpiredLeases(
  ctx: BrokerContext,
  poolId: string
): Promise<number> {
  const reclaimed = await query<{ id: string }>(
    `UPDATE vdi_desktops
        SET lifecycle_state = 'available',
            assigned_user_email = NULL, assigned_os_username = NULL,
            assigned_at = NULL,
            lease_expires_at = NULL,
            logged_on_user = NULL, session_state = NULL, session_idle_minutes = NULL,
            session_checked_at = NULL,
            provider_data = provider_data || ${lifecycleStamp("lease-lapsed")},
            updated_at = now()
      WHERE workspace = $1
        AND pool_id = $2
        AND lifecycle_state = 'assigned'
        AND login_confirmed_at IS NULL
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < now()
        AND deleted_at IS NULL
      RETURNING id`,
    [ctx.workspace, poolId],
    ctx.dbIdentifier
  );
  if (reclaimed.length > 0) {
    console.log(
      `[API CALL] ${new Date().toISOString()} broker.reclaim pool=${poolId} reclaimed=${reclaimed.length} expired lease(s)`
    );
  }
  return reclaimed.length;
}

/**
 * Find a desktop already assigned to this user in this pool (reconnect path).
 *
 * KEYED ON THE WINDOWS ACCOUNT, not the OAuth email. This is not a cosmetic preference — keying
 * it on the API identity is broken for the largest class of clients we have:
 *
 *   IGEL appliances all authenticate with ONE shared, fleet-wide device token. Every IGEL user is
 *   therefore the same OAuth principal. On the email key, the first person to lease a desktop
 *   would own it for the entire fleet: everyone else "reconnects" straight onto that one box, and
 *   the whole fleet shares a single per-user cap of 3 desktops.
 *
 * The Windows account is the identity that is actually per-person: it is what pool entitlement is
 * granted to, what signs in to Windows, and what the guest reports back. So it is what a lease
 * belongs to. `assigned_user_email` is still recorded — it says which API principal took the
 * lease, which is useful for audit — but it no longer decides ownership.
 */
async function findExistingAssignment(
  ctx: BrokerContext,
  poolId: string,
  osUsername: string
): Promise<DesktopRow | null> {
  if (!osUsername) return null;
  return queryOne<DesktopRow>(
    `SELECT id, vm_id, vm_name, host_id, pool_id, ip_address
       FROM vdi_desktops
      WHERE workspace = $1
        AND pool_id = $2
        AND assigned_os_username = $3
        AND lifecycle_state = 'assigned'
        AND deleted_at IS NULL
      ORDER BY assigned_at DESC NULLS LAST
      LIMIT 1`,
    [ctx.workspace, poolId, osUsername],
    ctx.dbIdentifier
  );
}

/**
 * The user's existing assignments across ALL their pools, in ONE flat query —
 * the listing-surface companion to findExistingAssignment (same table, same
 * ownership predicate, so the pool list and the lease can never disagree about
 * whose desktop a box is). Lets /api/pools/mine say "you already have a desktop
 * here — Reconnect" instead of the misleading "None available" a full pool
 * shows its own returning user: a used desktop never goes back to the pool, so
 * the FREE count being 0 says nothing about the reconnect they're entitled to.
 *
 * Expects the ALREADY-NORMALIZED Windows account (the route normalizes once).
 * Returns a map pool_id → vm_name (newest assignment per pool, matching the
 * ORDER BY the reconnect path uses).
 */
export async function findExistingAssignments(
  ctx: BrokerContext,
  osUsername: string
): Promise<Map<string, string>> {
  if (!osUsername) return new Map();
  const rows = await query<{ pool_id: string; vm_name: string }>(
    `SELECT DISTINCT ON (pool_id) pool_id, vm_name
       FROM vdi_desktops
      WHERE workspace = $1
        AND assigned_os_username = $2
        AND lifecycle_state = 'assigned'
        AND deleted_at IS NULL
        AND pool_id IS NOT NULL
      ORDER BY pool_id, assigned_at DESC NULLS LAST`,
    [ctx.workspace, osUsername],
    ctx.dbIdentifier
  );
  console.log(
    `[API CALL] broker.findExistingAssignments workspace=${ctx.workspace} — ${rows.length} row(s) returned`
  );
  return new Map(rows.map((r) => [r.pool_id, r.vm_name]));
}

/**
 * Claim a desktop from a pool for a user.
 *
 *  - personal: reconnect to the user's permanent desktop, else claim a free one
 *    and assign it 1:1 forever (no lease expiry).
 *  - pooled: reconnect to a still-leased desktop, else claim a free one with a
 *    TTL lease. Prefers (1) the user's own previous box, (2) a never-used clean
 *    box, (3) someone else's leftover — in that order.
 *
 * Throws BrokerError on POOL_NOT_FOUND / POOL_DISABLED / NOT_ENTITLED / USER_LIMIT / NO_CAPACITY.
 */
export async function claimDesktop(params: {
  dbIdentifier: string;
  workspace: string;
  poolId: string;
  userEmail: string;
  /** WINDOWS sign-in name — the entitlement identity. Required; a blank one is refused. */
  osUsername: string;
  /**
   * Workspace-wide maintenance mode, read by the CALLER (it holds the system-db workspaceId;
   * this module is tenant-db only). While true, FRESH claims are refused — but reconnects to
   * an existing lease still succeed, because maintenance means "stop handing out desktops",
   * not "lock people out of the session they already have".
   */
  maintenance?: boolean;
}): Promise<LeasedDesktop> {
  const ctx: BrokerContext = {
    dbIdentifier: params.dbIdentifier,
    workspace: params.workspace,
  };
  const email = params.userEmail.toLowerCase();
  // THE LEASE IDENTITY. Normalized here (CORP\jdoe, jdoe@corp.com and jdoe all collapse to
  // "jdoe") so ownership comparisons are exact-match on one canonical form — the same
  // normalization the entitlement lookup applies, so the two can never disagree about who
  // this is.
  const osUser = normalizeOsUsername(params.osUsername);
  const ts = new Date().toISOString();

  const pool = await loadPool(ctx, params.poolId);

  // ENTITLEMENT GATE. This used to be absent on purpose: leasing only had the OAuth email,
  // entitlement is keyed on the WINDOWS sign-in name, and the two are unrelated identities.
  // The client now collects the Windows account at desktop sign-in and sends it, so the
  // identity IS available here and the gate belongs here too.
  //
  // WHY IT MATTERS EVEN THOUGH CONNECT ALSO CHECKS. ensureManagedAssignment refuses the
  // CONNECT, but the lease has already happened by then — so without this, any authenticated
  // workspace member could reserve desktops out of pools they have no access to and hold each
  // one for the activation window (times VDI_MAX_DESKTOPS_PER_USER), starving the people who
  // are entitled. Nothing is disclosed by that, but capacity is a resource and this is the
  // endpoint that spends it. The UI already hides unentitled pools; a client-side
  // restriction has to be re-checked server-side, and this is that check.
  //
  // A blank username is refused, never waved through (isUserEntitled returns false for it).
  if (!(await isUserEntitled(ctx, params.poolId, osUser))) {
    console.log(
      `[API CALL] ${ts} broker.claim pool=${params.poolId} caller=${email} NOT_ENTITLED (os=${osUser || "-"})`
    );
    throw new BrokerError("NOT_ENTITLED", "Not entitled to this pool");
  }

  const model = normalizeModel(pool.assignment_model);
  const leaseMinutes = model === "personal" ? null : VDI_LEASE_TTL_MINUTES;

  // Self-heal expired pooled slots before we try to claim.
  await reclaimExpiredLeases(ctx, params.poolId);

  // 1) Reconnect to an existing assignment (the only path for personal users
  //    who already have a box; the in-session path for pooled).
  const existing = await findExistingAssignment(ctx, params.poolId, osUser);
  if (existing) {
    await query<{ id: string }>(
      `UPDATE vdi_desktops
          SET lease_expires_at = CASE WHEN $3::int IS NULL THEN NULL
                                      ELSE now() + make_interval(mins => $3::int) END,
              -- Refreshed so the audit trail follows the person: the same Windows user can come
              -- back through a different API principal (a shared IGEL device token one day, a
              -- personal OAuth login the next) and it is still their desktop.
              assigned_user_email = $4,
              updated_at = now()
        WHERE id = $1 AND workspace = $2
        RETURNING id`,
      [existing.id, ctx.workspace, leaseMinutes, email],
      ctx.dbIdentifier
    );
    console.log(
      `[API CALL] ${ts} broker.claim pool=${params.poolId} os=${osUser} caller=${email} model=${model} RECONNECT vm=${existing.vm_name} ip=${existing.ip_address ?? "-"} desktop=${existing.id}`
    );
    return toLeased(existing, model, true, pool.join_domain, normalizeConnectMode(pool.connect_mode));
  }

  // MAINTENANCE GATE — deliberately AFTER the reconnect path (step 1) and before anything
  // that would spend capacity. A lease holder coming back gets their box; a user asking for
  // a NEW desktop is turned away until the switch is off.
  if (params.maintenance) {
    console.log(
      `[API CALL] ${ts} broker.claim pool=${params.poolId} os=${osUser} caller=${email} MAINTENANCE (fresh claim refused)`
    );
    throw new BrokerError("MAINTENANCE", "Workspace VDI is in maintenance mode");
  }

  // 2) Enforce the per-user cap before handing out a brand-new desktop. Counted on the WINDOWS
  //    account for the same reason ownership is: on the OAuth identity, an entire IGEL fleet
  //    sharing one device token would share a single 3-desktop allowance and the fourth person
  //    to sign in would be told they already hold three.
  const countRow = await queryOne<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM vdi_desktops
      WHERE workspace = $1
        AND assigned_os_username = $2
        AND lifecycle_state = 'assigned'
        AND deleted_at IS NULL`,
    [ctx.workspace, osUser],
    ctx.dbIdentifier
  );
  if ((countRow?.cnt ?? 0) >= VDI_MAX_DESKTOPS_PER_USER) {
    throw new BrokerError(
      "USER_LIMIT",
      `User already holds ${countRow?.cnt} desktops (max ${VDI_MAX_DESKTOPS_PER_USER})`
    );
  }

  // 3) Atomic claim of one POWERED-ON 'available' desktop. The FOR UPDATE SKIP LOCKED
  //    subquery is what makes concurrent claims pick different rows — the tenant DB is
  //    now the SOLE occupancy authority (no separate session-table lock), so this mark IS
  //    the "occupied" flag that covers the couple-minute snapshot lag.
  //    We ONLY hand out boxes the last snapshot reported Running (powerState = 'Running').
  //    A powered-off box is treated as unavailable — we never lease one and then make the
  //    user wait for it to boot. Preference: my own previous box -> a clean never-used box
  //    -> someone else's leftover.
  const claimed = await queryOne<DesktopRow>(
    `UPDATE vdi_desktops
        SET lifecycle_state = 'assigned',
            assigned_user_email = $3,
            -- The WINDOWS account this lease is for — the identity that matters everywhere a
            -- human looks. Same value the entitlement check above ran on.
            assigned_os_username = $5,
            assigned_at = now(),
            lease_expires_at = CASE WHEN $4::int IS NULL THEN NULL
                                    ELSE now() + make_interval(mins => $4::int) END,
            -- Sticky-reconnect hint, matched against $5 in the ORDER BY below. Stores the
            -- WINDOWS account, not the email, so "prefer my own previous box" follows the
            -- person rather than the API principal. (Column name predates the change.)
            last_user_email = $5,${LEASE_RESET_PRESENCE_SQL}
            provider_data = provider_data || ${lifecycleStamp("broker-lease")},
            updated_at = now()
      WHERE id = (
        SELECT d.id FROM vdi_desktops d
         WHERE d.workspace = $1
           AND d.pool_id = $2
           AND d.lifecycle_state = 'available'
           AND d.deleted_at IS NULL
           AND d.provider_data->>'powerState' = 'Running'
           -- PRESENT IN THE CURRENT SNAPSHOT. powerState is a STAMP, not a live read: a
           -- VM the last report omitted keeps whatever it was stamped with, so 'Running'
           -- alone would happily lease out a box the control plane cannot currently see.
           -- Absent from the report = UNKNOWN state, and unknown must not be handed to a
           -- user. This deletes nothing and writes nothing — the desktop is simply not
           -- leasable until a report names it again, and then it is leasable again. Same
           -- predicate listDesktops uses to decide what to SHOW, so what an admin sees
           -- and what the broker will hand out can never disagree.
           AND ${inAgentInventorySql("d")}
           -- No occupancy check beyond 'available'. A desktop that was signed into is destroyed
           -- when its lease ends, never returned here, so an 'available' box is clean by
           -- construction. See the note where presenceFreeSql used to live.
         ORDER BY CASE WHEN last_user_email = $5 THEN 0
                       WHEN last_user_email IS NULL THEN 1
                       ELSE 2 END,
                  created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING id, vm_id, vm_name, host_id, pool_id, ip_address`,
    [ctx.workspace, params.poolId, email, leaseMinutes, osUser],
    ctx.dbIdentifier
  );

  if (!claimed) {
    // No box is free, powered on, present in the latest snapshot AND unoccupied by ground
    // truth. The first three are temporary and self-resolving — the reconciler keeps
    // min_ready warm, and a VM missing from one report is named again by the next — so this
    // surfaces as a clean "try again shortly" rather than an error.
    //
    // The fourth resolves on the guest's schedule, not ours: a box vetoed for a live session
    // stays vetoed until that user is gone long enough for the guest-truth sweep to delete it
    // (VDI_IDLE_RECYCLE_MINUTES), after which the pool's target_size refills the slot. If a
    // pool reports NO_CAPACITY while the desktops list shows boxes sitting "in use · no
    // lease", that is this case — REFUSING to double-assign, not failing to find capacity.
    console.log(
      `[API CALL] ${ts} broker.claim pool=${params.poolId} os=${osUser} caller=${email} model=${model} NO_CAPACITY`
    );
    throw new BrokerError("NO_CAPACITY", "No available desktops in pool");
  }

  console.log(
    `[API CALL] ${ts} broker.claim pool=${params.poolId} os=${osUser} caller=${email} model=${model} CLAIMED vm=${claimed.vm_name} ip=${claimed.ip_address ?? "-"} desktop=${claimed.id}`
  );
  return toLeased(claimed, model, false, pool.join_domain, normalizeConnectMode(pool.connect_mode));
}

/**
 * Occupancy AUTHORITY check for the token-mint path (rdp-info), for pool-managed
 * (vdi_desktops-backed) desktops. This is what makes the TENANT DB the single source of
 * truth for "who holds this box" — replacing the old desktop_sessions target_ip lock (which
 * lived in a different database, drifted, and could zombie-lock an IP after a lost close).
 *
 * ALSO the ENTITLEMENT gate. Pool access is granted to a WINDOWS sign-in name, and this
 * is the first point in the flow that has one (the connect form supplies it) — the lease
 * step only ever sees the OAuth email, which is an unrelated identity. So the check runs
 * here, BEFORE the holder shortcut: otherwise leasing a box first would make the caller
 * its holder and skip the check entirely.
 *
 * Rules (fail-closed):
 *   - No vdi_desktops row  → returns { enforced: false }; the caller doesn't gate (this is a
 *     server/raw target, not a pool desktop — servers are intentionally multi-user).
 *   - Windows account not granted this pool (or missing) → throw NOT_ENTITLED → 403.
 *   - Already assigned to THIS session → OK (the normal pool-flow reconnect / just-leased case).
 *   - Free ('available') → atomically claim it (covers a direct connect that skipped the lease).
 *   - Held by ANOTHER session (or provisioning/recycling) → throw BUSY → rdp-info maps to 409.
 *
 * Single-occupancy holds because the claim is an atomic CAS on lifecycle_state='available':
 * two racers can't both win, and the loser re-reads and is refused.
 *
 * OCCUPANCY IS KEYED ON THE WINDOWS ACCOUNT (changed 2026-07-31; it was the session email).
 * IGEL appliances share ONE fleet-wide device token, so the email identifies the appliance
 * class, not the person — on that key every IGEL user would count as the holder of every IGEL
 * user's desktop and walk straight into each other's sessions.
 */
export async function ensureManagedAssignment(params: {
  dbIdentifier: string;
  workspace: string;
  desktopId: string;
  /** Windows sign-in name — BOTH the entitlement identity and the lease-holder identity. */
  osUsername: string;
  /** Authenticated session/token email — audit only; does not decide ownership. */
  userEmail: string;
  /**
   * Workspace-wide maintenance mode (caller-read, same as claimDesktop). Gates ONLY the
   * free-box adoption below — the already-the-holder path stays open, so a user mid-session
   * can keep reconnecting to their own desktop while the switch is on.
   */
  maintenance?: boolean;
  /**
   * The caller's ALREADY-LOADED view of this desktop. provider.getDesktop() reads the
   * very same vdi_desktops row and already returns these three columns, so on the
   * connect path this saves a duplicate SELECT.
   *
   * Safe to reuse: the snapshot only decides WHICH branch we take, and every branch
   * that grants access is still checked against the live row — the holder branch
   * writes nothing, and the free-box branch is an atomic CAS on
   * lifecycle_state = 'available' that loses cleanly to a concurrent claimer.
   */
  known?: {
    poolId: string | null;
    lifecycleState: string;
    assignedOsUsername: string | null;
  };
}): Promise<{ enforced: boolean }> {
  const ctx: BrokerContext = {
    dbIdentifier: params.dbIdentifier,
    workspace: params.workspace,
  };
  const email = params.userEmail.toLowerCase();
  const osUser = normalizeOsUsername(params.osUsername);
  const ts = new Date().toISOString();

  const row = params.known
    ? {
        pool_id: params.known.poolId,
        lifecycle_state: params.known.lifecycleState,
        assigned_os_username: params.known.assignedOsUsername,
      }
    : await queryOne<{
        id: string;
        pool_id: string | null;
        lifecycle_state: string;
        assigned_os_username: string | null;
      }>(
        `SELECT id, pool_id, lifecycle_state, assigned_os_username
           FROM vdi_desktops
          WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
          LIMIT 1`,
        [params.desktopId, ctx.workspace],
        ctx.dbIdentifier
      );

  // Not a pool desktop we own → nothing to gate (server/raw target).
  if (!row || !row.pool_id) return { enforced: false };

  // ENTITLEMENT GATE — is the Windows account the user is connecting AS granted this
  // pool? A blank username is refused, never waved through (isUserEntitled returns
  // false for it), so a client that sends no username can't reach a pool desktop.
  const entitled = await isUserEntitled(ctx, row.pool_id, osUser);
  if (!entitled) {
    console.log(
      `[API CALL] ${ts} broker.assert desktop=${params.desktopId} pool=${row.pool_id} osUser=${osUser || "-"} caller=${email} NOT_ENTITLED`
    );
    throw new BrokerError("NOT_ENTITLED", "Windows account is not entitled to this pool");
  }

  // Already the holder → normal path (just leased, or reconnecting to a personal box).
  // Compared on the WINDOWS account: with a shared appliance token the email would match for
  // every IGEL user, waving each of them onto whichever desktop another had leased.
  if (row.assigned_os_username && row.assigned_os_username === osUser) {
    return { enforced: true };
  }

  // Held by someone else / mid-lifecycle → refuse. The tenant DB is authoritative.
  if (row.lifecycle_state !== "available") {
    console.log(
      `[API CALL] ${ts} broker.assert desktop=${params.desktopId} osUser=${osUser} BUSY (state=${row.lifecycle_state}, holder=${row.assigned_os_username ?? "-"})`
    );
    throw new BrokerError("BUSY", "Desktop is currently in use");
  }

  // MAINTENANCE GATE — a free box reached directly is still a FRESH claim, and refusing it
  // here is what stops the lease endpoint's gate from being sidestepped by connecting to a
  // desktop id straight. Holder reconnects returned above and are unaffected.
  if (params.maintenance) {
    console.log(
      `[API CALL] ${ts} broker.assert desktop=${params.desktopId} osUser=${osUser} MAINTENANCE (free-box claim refused)`
    );
    throw new BrokerError("MAINTENANCE", "Workspace VDI is in maintenance mode");
  }

  // Free box reached without a pool lease (e.g. direct connect) → claim it. Entitlement
  // was already verified above, so this can't become a bypass. Same presence reset as the
  // pool claim: a new lease starts knowing nothing about who was on the box before.
  const claimed = await queryOne<{ id: string }>(
    `UPDATE vdi_desktops
        SET lifecycle_state = 'assigned', assigned_user_email = $3, assigned_at = now(),
            assigned_os_username = $4,
            -- Sticky hint = the WINDOWS account ($4, matching the pool claim), never the
            -- email: the "prefer my own previous box" ORDER BY compares against os usernames.
            last_user_email = $4,${LEASE_RESET_PRESENCE_SQL}
            provider_data = provider_data || ${lifecycleStamp("broker-lease")},
            updated_at = now()
      WHERE id = $1 AND workspace = $2 AND lifecycle_state = 'available' AND deleted_at IS NULL
      RETURNING id`,
    [params.desktopId, ctx.workspace, email, osUser],
    ctx.dbIdentifier
  );
  if (claimed) return { enforced: true };

  // Didn't get it — with the occupancy veto gone there is only one way that happens now:
  // somebody else won the CAS between our read and this write.
  const after = await queryOne<{ assigned_os_username: string | null }>(
    `SELECT assigned_os_username
       FROM vdi_desktops WHERE id = $1 AND workspace = $2 LIMIT 1`,
    [params.desktopId, ctx.workspace],
    ctx.dbIdentifier
  );
  if (after?.assigned_os_username === osUser) return { enforced: true };
  console.log(
    `[API CALL] ${ts} broker.assert desktop=${params.desktopId} osUser=${osUser} BUSY (lost claim race)`
  );
  // Same generic message to the client either way — the occupant's username is a server-side
  // log detail, never something we hand to the caller.
  throw new BrokerError("BUSY", "Desktop is currently in use");
}

/**
 * Release a desktop the user is done with (on disconnect/logoff).
 *
 *  - personal: NO-OP. The 1:1 assignment is permanent; disconnecting does not free the box.
 *    Returned released=false so the caller knows nothing changed.
 *  - pooled, NEVER SIGNED INTO: back to 'available'. This is the cancel path — the user closed
 *    the tab during connect, the handshake failed, they changed their mind. The box was never
 *    touched, so returning it immediately is both safe and the fastest way to free capacity.
 *  - pooled, ALREADY SIGNED INTO: NO-OP, deliberately. Returns released=false.
 *
 * WHY A DISCONNECT CANNOT END A USED LEASE. Every caller of this is a DISCONNECT — the web
 * Disconnect button and its beforeunload beacon, a closed tab. Disconnecting is not finishing:
 * the Windows session is still live with the user's apps open, and holding the box for their
 * return IS the resume window. The two things we could do here are both wrong: returning it to
 * 'available' hands a live session to the next user, and deleting it destroys their work
 * because they closed a browser tab.
 *
 * So a used lease ends only on evidence from inside the guest — signed off, or idle past the
 * resume window (recycleFinishedLeases) — or at its TTL. One mechanism, and it cannot be
 * triggered by a network event.
 *
 * Only the lease HOLDER can release their own desktop — matched on the WINDOWS account, so one
 * user can never free another's session. On the OAuth email that guarantee would be worthless
 * for appliances: every IGEL device shares one token, so any of them could release any other's
 * reservation.
 */
export async function releaseDesktop(params: {
  dbIdentifier: string;
  workspace: string;
  poolId: string;
  desktopId: string;
  userEmail: string;
  /** Windows account of the caller — must match the lease holder. */
  osUsername: string;
}): Promise<{ released: boolean; model: AssignmentModel }> {
  const ctx: BrokerContext = {
    dbIdentifier: params.dbIdentifier,
    workspace: params.workspace,
  };
  const email = params.userEmail.toLowerCase();
  const osUser = normalizeOsUsername(params.osUsername);
  const ts = new Date().toISOString();
  // No identity, no release. Never fall through to "release anything matching the desktop id".
  if (!osUser) {
    console.log(
      `[API CALL] ${ts} broker.release pool=${params.poolId} caller=${email} REFUSED (no Windows account supplied)`
    );
    return { released: false, model: normalizeModel((await loadPool(ctx, params.poolId)).assignment_model) };
  }

  const pool = await loadPool(ctx, params.poolId);
  const model = normalizeModel(pool.assignment_model);

  if (model === "personal") {
    console.log(
      `[API CALL] ${ts} broker.release pool=${params.poolId} user=${email} model=personal NO-OP (permanent assignment)`
    );
    return { released: false, model };
  }

  // login_confirmed_at IS NULL is part of the WHERE, not a branch: a lease that got confirmed
  // between the caller's decision and this write must not be released, and putting the test in
  // the predicate makes that a property of the statement rather than a race.
  const released = await query<{ id: string }>(
    `UPDATE vdi_desktops
        SET lifecycle_state = 'available',
            assigned_user_email = NULL, assigned_os_username = NULL,
            assigned_at = NULL,
            lease_expires_at = NULL,
            last_user_email = $3,
            logged_on_user = NULL, session_state = NULL, session_idle_minutes = NULL,
            session_checked_at = NULL,
            provider_data = provider_data || ${lifecycleStamp("lease-lapsed")},
            updated_at = now()
      WHERE workspace = $1
        AND pool_id = $2
        AND id = $4
        -- HOLDER CHECK, on the Windows account (see the header).
        AND assigned_os_username = $3
        AND lifecycle_state = 'assigned'
        -- NEVER SIGNED IN. A used desktop is held for resume; only the guest sweep or the TTL
        -- can end that lease (see the header).
        AND login_confirmed_at IS NULL
        AND deleted_at IS NULL
      RETURNING id`,
    [ctx.workspace, params.poolId, osUser, params.desktopId],
    ctx.dbIdentifier
  );

  console.log(
    `[API CALL] ${ts} broker.release pool=${params.poolId} os=${osUser} caller=${email} model=pooled desktop=${params.desktopId} released=${released.length > 0}` +
      (released.length === 0 ? " (no-op: lease already signed into, held for resume)" : "")
  );
  return { released: released.length > 0, model };
}
