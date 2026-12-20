/**
 * Desktop connection-session tracking — SERVER-SIDE ONLY.
 *
 * NOT an occupancy authority. Who may hold which desktop is decided once, in the
 * tenant db's lease -> occupy -> recycle lifecycle. This table is the audit trail
 * and the record the relay matches its open/close reports against. It used to
 * ALSO gate connects (concurrency counts + a target_ip lock); both were removed
 * because a second ledger can only drift from the first, and this one drifted
 * upward — turning a missed release into a connect outage.
 *
 * Manages the `desktop_sessions` table (formerly `guacamole_sessions`) for:
 * - Session lifecycle: create (token mint) / open / disconnect / expire
 * - Layer 2: the DMZ relay reports pump open/close via
 *   /api/internal/vdi/tunnel-event, landing in markSessionOpened() /
 *   markSessionClosedByJti() here — matched by the token jti.
 *
 * The relay is NOT authoritative over desktop lifecycle, and nothing here decides
 * whether a box gets recycled. It used to: a close report moved a managed desktop
 * to 'reserved' and started a grace clock the abandonment sweep acted on. But the
 * relay only carries REMOTE users, so the identical action — closing your desktop —
 * recycled the box for a remote user and did nothing for a LAN user connecting
 * direct, and a lost close disabled recycling entirely for that box. Whether a
 * desktop is still in use is answered by the GUEST now (the session prober's
 * quser read; see lib/providers/hyperv/recycle-sweep.ts), which reads the same
 * however the user connected. What lands here is telemetry: who, when, how many
 * bytes.
 *
 * All user-facing queries filter by workspace for multi-tenant isolation. The
 * relay-driven close matches on jti only (the relay has no workspace context);
 * jti is a random UUID and the endpoint is guarded by the internal secret.
 */

import { query, queryOne, executeCounted } from "@/lib/db";
import {
  TUNNEL_MINT_WINDOW_MINUTES,
  TUNNEL_SESSION_TTL_MINUTES,
} from "@/lib/tunnel-limits";

/**
 * Sessions are a system-level concern — always stored in the shared
 * `desktop_auth` DB, not per-tenant databases.
 */
const SESSION_DB = "desktop_auth";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DesktopSession {
  id: string;
  workspace: string;
  user_email: string;
  desktop_id: string;
  desktop_name: string;
  connection_id: string;
  jti: string;
  status: "active" | "reserved" | "disconnected" | "expired";
  ended_reason: string | null;
  client_kind: string | null; // "desktop" | "browser" (approx, from mint mode)
  ip_address: string | null; // CLIENT source IP (x-forwarded-for)
  target_ip: string | null; // DESTINATION IP the session dials (occupancy key)
  managed: boolean; // pool-managed desktop (locked/reserved/recycled) vs server (no lock, multi-user)
  os_username: string | null; // Windows username entered on the connect form (for display)
  user_agent: string | null;
  bytes_up: number | null;
  bytes_down: number | null;
  created_at: string;
  opened_at: string | null;
  last_active_at: string;
  expires_at: string;
  disconnected_at: string | null;
  relay_confirmed_at: string | null;
}

// ---------------------------------------------------------------------------
// REMOVED: canUserConnect / canWorkspaceConnect (concurrency gates).
//
// They counted `status='active'` rows in THIS db and refused the connect above a
// threshold — a SECOND occupancy ledger alongside the tenant db's
// lease -> occupy -> recycle lifecycle, which is already the authority on who
// holds which desktop. Two ledgers drift, and this one drifted in only one
// direction: a session is released by the relay's fire-and-forget close report
// or the client's disconnect call, and neither survives a relay restart or a
// thin client losing power. Nothing time-expires an OPENED row, so the count
// only ever climbed, and the cap turned that bookkeeping leak into a total
// connect outage — a failure with no relation to real load.
//
// Occupancy is now enforced once, where the ground truth lives: the tenant db
// (broker.ensureManagedAssignment / the atomic lease claim). desktop_sessions
// stays as the AUDIT + relay open/close matching record, not as a gate.
// See also the removed idx_dsess_target_active index (def.sql).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Session CRUD
// ---------------------------------------------------------------------------

