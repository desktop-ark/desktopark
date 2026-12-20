import { NextResponse } from "next/server";
import { auth, isDeviceSession } from "@/lib/api-auth";
import { guardPrincipal } from "@/lib/rate-limit";
import {
  validateApiKey,
  getDbParams,
  requireWorkspace,
} from "@/app/api/auth/dostuff";
import {
  VDI_POOL_LIMITS,
  validateOsUsername,
  normalizeOsUsername,
} from "@/lib/validation";
import { poolDesktopCounts, EMPTY_POOL_COUNTS } from "@/lib/providers/hyperv/pools";
import { listEntitledPools } from "@/lib/providers/hyperv/pool-members";
import { findExistingAssignments } from "@/lib/providers/hyperv/broker";

// ============================================================================
// End-user pool launcher surface.
//
//   GET /api/pools/mine?username=<windows sign-in name>
//     -> ONLY the pools that Windows account is entitled to
//
// Entitlement identity is the WINDOWS sign-in name (vdi_pool_members.os_username),
// which is unrelated to the OAuth email that authenticates the caller — the two
// never map to each other, by design. So the client collects the Windows account
// ONCE at desktop sign-in and passes it here; this route resolves the real
// entitlement set instead of returning the whole workspace and deferring the gate
// to connect time.
//
// This is NOT the security boundary and must not be mistaken for one:
//   - The caller is already authenticated (OAuth session / desktop token) and
//     workspace-scoped, so `username` can only enumerate within the caller's own
//     workspace.
//   - Possession of the account is proved at NLA on the target, and the
//     authoritative entitlement check still runs server-side at connect time in
//     broker.ensureManagedAssignment. A user who names an account they don't own
//     learns that account's pool list and nothing more — they cannot connect.
//
// Two flat queries (entitled pools + one aggregate counts) — never a per-pool loop.
// ============================================================================

export async function GET(req: Request) {
  // allowDeviceToken: an appliance has no web session — it lists pools for the
  // Windows account typed at the device. Consistent with the boundary described
  // above: the token is workspace-scoped, so `username` can only enumerate
  // within its own workspace, and naming an account you don't own still gets you
  // nothing at connect time (NLA + ensureManagedAssignment). Without this the
  // lease routes are reachable but the list that feeds them is not.
  const session = await auth({ allowDeviceToken: true });
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Enumeration oracle (any username → its pools): the tightest limit we have.
  const limited = await guardPrincipal("poolsMine", req, {
    workspace,
    principal: userid,
    isDevice: isDeviceSession(session!),
  });
  if (limited) return limited;

  try {
    // The Windows account whose entitlements we're resolving. Required: without it
    // there is no entitlement identity, and returning the workspace's full pool
    // list as a fallback would leak every pool to every caller.
    const raw = new URL(req.url).searchParams.get("username") ?? "";
    const nameCheck = validateOsUsername(raw);
    if (!nameCheck.valid) {
      return NextResponse.json({ error: "A Windows username is required" }, { status: 400 });
    }
    const osUsername = normalizeOsUsername(raw);

    const ctx = { dbIdentifier, workspace };
    // Three flat queries (entitled pools + one aggregate counts + this user's
    // existing assignments) — never a per-pool loop. The assignments ride along
    // because `available` alone misleads a returning user: their desktop is
    // ASSIGNED (used boxes never re-enter the pool), so a full pool shows 0 free
    // while the broker would happily reconnect them. The client uses it to keep
    // the button live as "Reconnect".
    const [pools, counts, mine] = await Promise.all([
      listEntitledPools(ctx, osUsername, VDI_POOL_LIMITS.maxPoolsPerWorkspace),
      poolDesktopCounts(ctx),
      findExistingAssignments(ctx, osUsername),
    ]);
    const enriched = pools
      .filter((p) => p.enabled)
      .map((p) => {
        const stats = counts.get(p.id) ?? EMPTY_POOL_COUNTS;
        return {
          id: p.id,
          name: p.name,
          description: p.description,
          assignmentModel: p.assignmentModel,
          enabled: p.enabled,
          available: stats.available,
          // The desktop already assigned to THIS Windows account in this pool
          // (null = none). Advisory for the UI only — the lease re-derives it.
          yourDesktopName: mine.get(p.id) ?? null,
        };
      });
    console.log(
      `[API CALL] ${new Date().toISOString()} GET /api/pools/mine osUser=${osUsername} caller=${userid} workspace=${workspace} — ${enriched.length} entitled pool(s) returned`
    );
    return NextResponse.json(enriched);
  } catch (error) {
    console.error(`[API CALL] GET /api/pools/mine error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
