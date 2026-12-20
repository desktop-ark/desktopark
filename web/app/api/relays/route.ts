import { NextResponse } from "next/server";
import { auth, isDeviceSession } from "@/lib/api-auth";
import { guardPrincipal } from "@/lib/rate-limit";
import {
  validateApiKey,
  requireAdminFromDb,
  requireWorkspace,
  getDomainFromSession,
  getDbParams,
  logActivity,
} from "@/app/api/auth/dostuff";
import { systemQuery } from "@/lib/db";
import {
  RELAY_LIMITS,
  validateTextField,
  validatePositiveInteger,
  validateWssBaseUrl,
  validateWssUrl,
  sanitizeInput,
} from "@/lib/validation";

// Shared table in the system DB — EVERY query MUST filter workspace_id (tenant
// isolation, honoring any X-Workspace-Id override) AND deleted_at IS NULL.
interface RelayRow {
  id: string;
  label: string;
  wss_base_url: string;
  region: string | null;
  priority: number;
  is_default: boolean;
  enabled: boolean;
  guac_url: string | null;
  bridge_url: string | null;
  token_mode: string;
}

/**
 * GET /api/relays
 *   default        -> ENABLED endpoints for the native switcher:
 *                     [{ id, label, region, isDefault }] (any member)
 *   ?manage=1      -> ALL non-deleted endpoints, full fields, for the settings
 *                     admin UI (admin only)
 */
