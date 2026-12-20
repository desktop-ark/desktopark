import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { validateOsUsername, normalizeOsUsername } from "@/lib/validation";
import { resetPoolMfa, unlockPoolMfa } from "@/lib/pool-mfa";

// ============================================================================
// Pool-user authenticator (TOTP) administration.
//
//   DELETE /api/pools/mfa   -> reset enrollment  { username }   (admin)
//   PATCH  /api/pools/mfa   -> clear lockout     { username }   (admin)
//
// READS live on GET /api/pools/access, which already lists one row per Windows
// user — MFA status is merged there rather than duplicated into a second list.
//
// There is deliberately NO enroll action: enrollment is TOFU (the user scans the
// QR the lease route hands them), so an admin never holds someone's secret.
// Reset soft-deletes the row so the user re-enrolls with a NEW secret; unlock is
// the lighter fix that keeps their existing authenticator working.
//
// IDENTITY = the WINDOWS sign-in name, normalized exactly as the lease gate
// normalizes it, so a reset always targets the row the gate reads.
//
// Both actions are gated by a REAL-TIME DB admin check (not the cached JWT role)
// because clearing an MFA gate is security-sensitive. Static "mfa" segment so it
// never collides with the dynamic /api/pools/[id] route.
// ============================================================================

/** Read the Windows username from a JSON body, tolerating an empty body. */
async function readUsername(req: Request): Promise<string | null> {
  if (!req.headers.get("content-length") || req.headers.get("content-length") === "0") {
    return null;
  }
  try {
    const body = (await req.json()) as { username?: unknown };
    return typeof body.username === "string" ? body.username : null;
  } catch {
    return null;
  }
}

/** Shared auth + validation preamble for both mutations. */
async function authorize(req: Request): Promise<
  | { ok: false; response: NextResponse }
  | {
      ok: true;
      ctx: { dbIdentifier: string; workspace: string };
      osUsername: string;
      actor: string;
    }
> {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return { ok: false, response: wsCheck };
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return { ok: false, response: adminCheck };

  const rawUser = await readUsername(req);
  const userCheck = validateOsUsername(rawUser ?? "");
  if (!userCheck.valid) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: userCheck.error ?? "Invalid Windows username" },
        { status: 400 }
      ),
    };
  }

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  return {
    ok: true,
    ctx: { dbIdentifier, workspace },
    osUsername: normalizeOsUsername(rawUser!),
    actor: userid ?? "unknown",
  };
}

export async function DELETE(req: Request) {
  const gate = await authorize(req);
  if (!gate.ok) return gate.response;
  const { ctx, osUsername, actor } = gate;
  const ts = new Date().toISOString();

  try {
    const reset = await resetPoolMfa(ctx, osUsername);
    await logActivity(
      ctx.dbIdentifier,
      ctx.workspace,
      actor,
      "vdi_pool_mfa_reset",
      "vdi_pool_user_mfa",
      null,
      { member: osUsername, reset }
    );
    console.log(
      `[API CALL] ${ts} DELETE /pools/mfa workspace=${ctx.workspace} user=${osUsername} — ${reset} rows reset`
    );
    // `reset: 0` means nothing was enrolled — reported so the UI can say so,
    // not treated as an error (the end state the admin wanted is the same).
    return NextResponse.json({ success: true, reset });
  } catch (err) {
    console.error(`[API CALL] ${ts} DELETE /pools/mfa error: ${String(err)}`);
    return NextResponse.json({ error: "Unable to reset authenticator" }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  const gate = await authorize(req);
  if (!gate.ok) return gate.response;
  const { ctx, osUsername, actor } = gate;
  const ts = new Date().toISOString();

  try {
    const unlocked = await unlockPoolMfa(ctx, osUsername);
    await logActivity(
      ctx.dbIdentifier,
      ctx.workspace,
      actor,
      "vdi_pool_mfa_unlock",
      "vdi_pool_user_mfa",
      null,
      { member: osUsername, unlocked }
    );
    console.log(
      `[API CALL] ${ts} PATCH /pools/mfa workspace=${ctx.workspace} user=${osUsername} — ${unlocked} rows unlocked`
    );
    return NextResponse.json({ success: true, unlocked });
  } catch (err) {
    console.error(`[API CALL] ${ts} PATCH /pools/mfa error: ${String(err)}`);
    return NextResponse.json({ error: "Unable to unlock authenticator" }, { status: 500 });
  }
}
