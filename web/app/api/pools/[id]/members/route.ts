import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  requireRole,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { validateUuid, validateOsUsername, normalizeOsUsername } from "@/lib/validation";
import { getPool } from "@/lib/providers/hyperv/pools";
import {
  listPoolMembers,
  addPoolMember,
  removePoolMember,
} from "@/lib/providers/hyperv/pool-members";
import { syncPoolGroupMembership } from "@/lib/providers/hyperv/ad-users";
import { VDI_MAX_POOL_MEMBERS } from "@/lib/vdi-broker-limits";

// ============================================================================
// VDI pool entitlement management.
//
//   GET    /api/pools/:id/members   -> list entitled users (any member)
//   POST   /api/pools/:id/members   -> entitle a user  { username }   (admin)
//   DELETE /api/pools/:id/members   -> revoke a user   { username }   (admin)
//
// IDENTITY = the WINDOWS sign-in name (sAMAccountName), NOT the app's OAuth email —
// that email only authenticates the API caller and has no mapping to the account a
// user logs into a desktop with. `jdoe`, `CORP\jdoe` and `jdoe@corp.com` are all
// accepted and normalized to one bare lowercased name, so a grant matches whatever
// form the user types on the connect form.
//
// Entitlement is what the broker checks at connect time. The pool is re-validated
// against the workspace on every call so a member can't be added to a pool in
// another tenant. Error messages stay generic; real causes are logged.
// ============================================================================

/**
 * Read the Windows username from a JSON body, tolerating an empty body. Also accepts
 * the legacy {email} key so an older client build keeps working during a deploy —
 * either way the value is normalized to a bare username.
 */
async function readUsername(req: Request): Promise<string | null> {
  if (!req.headers.get("content-length") || req.headers.get("content-length") === "0") {
    return null;
  }
  try {
    const body = (await req.json()) as { username?: unknown; email?: unknown };
    if (typeof body.username === "string") return body.username;
    return typeof body.email === "string" ? body.email : null;
  } catch {
    return null;
  }
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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
    const { id: poolId } = await params;
    if (!validateUuid(poolId).valid) {
      return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
    }
    const ctx = { dbIdentifier, workspace };
    const pool = await getPool(ctx, poolId);
    if (!pool) {
      return NextResponse.json({ error: "Pool not found" }, { status: 404 });
    }
    const members = await listPoolMembers(ctx, poolId, VDI_MAX_POOL_MEMBERS);
    console.log(`[API CALL] ${ts} GET /pools/${poolId}/members — ${members.length} members`);
    return NextResponse.json({ members });
  } catch (err) {
    console.error(`[API CALL] ${ts} GET /pools/members error: ${String(err)}`);
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const actor = userid ?? "unknown";
  const ts = new Date().toISOString();
  try {
    const { id: poolId } = await params;
    if (!validateUuid(poolId).valid) {
      return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
    }
    const rawUser = await readUsername(req);
    const userCheck = validateOsUsername(rawUser ?? "");
    if (!userCheck.valid) {
      return NextResponse.json(
        { error: userCheck.error ?? "Invalid Windows username" },
        { status: 400 }
      );
    }
    const osUsername = normalizeOsUsername(rawUser!);

    const ctx = { dbIdentifier, workspace };
    const pool = await getPool(ctx, poolId);
    if (!pool) {
      return NextResponse.json({ error: "Pool not found" }, { status: 404 });
    }
    // Disabled = unusable, end to end: no provisioning, no leasing, and no new
    // entitlements. (Revoking one stays allowed — see DELETE.) Re-checked here
    // because the client only hides disabled pools from the dropdown.
    if (!pool.enabled) {
      return NextResponse.json({ error: "Pool is disabled" }, { status: 409 });
    }

    const { added } = await addPoolMember(ctx, poolId, osUsername, actor);
    // Grant OS logon too: add the user to this pool's AD grant group (best-effort — a
    // no-op if the group isn't provisioned or the user is a pre-existing AD account we
    // didn't create). NEVER blocks the entitlement change.
    const groupSync = await syncPoolGroupMembership(ctx, poolId, osUsername, true);
    await logActivity(
      dbIdentifier,
      workspace,
      actor,
      "vdi_pool_member_add",
      "vdi_pool",
      poolId,
      { member: osUsername, added, groupSync: groupSync.enqueued ? "queued" : groupSync.reason }
    );
    // Surface the OS-logon group result so the UI can warn when access was granted
    // but the sign-in group was NOT touched (reasons are app-level + client-safe:
    // group_not_provisioned / user_not_managed / pool_not_found / error).
    return NextResponse.json({
      success: true,
      added,
      groupSync: { enqueued: groupSync.enqueued, reason: groupSync.reason ?? null },
    });
  } catch (err) {
    console.error(`[API CALL] ${ts} POST /pools/members error: ${String(err)}`);
    return NextResponse.json({ error: "Unable to add member" }, { status: 500 });
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const actor = userid ?? "unknown";
  const ts = new Date().toISOString();
  try {
    const { id: poolId } = await params;
    if (!validateUuid(poolId).valid) {
      return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
    }
    const rawUser = await readUsername(req);
    const userCheck = validateOsUsername(rawUser ?? "");
    if (!userCheck.valid) {
      return NextResponse.json(
        { error: userCheck.error ?? "Invalid Windows username" },
        { status: 400 }
      );
    }
    const osUsername = normalizeOsUsername(rawUser!);

    const ctx = { dbIdentifier, workspace };
    const removed = await removePoolMember(ctx, poolId, osUsername);
    // Revoke OS logon too: remove the user from this pool's AD grant group (best-effort).
    const groupSync = await syncPoolGroupMembership(ctx, poolId, osUsername, false);
    await logActivity(
      dbIdentifier,
      workspace,
      actor,
      "vdi_pool_member_remove",
      "vdi_pool",
      poolId,
      { member: osUsername, removed, groupSync: groupSync.enqueued ? "queued" : groupSync.reason }
    );
    return NextResponse.json({ success: true, removed });
  } catch (err) {
    console.error(`[API CALL] ${ts} DELETE /pools/members error: ${String(err)}`);
    return NextResponse.json({ error: "Unable to remove member" }, { status: 500 });
  }
}