export async function GET(req: Request) {
  // allowDeviceToken: an appliance needs the switcher list too — a fleet spread
  // across sites picks its nearest relay the same way a laptop does. Read-only
  // workspace metadata (label/region/default), already scoped to the caller's
  // workspace; ?manage=1 stays admin-only below, so a device sees no more than
  // the dropdown needs.
  const session = await auth({ allowDeviceToken: true });
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  const { workspaceId } = getDomainFromSession(session);

  const { workspace, userid } = getDbParams(session);
  const limited = await guardPrincipal("relaysList", req, {
    workspace,
    principal: userid ?? "unknown",
    isDevice: isDeviceSession(session!),
  });
  if (limited) return limited;

  const manage = new URL(req.url).searchParams.get("manage") === "1";

  try {
    if (manage) {
      const adminCheck = await requireAdminFromDb(session);
      if (adminCheck) return adminCheck;
      const rows = await systemQuery<RelayRow>(
        `SELECT id, label, wss_base_url, region, priority, is_default, enabled, guac_url, bridge_url, token_mode
           FROM relay_endpoints
          WHERE workspace_id = $1 AND deleted_at IS NULL
          ORDER BY priority ASC, label ASC`,
        [workspaceId]
      );
      return NextResponse.json(
        rows.map((r) => ({
          id: r.id,
          label: r.label,
          wssBaseUrl: r.wss_base_url,
          region: r.region,
          priority: r.priority,
          isDefault: r.is_default,
          enabled: r.enabled,
          guacUrl: r.guac_url,
          bridgeUrl: r.bridge_url,
          tokenMode: r.token_mode,
        }))
      );
    }

    // Switcher: the ACTIVE workspace's enabled relays. workspaceId already
    // reflects any X-Workspace-Id override, so switching workspace refetches this
    // and the client's relay dropdown follows along.
    const rows = await systemQuery<RelayRow>(
      `SELECT id, label, region, is_default
         FROM relay_endpoints
        WHERE workspace_id = $1 AND deleted_at IS NULL AND enabled = true
        ORDER BY priority ASC, label ASC`,
      [workspaceId]
    );
    return NextResponse.json(
      rows.map((r) => ({ id: r.id, label: r.label, region: r.region, isDefault: r.is_default }))
    );
  } catch (error) {
    console.error(`[API CALL] ${new Date().toISOString()} relays GET error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/relays — create a relay endpoint (admin only).
 * Body: { label, wssBaseUrl, region?, priority?, isDefault?, enabled? }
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

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const label = sanitizeInput(String(body.label ?? ""));
  const wssBaseUrl = sanitizeInput(String(body.wssBaseUrl ?? ""));
  const region = body.region != null ? sanitizeInput(String(body.region)) : null;
  const priority = body.priority ?? 100;
  const isDefault = body.isDefault === true;
  const enabled = body.enabled !== false; // default true
  // Optional browser-service URLs (a desktop-only relay leaves them null).
  const guacUrl = body.guacUrl != null && String(body.guacUrl).trim() ? sanitizeInput(String(body.guacUrl)) : null;
  const bridgeUrl = body.bridgeUrl != null && String(body.bridgeUrl).trim() ? sanitizeInput(String(body.bridgeUrl)) : null;
  // Token mode is chosen at creation (eddsa unless asked). legacy-hs256 is the
  // only way to get in-browser sessions; PATCH can only ever upgrade to eddsa.
  if (body.tokenMode !== undefined && body.tokenMode !== "eddsa" && body.tokenMode !== "legacy-hs256") {
    return NextResponse.json({ error: "Invalid token mode" }, { status: 400 });
  }
  const tokenMode = body.tokenMode === "legacy-hs256" ? "legacy-hs256" : "eddsa";
  if (tokenMode === "legacy-hs256" && (!process.env.TUNNEL_HMAC_SECRET || !process.env.TUNNEL_ENC_KEY)) {
    console.error(`[API CALL] ${new Date().toISOString()} POST /api/relays: legacy-hs256 requested but TUNNEL_HMAC_SECRET / TUNNEL_ENC_KEY are not configured`);
    return NextResponse.json(
      { error: "Legacy relays need TUNNEL_HMAC_SECRET and TUNNEL_ENC_KEY set on the control plane" },
      { status: 400 }
    );
  }

  const labelCheck = validateTextField(label, "Label", RELAY_LIMITS.labelMaxLength);
  if (!labelCheck.valid) return NextResponse.json({ error: labelCheck.error }, { status: 400 });
  const urlCheck = validateWssBaseUrl(wssBaseUrl);
  if (!urlCheck.valid) return NextResponse.json({ error: urlCheck.error }, { status: 400 });
  if (region && region.length > RELAY_LIMITS.regionMaxLength) {
    return NextResponse.json({ error: "Region is too long" }, { status: 400 });
  }
  const prCheck = validatePositiveInteger(priority, "Priority", RELAY_LIMITS.priorityMin, RELAY_LIMITS.priorityMax);
  if (!prCheck.valid) return NextResponse.json({ error: prCheck.error }, { status: 400 });
  if (guacUrl) {
    const c = validateWssUrl(guacUrl, "Guacamole URL");
    if (!c.valid) return NextResponse.json({ error: c.error }, { status: 400 });
  }
  if (bridgeUrl) {
    const c = validateWssUrl(bridgeUrl, "Bridge URL");
    if (!c.valid) return NextResponse.json({ error: c.error }, { status: 400 });
  }

  try {
    const countRows = await systemQuery<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM relay_endpoints WHERE workspace_id = $1 AND deleted_at IS NULL`,
      [workspaceId]
    );
    if ((countRows[0]?.n ?? 0) >= RELAY_LIMITS.maxEndpoints) {
      return NextResponse.json(
        { error: `You can have at most ${RELAY_LIMITS.maxEndpoints} relays` },
        { status: 400 }
      );
    }

    // Only one default per workspace — clear the previous default in ONE update.
    if (isDefault) {
      await systemQuery(
        `UPDATE relay_endpoints SET is_default = false
          WHERE workspace_id = $1 AND deleted_at IS NULL AND is_default = true`,
        [workspaceId]
      );
    }

    const inserted = await systemQuery<{ id: string }>(
      `INSERT INTO relay_endpoints (workspace_id, label, wss_base_url, region, priority, is_default, enabled, guac_url, bridge_url, token_mode)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [workspaceId, label, wssBaseUrl, region, Number(priority), isDefault, enabled, guacUrl, bridgeUrl, tokenMode]
    );

    await logActivity(
      dbIdentifier,
      workspace,
      userid ?? "unknown",
      "relay_endpoint_created",
      "relay_endpoint",
      inserted[0]?.id ?? null,
      { label, wssBaseUrl },
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip")
    );

    return NextResponse.json({ id: inserted[0]?.id }, { status: 201 });
  } catch (error) {
    console.error(`[API CALL] ${new Date().toISOString()} relays POST error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
