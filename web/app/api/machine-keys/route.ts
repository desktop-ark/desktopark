import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  requireAdminFromDb,
  requireWorkspace,
  getDomainFromSession,
  getDbParams,
  logActivity,
  validateUuid,
} from "@/app/api/auth/dostuff";
import { sanitizeInput, validateTextField, validateClusterId } from "@/lib/validation";
import {
  createMachineKey,
  listMachineKeys,
  MachineKeyLimitError,
  MachineKeyTargetError,
  type MachineKeyKind,
} from "@/lib/machine-keys";
import { MACHINE_KEY_LIMITS } from "@/lib/machine-key-limits";
import { relayVerifyPublicKey } from "@/lib/tunnel-signing";

/**
 * Machine keys — the per-workspace credential a customer's on-prem AGENT (bound
 * to one cluster) or DMZ RELAY (bound to one relay endpoint) presents to us.
 * Replaces handing anyone the global VDI_INTERNAL_SECRET. Admin-only and
 * workspace-scoped; the plaintext is shown ONCE at mint. See lib/machine-keys.ts.
 */

/** The relay's TUNNEL_VERIFY_PUBKEY, or null (logged) when signing isn't configured. */
function verifyKeyOrNull(ts: string): string | null {
  try {
    return relayVerifyPublicKey();
  } catch (error) {
    console.error(`[API CALL] ${ts} machine-keys: relay signing key unavailable: ${String(error)}`);
    return null;
  }
}

/**
 * GET /api/machine-keys
 * Live keys for the active workspace (never key material) + the public relay
 * verification key the relay setup panel needs.
 */
export async function GET(req: Request) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { workspaceId } = getDomainFromSession(session);
  const ts = new Date().toISOString();

  try {
    const keys = await listMachineKeys(workspaceId!);
    console.log(`[API CALL] ${ts} machine-keys GET: ${keys.length} key(s)`);
    return NextResponse.json({
      keys,
      max: MACHINE_KEY_LIMITS.MAX_ACTIVE_PER_WORKSPACE,
      relayVerifyPublicKey: verifyKeyOrNull(ts),
    });
  } catch (error) {
    console.error(`[API CALL] ${ts} machine-keys GET error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/machine-keys — mint a key (plaintext returned ONCE, never stored).
 * Body: { kind: "agent", label, clusterId } | { kind: "relay", label, relayEndpointId }
 */
export async function POST(req: Request) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { workspaceId } = getDomainFromSession(session);
  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const ts = new Date().toISOString();
  const ipAddress = req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const kind: MachineKeyKind | null = body.kind === "agent" ? "agent" : body.kind === "relay" ? "relay" : null;
  if (!kind) return NextResponse.json({ error: "Invalid key type" }, { status: 400 });

  // Mandatory name: a non-expiring credential you cannot identify is one you will never dare revoke.
  const label = sanitizeInput(String(body.label ?? ""));
  const labelCheck = validateTextField(label, "Key name", MACHINE_KEY_LIMITS.LABEL_MAX_LENGTH);
  if (!labelCheck.valid) return NextResponse.json({ error: labelCheck.error }, { status: 400 });
  if (label.trim().length < MACHINE_KEY_LIMITS.LABEL_MIN_LENGTH) {
    return NextResponse.json(
      { error: `Key name must be at least ${MACHINE_KEY_LIMITS.LABEL_MIN_LENGTH} characters` },
      { status: 400 }
    );
  }

  let clusterId: string | null = null;
  let relayEndpointId: string | null = null;
  if (kind === "agent") {
    clusterId = String(body.clusterId ?? "").trim();
    const c = validateClusterId(clusterId);
    if (!c.valid) return NextResponse.json({ error: c.error }, { status: 400 });
  } else {
    relayEndpointId = String(body.relayEndpointId ?? "").trim();
    if (!validateUuid(relayEndpointId).valid) {
      return NextResponse.json({ error: "Select a relay" }, { status: 400 });
    }
  }

  try {
    const minted = await createMachineKey({
      workspaceId: workspaceId!,
      kind,
      label,
      clusterId,
      relayEndpointId,
      createdBy: userEmail,
    });

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "machine_key_minted",
      "machine_key",
      minted.id,
      { kind, label: label.trim(), clusterId, relayEndpointId },
      ipAddress
    );
    console.log(`[API CALL] ${ts} machine-keys: minted ${kind} key "${label.trim()}" — by: ${userEmail}`);

    return NextResponse.json({
      id: minted.id,
      key: minted.key,
      kind,
      // Everything else the relay's env needs, so the admin copies it in one go.
      ...(kind === "relay"
        ? { relaySetup: { relayId: relayEndpointId?.toLowerCase(), verifyPublicKey: verifyKeyOrNull(ts) } }
        : { agentSetup: { clusterId, workspace, dbIdentifier } }),
    });
  } catch (error) {
    if (error instanceof MachineKeyTargetError) {
      return NextResponse.json({ error: "Relay not found" }, { status: 404 });
    }
    if (error instanceof MachineKeyLimitError) {
      console.error(`[API CALL] ${ts} machine-keys: workspace ${workspace} at key cap (${error.current})`);
      return NextResponse.json(
        { error: "This workspace has reached its key limit. Revoke an unused one first." },
        { status: 429 }
      );
    }
    console.error(`[API CALL] ${ts} machine-keys POST error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
