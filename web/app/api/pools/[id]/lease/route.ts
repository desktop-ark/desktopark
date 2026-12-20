import { NextResponse } from "next/server";
import { auth, isDeviceSession } from "@/lib/api-auth";
import { guardPrincipal } from "@/lib/rate-limit";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  validateTotpCode,
} from "@/app/api/auth/dostuff";
import { validateUuid, validateOsUsername, normalizeOsUsername } from "@/lib/validation";
import {
  claimDesktop,
  releaseDesktop,
  BrokerError,
  type BrokerErrorCode,
} from "@/lib/providers/hyperv/broker";
import { isUserEntitled } from "@/lib/providers/hyperv/pool-members";
import { getPoolMfa, issuePoolEnrollment, verifyPoolTotp } from "@/lib/pool-mfa";
import { isVdiMaintenance } from "@/lib/vdi-maintenance";

// ============================================================================
// VDI connection-broker endpoints (Layer 2 — leasing).
//
//   POST   /api/pools/:id/lease   -> claim a desktop from the pool for the user
//   DELETE /api/pools/:id/lease   -> release a leased desktop ({ desktopId })
//
// The client claims a desktop here, then calls the existing
// POST /api/desktops/:desktopId/rdp-info to mint the tunnel token. Keeping the
// two steps separate reuses the working token-mint path untouched.
//
// Error messages are intentionally generic: real causes are logged
// server-side only.
// ============================================================================