/**
 * Create a new session record at token-mint time (layer 1 START).
 * `opened_at` stays NULL until the relay confirms the pump actually opened — a
 * row with created_at set but opened_at NULL after expiry means "minted but the
 * connection never established" (e.g. bad password, unreachable host).
 *
 * This function does NOT gate occupancy. The tenant db's
 * lease -> occupy -> recycle lifecycle already decided that this caller may hold
 * this desktop; a second check here would be a second ledger that can only drift
 * from it. The row written below is an AUDIT + relay open/close matching record.
 * (The old target_ip pre-check, its DesktopBusyError, and the partial unique
 * index that backstopped it were all removed for that reason — see def.sql.)
 *
 * `targetIp` is still REQUIRED: it is the key the relay's open/close reports and
 * the occupancy display join on, so a row without it is unmatched noise.
 * Returns the new session row.
 */
export async function createSession(
  _dbIdentifier: string,
  workspace: string,
  userEmail: string,
  desktopId: string,
  targetIp: string,
  desktopName: string,
  connectionId: string,
  jti: string,
  managed: boolean,
  ipAddress?: string | null,
  userAgent?: string | null,
  clientKind?: string | null,
  osUsername?: string | null
): Promise<DesktopSession> {
  // Start with the SHORT mint window: a session that never opens (bad password /
  // unreachable) frees its target IP fast. markSessionOpened extends it to the full
  // reservation grace once the relay confirms the pump actually opened.
  const expiresMinutes = TUNNEL_MINT_WINDOW_MINUTES;
  const email = userEmail.toLowerCase();

  // No key = an unmatched row: the relay reports open/close against this target,
  // and the occupancy display joins on it. Refuse rather than write noise.
  const target = (targetIp ?? "").trim();
  if (!target) {
    throw new Error("createSession: targetIp is required (relay/occupancy match key)");
  }

  // ONE STATEMENT, three jobs — this used to be three separate round trips on the
  // connect path (reap -> reconnect-close -> insert). They all hit the same table in
  // the same db and none of them reads the previous one's result, so they ride as
  // data-modifying CTEs instead:
  //
  //   reaped — hygiene: FAILED connects (minted, pump never opened, past the mint
  //            window) so their target frees fast. Formerly cleanupExpiredSessions(),
  //            called separately by every connect route.
  //   closed — same-user reconnect hygiene (MANAGED desktops only): end this user's
  //            prior live/held session on THIS desktop so a reconnect doesn't pile up
  //            duplicate rows. Keyed on desktop_id (stable identity), NOT target_ip.
  //   ins    — the new session row (audit + relay open/close matching).
  //
  // The two UPDATEs are made DISJOINT on purpose (`reaped` excludes exactly the rows
  // `closed` owns): sibling data-modifying CTEs can't see each other's effects, and
  // Postgres leaves the outcome unspecified if two of them hit the same row.
  //
  // SINGLE-OCCUPANCY across DIFFERENT users is NOT enforced here. The tenant db
  // (broker.ensureManagedAssignment / the atomic lease claim) is the sole occupancy
  // authority: a second user can never reach this point for a box already held by
  // someone else. The old target_ip session lock lived in a SEPARATE db from the
  // broker, so the two ledgers drifted — a stale 'active' row could zombie-lock an IP
  // after a lost relay-close, blocking a box the broker had already freed.
  const row = await queryOne<DesktopSession & { reaped_count: number; closed_count: number }>(
    `WITH reaped AS (
       UPDATE desktop_sessions
          SET status = 'expired', disconnected_at = now(), ended_reason = 'failed'
        WHERE status = 'active' AND opened_at IS NULL AND expires_at < now()
          AND NOT ($11::boolean AND desktop_id = $3::text AND user_email = $2::text)
        RETURNING 1
     ),
     closed AS (
       UPDATE desktop_sessions
          SET status = 'disconnected', disconnected_at = now(), ended_reason = 'reconnect'
        WHERE $11::boolean
          AND desktop_id = $3::text AND user_email = $2::text AND managed
          AND status IN ('active','reserved')
        RETURNING 1
     ),
     ins AS (
       INSERT INTO desktop_sessions
         (workspace, user_email, desktop_id, target_ip, desktop_name, connection_id, jti,
          ip_address, user_agent, client_kind, managed, os_username, expires_at)
       VALUES ($1, $2::text, $3::text, $4, $5, $6, $7, $8, $9, $10, $11::boolean, $12,
               now() + interval '1 minute' * $13::int)
       RETURNING *
     )
     SELECT ins.*,
            (SELECT count(*) FROM reaped)::int AS reaped_count,
            (SELECT count(*) FROM closed)::int AS closed_count
       FROM ins`,
    [
      workspace,
      email,
      desktopId,
      target,
      desktopName,
      connectionId,
      jti,
      ipAddress ?? null,
      userAgent ?? null,
      clientKind ?? null,
      managed,
      osUsername ?? null,
      expiresMinutes,
    ],
    SESSION_DB
  );

  if (!row) {
    throw new Error("Failed to create desktop session record");
  }

  if (row.reaped_count > 0) {
    console.log(`[Sessions] reaped ${row.reaped_count} failed (never-opened) session(s) (rows=${row.reaped_count})`);
  }
  if (row.closed_count > 0) {
    console.log(
      `[Sessions] desktop ${desktopId.slice(0, 8)} reconnect by same user (closed=${row.closed_count})`
    );
  }
  console.log(`[Sessions] created session ${row.id.slice(0, 8)} (rows=1)`);
  return row;
}

