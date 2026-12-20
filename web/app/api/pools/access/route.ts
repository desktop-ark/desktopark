import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  requireWorkspace,
  requireRole,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { listWorkspaceEntitlements } from "@/lib/providers/hyperv/pool-members";
import { listPoolMfaStatus, type PoolMfaStatusRow } from "@/lib/pool-mfa";
import { VDI_MAX_ACCESS_ROWS } from "@/lib/vdi-broker-limits";
import { MFA_LIMITS } from "@/lib/mfa-limits";

// ============================================================================
// GET /api/pools/access — workspace-wide VDI entitlements, grouped BY USER.
//
// Powers the Access tab (who can claim a desktop, across every pool). This is a
// read-only aggregate of the same vdi_pool_members data the per-pool dialog uses;
// writes still go through the admin-gated POST/DELETE on /api/pools/:id/members.
//
// Admins additionally get each user's appliance-authenticator (TOTP) status
// merged in, so "who can claim" and "who has proven who they are" read as one
// table. Bounded queries fired in ONE parallel batch and joined in memory —
// never per-user (no N+1).
//
// Workspace-scoped for row isolation, bounded by VDI_MAX_ACCESS_ROWS. Static
// "access" segment so it never collides with /api/pools/[id]/members.
// ============================================================================

/**
 * Enrollment status is withheld from non-admins on purpose: pool MFA is
 * self-enrolled on first use (TOFU), so "this entitled username has NOT enrolled
 * yet" is exactly the targeting hint someone would need to squat an enrollment.
 *
 * Because that IS the security boundary, disclosure is gated on the REAL-TIME db
 * role (requireAdminFromDb) — the same gate /api/pools/mfa uses for its writes, so
 * a demoted admin holding a stale JWT stops seeing enrollment state immediately
 * rather than at the next token refresh.
 */
interface AccessUser {
  osUsername: string;
  pools: { poolId: string; poolName: string }[];
  mfa: PoolMfaStatusRow | null;
  /** True once entitlement is gone but an enrollment row lingers — cleanup target. */
  orphanedMfa?: boolean;
}

export async function GET(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  const roleCheck = requireRole(session, "member");
  if (roleCheck) return roleCheck;

  const { dbIdentifier, workspace } = getDbParams(session);
  const ts = new Date().toISOString();
  try {
    const ctx = { dbIdentifier, workspace };

    // The cached JWT role is used ONLY as a fast negative — to skip work for an
    // obvious member. It never grants disclosure; the db answer below does that.
    const jwtSaysAdmin = !requireRole(session, "admin");

    // All three in parallel — ONE round trip regardless of user count. The role
    // check hits the SYSTEM db and the two lists hit the TENANT db, so they can't
    // be folded into a single statement anyway. The enrollment read is speculative
    // (a demoted admin pays for one wasted read and still sees nothing).
    const [rows, isAdmin, mfaRowsMaybe] = await Promise.all([
      listWorkspaceEntitlements(ctx, VDI_MAX_ACCESS_ROWS),
      // requireAdminFromDb resolves null when authorized, a NextResponse when not.
      jwtSaysAdmin
        ? requireAdminFromDb(session).then((deny) => deny === null)
        : Promise.resolve(false),
      jwtSaysAdmin
        ? listPoolMfaStatus(ctx, MFA_LIMITS.POOL_MFA_MAX_LIST_ROWS)
        : Promise.resolve([] as PoolMfaStatusRow[]),
    ]);

    // Speculative read is DISCARDED unless the db confirmed the role.
    const mfaRows = isAdmin ? mfaRowsMaybe : [];

    // Group flat (user, pool) rows into one entry per Windows user. Rows arrive
    // sorted by username then pool name, so pools land ordered under each user.
    const byUser = new Map<string, AccessUser>();
    for (const r of rows) {
      let u = byUser.get(r.osUsername);
      if (!u) {
        u = { osUsername: r.osUsername, pools: [], mfa: null };
        byUser.set(r.osUsername, u);
      }
      u.pools.push({ poolId: r.poolId, poolName: r.poolName });
    }

    // Overlay enrollment status. An enrollment whose entitlement was revoked
    // still gets a row (with no pools) so an admin can find and clear it —
    // silently dropping it would hide a live credential.
    for (const m of mfaRows) {
      const existing = byUser.get(m.osUsername);
      if (existing) {
        existing.mfa = m;
      } else {
        byUser.set(m.osUsername, {
          osUsername: m.osUsername,
          pools: [],
          mfa: m,
          orphanedMfa: true,
        });
      }
    }

    const users = [...byUser.values()].sort((a, b) =>
      a.osUsername.localeCompare(b.osUsername)
    );

    console.log(
      `[API CALL] ${ts} GET /pools/access workspace=${workspace} admin=${isAdmin} — ${users.length} users / ${rows.length} entitlements / ${mfaRows.length} enrollments`
    );
    return NextResponse.json({ users, mfaVisible: isAdmin });
  } catch (err) {
    console.error(`[API CALL] ${ts} GET /pools/access error: ${String(err)}`);
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}