/** Map a typed broker failure to a safe HTTP status + generic client message. */
const BROKER_HTTP: Record<BrokerErrorCode, { status: number; message: string }> = {
  POOL_NOT_FOUND: { status: 404, message: "Pool not found" },
  POOL_DISABLED: { status: 409, message: "Pool is not available" },
  NOT_ENTITLED: { status: 403, message: "You don't have access to this pool" },
  USER_LIMIT: { status: 429, message: "Desktop limit reached" },
  NO_CAPACITY: { status: 503, message: "No desktops available right now" },
  BUSY: { status: 409, message: "Desktop is currently in use" },
  // The one refusal that IS informative on purpose: "maintenance" tells the user this is
  // planned and temporary, not an outage — and discloses nothing about the infrastructure.
  MAINTENANCE: { status: 503, message: "Desktops are temporarily unavailable for scheduled maintenance. Please try again later." },
};

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  // allowDeviceToken: appliances lease pools, but ONLY through the TOTP gate
  // below — enabling device access and requiring the authenticator land as one
  // change, so there was never a moment where the fleet token could lease bare.
  const session = await auth({ allowDeviceToken: true });
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const ts = new Date().toISOString();

  // Capacity-spending write in front of the pool TOTP gate.
  const limited = await guardPrincipal("poolLease", req, {
    workspace,
    principal: userEmail,
    isDevice: isDeviceSession(session!),
  });
  if (limited) return limited;

  try {
    const { id: poolId } = await params;
    const idCheck = validateUuid(poolId);
    if (!idCheck.valid) {
      return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
    }

    // The WINDOWS sign-in name — the entitlement identity, and now required to lease.
    // Validated through the shared rules, never trusted raw: it is fed straight into the
    // entitlement lookup that decides whether this caller may spend pool capacity.
    let body: Record<string, unknown> = {};
    if (req.headers.get("content-length") && req.headers.get("content-length") !== "0") {
      try {
        body = await req.json();
      } catch {
        return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
      }
    }
    const rawUser = typeof body.username === "string" ? body.username : "";
    const nameCheck = validateOsUsername(rawUser);
    if (!nameCheck.valid) {
      return NextResponse.json({ error: "A Windows username is required" }, { status: 400 });
    }
    const osUser = normalizeOsUsername(rawUser);

    // --- Appliance MFA gate --------------------------------------------------
    // A device-token caller is the whole FLEET: the typed username is the
    // entitlement identity with nothing proving the person typing it. Require a
    // TOTP code bound to (workspace, username) before any capacity is spent.
    // Personal sign-ins skip this — they authenticated as a human already
    // (OAuth + the web MFA gate).
    if (isDeviceSession(session!)) {
      const mfaCtx = { dbIdentifier, workspace };
      const code = typeof body.totpCode === "string" ? body.totpCode.trim() : "";
      const mfaRow = await getPoolMfa(mfaCtx, osUser);

      if (!mfaRow || !mfaRow.totp_enabled) {
        // Unenrolled (or scan pending). Enrollment is offered ONLY to entitled
        // usernames — with a fleet-shared token, "type a name, get a QR" would
        // let anyone pre-register arbitrary names. Unentitled callers get the
        // exact refusal the claim itself would give, disclosing nothing new.
        if (!(await isUserEntitled(mfaCtx, poolId, osUser))) {
          console.warn(
            `[API CALL] ${ts} POST /pools/lease mfa: enrollment refused, os=${osUser || "-"} not entitled to pool=${poolId} — device caller ${userEmail}`
          );
          return NextResponse.json({ error: "You don't have access to this pool" }, { status: 403 });
        }
        if (!mfaRow || !code) {
          // No secret yet, or secret issued but no code typed: (re-)display the
          // SAME QR (issuePoolEnrollment is idempotent for a pending row).
          const enr = await issuePoolEnrollment(mfaCtx, osUser, mfaRow, userEmail);
          await logActivity(dbIdentifier, workspace, userEmail, "pool_mfa_enrollment_issued", "vdi_pool", poolId, { osUser });
          console.log(`[API CALL] ${ts} POST /pools/lease mfa: enrollment issued for os=${osUser} (pool=${poolId})`);
          return NextResponse.json(
            { error: "Authenticator enrollment required", mfa: "enroll", otpauthUri: enr.otpauthUri, qrDataUrl: enr.qrDataUrl },
            { status: 401 }
          );
        }
      } else if (!code) {
        return NextResponse.json({ error: "Verification code required", mfa: "required" }, { status: 401 });
      }

      const codeCheck = validateTotpCode(code);
      if (!codeCheck.valid) {
        return NextResponse.json({ error: "Invalid verification code" }, { status: 400 });
      }
      // mfaRow is non-null here: the null case either returned enrollment above
      // or (with a code) re-issued and returned — a code can only be verified
      // against an issued secret.
      const verdict = await verifyPoolTotp(mfaCtx, mfaRow!, code);
      if (verdict === "locked") {
        console.warn(`[API CALL] ${ts} POST /pools/lease mfa: LOCKED os=${osUser} (pool=${poolId})`);
        return NextResponse.json({ error: "Too many attempts. Please try again later." }, { status: 429 });
      }
      if (verdict === "invalid") {
        console.warn(`[API CALL] ${ts} POST /pools/lease mfa: invalid code os=${osUser} (pool=${poolId})`);
        return NextResponse.json({ error: "Invalid verification code" }, { status: 400 });
      }
      if (!mfaRow!.totp_enabled) {
        // First valid code on a pending secret — the enrollment just completed.
        await logActivity(dbIdentifier, workspace, userEmail, "pool_mfa_enrolled", "vdi_pool", poolId, { osUser });
        console.log(`[API CALL] ${ts} POST /pools/lease mfa: enrollment CONFIRMED for os=${osUser}`);
      }
    }

    const leased = await claimDesktop({
      dbIdentifier,
      workspace,
      poolId,
      userEmail,
      osUsername: osUser,
      // Workspace-wide switch, read LIVE from the system db here (the broker is tenant-db
      // only). Passed in rather than checked before the call so the broker can still honor
      // reconnects to an existing lease while the switch is on.
      maintenance: await isVdiMaintenance((session as any)?.workspaceId),
    });

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "vdi_lease_claim",
      "vdi_pool",
      poolId,
      { desktopId: leased.desktopId, reused: leased.reused, model: leased.assignmentModel }
    );

    // No credentials, no host — just the desktop handle. The client connects via
    // the existing rdp-info mint route, which resolves the live IP in the DMZ.
    return NextResponse.json({
      desktopId: leased.desktopId,
      desktopName: leased.vmName,
      assignmentModel: leased.assignmentModel,
      reused: leased.reused,
      // The AD domain this pool's desktops are joined to, resolved server-side. The client
      // signs in with it as given — it is not a preference and there is no UI to change it.
      // null = workgroup pool: sign in with the bare local account, no domain qualifier.
      domain: leased.domain,
      // Which machine you actually got. Diagnostics only — the client logs it so a failed
      // connect names a box you can look up, instead of "couldn't start that desktop".
      // Not a disclosure: the caller was just entitlement-checked for this exact desktop and
      // the same address is on the desktops dashboard.
      ipAddress: leased.ipAddress,
      // Per-pool routing policy for NATIVE clients: "auto" (probe the IP, direct-dial only
      // when the RDP cert names this exact desktop, else relay), "relay-only", or
      // "direct-only". The browser ignores it (no raw TCP) and always relays.
      connectMode: leased.connectMode,
    });
  } catch (err) {
    if (err instanceof BrokerError) {
      const mapped = BROKER_HTTP[err.code];
      console.warn(`[API CALL] ${ts} POST /pools/lease broker: ${err.code} — ${String(err)}`);
      return NextResponse.json({ error: mapped.message }, { status: mapped.status });
    }
    console.error(`[API CALL] ${ts} POST /pools/lease error: ${String(err)}`);
    return NextResponse.json({ error: "Unable to assign a desktop" }, { status: 500 });
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  // allowDeviceToken: the appliance releases its lease when the session ends —
  // often hours after the TOTP challenge, so no MFA freshness is required here.
  // The broker only releases a lease whose HOLDER matches the given username;
  // abusing this to kick someone needs their username + the desktop UUID + the
  // pool id, and every release is audit-logged below.
  const session = await auth({ allowDeviceToken: true });
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const ts = new Date().toISOString();

  const limited = await guardPrincipal("poolRelease", req, {
    workspace,
    principal: userEmail,
    isDevice: isDeviceSession(session!),
  });
  if (limited) return limited;

  try {
    const { id: poolId } = await params;
    const idCheck = validateUuid(poolId);
    if (!idCheck.valid) {
      return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
    }

    let body: Record<string, unknown> = {};
    if (req.headers.get("content-length") && req.headers.get("content-length") !== "0") {
      try {
        body = await req.json();
      } catch {
        return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
      }
    }
    const desktopId = typeof body.desktopId === "string" ? body.desktopId : "";
    const deskCheck = validateUuid(desktopId);
    if (!deskCheck.valid) {
      return NextResponse.json({ error: "Invalid desktop ID" }, { status: 400 });
    }

    // The caller's Windows account — the lease HOLDER identity. Required: without it we cannot
    // tell whose reservation this is, and on a shared appliance token the OAuth identity is the
    // whole fleet. A missing/invalid name is refused rather than released.
    const rawUser = typeof body.username === "string" ? body.username : "";
    const nameCheck = validateOsUsername(rawUser);
    if (!nameCheck.valid) {
      return NextResponse.json({ error: "A Windows username is required" }, { status: 400 });
    }

    const result = await releaseDesktop({
      dbIdentifier,
      workspace,
      poolId,
      desktopId,
      userEmail,
      osUsername: normalizeOsUsername(rawUser),
    });

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "vdi_lease_release",
      "vdi_desktop",
      desktopId,
      { released: result.released, model: result.model }
    );

    return NextResponse.json({ released: result.released });
  } catch (err) {
    if (err instanceof BrokerError) {
      const mapped = BROKER_HTTP[err.code];
      console.warn(`[API CALL] ${ts} DELETE /pools/lease broker: ${err.code} — ${String(err)}`);
      return NextResponse.json({ error: mapped.message }, { status: mapped.status });
    }
    console.error(`[API CALL] ${ts} DELETE /pools/lease error: ${String(err)}`);
    return NextResponse.json({ error: "Unable to release desktop" }, { status: 500 });
  }
}