/**
 * Layer 2 — relay confirms the pump OPENED. Stamps opened_at once. Matched by
 * jti (the relay has no workspace/session-id context). No-op if already stamped
 * or the session is no longer active.
 */
export async function markSessionOpened(jti: string, workspace: string | null = null): Promise<void> {
  // Pump opened for real → promote from the short mint window to the full
  // reservation grace, so a genuine session isn't reaped as a failed connect.
  const count = await executeCounted(
    `UPDATE desktop_sessions
       SET opened_at = now(), last_active_at = now(),
           expires_at = now() + interval '1 minute' * $2
     WHERE jti = $1 AND status = 'active' AND opened_at IS NULL
       -- Relay-key callers are confined to their own workspace; null = legacy jti-only.
       AND ($3::text IS NULL OR workspace = $3::text)
     RETURNING id`,
    [jti, TUNNEL_SESSION_TTL_MINUTES, workspace],
    SESSION_DB
  );
  console.log(`[Sessions] relay open stamped jti=${jti.slice(0, 8)} (rows=${count})`);
}

/**
 * Layer 2 — the relay reports the pump CLOSED. TELEMETRY ONLY: it records when the tunnel
 * ended and how many bytes moved. It does NOT decide the desktop's fate.
 *
 * It used to. A managed box moved to 'reserved' here and a reservation grace clock started,
 * and the abandonment sweep recycled it when that clock ran out. That made the RELAY the
 * arbiter of desktop lifecycle — and the relay only carries REMOTE users. A LAN user
 * connecting direct never produced a close, so their box was never recycled; a lost close
 * (relay restart, dropped network) did the same to a remote user. Whether your desktop gets
 * cleaned up should not depend on which network path you came in on.
 *
 * The guest decides now: the session prober reads `quser` inside the VM and the lease sweeps act
 * on what it finds (never signed in → the reservation lapses; signed off or idle past the resume
 * window → the desktop is recycled). Identical for remote, LAN, and never-reported-anything.
 *
 * Idempotent: only an 'active' row transitions, so a duplicate close is a no-op.
 */
export async function markSessionClosedByJti(
  jti: string,
  opts: {
    bytesUp?: number | null;
    bytesDown?: number | null;
    reason?: string;
    /** Relay-key callers are confined to this workspace; null/absent = legacy jti-only. */
    workspace?: string | null;
  } = {}
): Promise<void> {
  const reason = opts.reason ?? "relay";
  // Plain 'disconnected' for every session, managed or not. The vdi_desktops lease is
  // untouched — the box stays assigned to its user (that IS the resume window) until the
  // guest-truth sweep decides otherwise.
  const count = await executeCounted(
    `UPDATE desktop_sessions
       SET status = 'disconnected',
           disconnected_at = now(), relay_confirmed_at = now(),
           ended_reason = $2, bytes_up = $3, bytes_down = $4
     WHERE jti = $1 AND status = 'active'
       AND ($5::text IS NULL OR workspace = $5::text)
     RETURNING id`,
    [jti, reason, opts.bytesUp ?? null, opts.bytesDown ?? null, opts.workspace ?? null],
    SESSION_DB
  );
  console.log(
    `[Sessions] relay close (telemetry) jti=${jti.slice(0, 8)} reason=${reason} (rows=${count})`
  );
}

