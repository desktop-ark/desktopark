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
import { systemExecuteCounted, systemQuery } from "@/lib/db";
import {
  RELAY_LIMITS,
  validateTextField,
  validatePositiveInteger,
  validateWssBaseUrl,
  validateWssUrl,
  sanitizeInput,
} from "@/lib/validation";

/**
 * PATCH /api/relays/:id — update fields on a relay endpoint (admin only).
 * Body may include any of: label, wssBaseUrl, region, priority, isDefault, enabled,
 * tokenMode ("eddsa" only — a ONE-WAY upgrade off the shared legacy secret; there is
 * deliberately no way back, since a legacy relay accepts tokens minted for any other
 * legacy relay).
 */
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { id } = await params;
  if (!validateUuid(id).valid) return NextResponse.json({ error: "Invalid id" }, { status: 400 });

  const { workspaceId } = getDomainFromSession(session);
  const { dbIdentifier, workspace, userid } = getDbParams(session);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const sets: string[] = [];
  const vals: unknown[] = [];
  let i = 1;

  if (body.label !== undefined) {
    const label = sanitizeInput(String(body.label));
    const c = validateTextField(label, "Label", RELAY_LIMITS.labelMaxLength);
    if (!c.valid) return NextResponse.json({ error: c.error }, { status: 400 });
    sets.push(`label = $${i++}`);
    vals.push(label);
  }
  if (body.wssBaseUrl !== undefined) {
    const url = sanitizeInput(String(body.wssBaseUrl));
    const c = validateWssBaseUrl(url);
    if (!c.valid) return NextResponse.json({ error: c.error }, { status: 400 });
    sets.push(`wss_base_url = $${i++}`);
    vals.push(url);
  }
  if (body.region !== undefined) {
    const region = body.region == null ? null : sanitizeInput(String(body.region));
    if (region && region.length > RELAY_LIMITS.regionMaxLength) {
      return NextResponse.json({ error: "Region is too long" }, { status: 400 });
    }
    sets.push(`region = $${i++}`);
    vals.push(region);
  }
  if (body.guacUrl !== undefined) {
    const url = body.guacUrl == null || String(body.guacUrl).trim() === "" ? null : sanitizeInput(String(body.guacUrl));
    if (url) {
      const c = validateWssUrl(url, "Guacamole URL");
      if (!c.valid) return NextResponse.json({ error: c.error }, { status: 400 });
    }
    sets.push(`guac_url = $${i++}`);
    vals.push(url);
  }
  if (body.bridgeUrl !== undefined) {
    const url = body.bridgeUrl == null || String(body.bridgeUrl).trim() === "" ? null : sanitizeInput(String(body.bridgeUrl));
    if (url) {
      const c = validateWssUrl(url, "Bridge URL");
      if (!c.valid) return NextResponse.json({ error: c.error }, { status: 400 });
    }
    sets.push(`bridge_url = $${i++}`);
    vals.push(url);
  }
  if (body.priority !== undefined) {
    const c = validatePositiveInteger(body.priority, "Priority", RELAY_LIMITS.priorityMin, RELAY_LIMITS.priorityMax);
    if (!c.valid) return NextResponse.json({ error: c.error }, { status: 400 });
    sets.push(`priority = $${i++}`);
    vals.push(Number(body.priority));
  }
  if (body.enabled !== undefined) {
    sets.push(`enabled = $${i++}`);
    vals.push(body.enabled === true);
  }
  if (body.tokenMode !== undefined) {
    if (body.tokenMode !== "eddsa") {
      return NextResponse.json({ error: "Invalid token mode" }, { status: 400 });
    }
    sets.push(`token_mode = 'eddsa'`);
  }
  if (body.isDefault !== undefined) {
    sets.push(`is_default = $${i++}`);
    vals.push(body.isDefault === true);
  }

  if (sets.length === 0) {
    return NextResponse.json({ error: "No valid fields to update" }, { status: 400 });
  }

  try {
    // Enforce single default: if this row becomes the default, clear the others first.
    if (body.isDefault === true) {
      await systemQuery(
        `UPDATE relay_endpoints SET is_default = false
          WHERE workspace_id = $1 AND deleted_at IS NULL AND is_default = true AND id <> $2`,
        [workspaceId, id]
      );
    }

    const idParam = `$${i++}`;
    const wsParam = `$${i++}`;
    vals.push(id, workspaceId);
    // RETURNING is required for a real count — a bare UPDATE reports 0 through
    // the gateway even on success, which 404s a write that actually landed.
    const affected = await systemExecuteCounted(
      `UPDATE relay_endpoints SET ${sets.join(", ")}
        WHERE id = ${idParam} AND workspace_id = ${wsParam} AND deleted_at IS NULL
        RETURNING id`,
      vals
    );
    if (affected === 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    await logActivity(
      dbIdentifier,
      workspace,
      userid ?? "unknown",
      "relay_endpoint_updated",
      "relay_endpoint",
      id,
      { fields: sets.length },
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip")
    );

    return NextResponse.json({ updated: true });
  } catch (error) {
    console.error(`[API CALL] ${new Date().toISOString()} relays PATCH error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * DELETE /api/relays/:id — SOFT delete (sets deleted_at). Admin only.
 * Never hard-deletes: the row stays recoverable.
 */
export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { id } = await params;
  if (!validateUuid(id).valid) return NextResponse.json({ error: "Invalid id" }, { status: 400 });

  const { workspaceId } = getDomainFromSession(session);
  const { dbIdentifier, workspace, userid } = getDbParams(session);

  try {
    const affected = await systemExecuteCounted(
      `UPDATE relay_endpoints SET deleted_at = now()
        WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [id, workspaceId]
    );
    if (affected === 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

    await logActivity(
      dbIdentifier,
      workspace,
      userid ?? "unknown",
      "relay_endpoint_deleted",
      "relay_endpoint",
      id,
      null,
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip")
    );

    return NextResponse.json({ deleted: true });
  } catch (error) {
    console.error(`[API CALL] ${new Date().toISOString()} relays DELETE error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
