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
import {
  validateUuid,
  validateSamAccountName,
  validateAdDisplayName,
  validateInitialPassword,
} from "@/lib/validation";
import {
  createAdUser,
  listAdUsers,
  AdProvisioningError,
} from "@/lib/providers/hyperv/ad-users";
import { VDI_MAX_AD_USER_POOLS } from "@/lib/vdi-broker-limits";

// ============================================================================
// VDI AD user provisioning (fire-and-forget — we provision, we don't reconcile).
//
//   GET  /api/ad-users  -> list users WE provisioned (action log)          (member)
//   POST /api/ad-users  -> create user + entitle to pools + seed groups     (admin)
//
// The initial password is admin-supplied and NEVER logged/persisted (redacted from
// the job payload on completion). Error messages stay generic unless they're safe
// app-level guidance (AdProvisioningError). Workspace-scoped (row-level isolation).
// ============================================================================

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
    const users = await listAdUsers({ dbIdentifier, workspace });
    return NextResponse.json({ users });
  } catch (err) {
    console.error(`[API CALL] ${ts} GET /ad-users error: ${String(err)}`);
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
}

export async function POST(req: Request) {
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
    let body: {
      sam?: unknown;
      displayName?: unknown;
      password?: unknown;
      mustChangePassword?: unknown;
      poolIds?: unknown;
    };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const sam = typeof body.sam === "string" ? body.sam : "";
    const displayName = typeof body.displayName === "string" ? body.displayName : "";
    const password = typeof body.password === "string" ? body.password : "";
    const mustChangePassword = body.mustChangePassword === true;
    const poolIds = Array.isArray(body.poolIds)
      ? body.poolIds.filter((p): p is string => typeof p === "string")
      : [];

    const samCheck = validateSamAccountName(sam);
    if (!samCheck.valid) return NextResponse.json({ error: samCheck.error }, { status: 400 });
    const nameCheck = validateAdDisplayName(displayName);
    if (!nameCheck.valid) return NextResponse.json({ error: nameCheck.error }, { status: 400 });
    const pwCheck = validateInitialPassword(password);
    if (!pwCheck.valid) return NextResponse.json({ error: pwCheck.error }, { status: 400 });

    if (poolIds.length === 0) {
      return NextResponse.json({ error: "Select at least one pool" }, { status: 400 });
    }
    if (poolIds.length > VDI_MAX_AD_USER_POOLS) {
      return NextResponse.json(
        { error: `A user may be assigned to at most ${VDI_MAX_AD_USER_POOLS} pools` },
        { status: 400 }
      );
    }
    for (const pid of poolIds) {
      if (!validateUuid(pid).valid) {
        return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
      }
    }

    const { sam: createdSam, upn } = await createAdUser(
      { dbIdentifier, workspace },
      { sam, displayName, password, mustChangePassword, poolIds },
      actor
    );

    // Audit the ACTION — never the password.
    await logActivity(dbIdentifier, workspace, actor, "vdi_ad_user_create", "vdi_ad_user", createdSam, {
      upn,
      pools: poolIds.length,
      mustChangePassword,
    });

    return NextResponse.json({ success: true, sam: createdSam, upn });
  } catch (err) {
    console.error(`[API CALL] ${ts} POST /ad-users error: ${String(err)}`);
    if (err instanceof AdProvisioningError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json({ error: "Unable to create user" }, { status: 500 });
  }
}