/**
 * Handle an explicit CLIENT disconnect (Disconnect button / beforeunload beacon / Tauri RDP
 * exit). Source #1 of two: a fast, usually-correct HINT that the user stepped away.
 *
 * Deliberately the SAME treatment as the relay close above — close the session row, leave
 * the desktop lease alone. The user is stepping away, not logging off; their Windows session
 * is still live and their apps are still running, so the box stays theirs to resume. When it
 * is actually finished with, the guest says so and recycleFinishedLeases destroys it.
 *
 * Nothing may DEPEND on this signal firing: the client can be killed, the network can drop,
 * the browser tab can vanish. It exists to make the common case prompt and visible, not to
 * carry correctness — that's the guest probe's job.
 *
 * Workspace-scoped so a caller can only touch a session in their own workspace.
 */
export async function disconnectSession(
  _dbIdentifier: string,
  workspace: string,
  sessionId: string
): Promise<void> {
  const count = await executeCounted(
    `UPDATE desktop_sessions
       SET status = 'disconnected',
           disconnected_at = now(), ended_reason = 'client'
     WHERE id = $1 AND workspace = $2 AND status = 'active'
     RETURNING id`,
    [sessionId, workspace],
    SESSION_DB
  );

  if (count === 0) {
    console.log(`[Sessions] session ${sessionId.slice(0, 8)} not found or already ended (rows=0)`);
    return;
  }

  console.log(`[Sessions] session ${sessionId.slice(0, 8)} → disconnected by client (rows=${count})`);
}

/**
 * Get all active sessions for a user in a workspace.
 */
export async function getUserSessions(
  _dbIdentifier: string,
  workspace: string,
  userEmail: string
): Promise<DesktopSession[]> {
  const rows = await query<DesktopSession>(
    `SELECT * FROM desktop_sessions
     WHERE workspace = $1 AND user_email = $2 AND status = 'active'
     ORDER BY created_at DESC`,
    [workspace, userEmail.toLowerCase()],
    SESSION_DB
  );
  console.log(`[Sessions] listed ${rows.length} active session(s) for ${userEmail}`);
  return rows;
}

// ---------------------------------------------------------------------------
// Live occupancy overlay (for the desktops list)
// ---------------------------------------------------------------------------

export interface SessionHolder {
  userEmail: string;
  osUsername: string | null; // Windows username typed at connect (preferred for display)
}

/**
 * Current LIVE session holder per MANAGED desktop, keyed by desktop_id, for a workspace.
 * Lets the desktops list show who's connected even though the direct-connect path tracks
 * occupancy in desktop_sessions and never writes the broker's assigned_user_email. ONE
 * set-based query — never per-desktop.
 *
 * 'active' only. This used to also return 'reserved' rows and the grace deadline they'd be
 * recycled at, but 'reserved' no longer exists: the relay's close callback stopped driving
 * desktop lifecycle (it only ever saw remote users), so there is no held-for-resume status
 * and no reservation clock to display. Whether a box is really still in use is the guest
 * probe's answer now — the desktop list reads loggedOnUser for that.
 */
export async function getSessionHoldersByDesktop(
  workspace: string
): Promise<Map<string, SessionHolder>> {
  const rows = await query<{
    desktop_id: string;
    user_email: string;
    os_username: string | null;
  }>(
    `SELECT DISTINCT ON (desktop_id) desktop_id, user_email, os_username
       FROM desktop_sessions
      WHERE workspace = $1 AND managed AND status = 'active'
      ORDER BY desktop_id, created_at DESC`,
    [workspace],
    SESSION_DB
  );
  const map = new Map<string, SessionHolder>();
  for (const r of rows) {
    map.set(r.desktop_id, {
      userEmail: r.user_email,
      osUsername: r.os_username ?? null,
    });
  }
  console.log(`[Sessions] occupancy overlay holders=${rows.length} ws=${workspace}`);
  return map;
}

// ---------------------------------------------------------------------------
// Expired session cleanup
//
// REMOVED: cleanupExpiredSessions(). It was its own round trip that every connect
// route fired just before createSession — same table, same db, and nothing read its
// result. It is now the `reaped` CTE inside createSession's single statement, so the
// reap still happens on exactly the same schedule (opportunistically, per connect)
// for one fewer database round trip.
//
// What it reaps is unchanged: only FAILED connects — sessions that never opened their
// pump (bad password / unreachable) past the short mint window — so their target IP
// frees fast for a retry. It never touches a session that actually OPENED: reaping a
// telemetry row does not free a desktop anyway. Whether a box is still in use is the
// guest probe's answer now (recycleFinishedLeases), so nothing here can release a used box
// to the next user by accident.
// ---------------------------------------------------------------------------
