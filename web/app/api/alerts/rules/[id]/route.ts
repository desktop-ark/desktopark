import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  sanitizeInput,
  validateTextField,
  validateUuid,
  requireWorkspace,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { queryOne, executeCounted } from "@/lib/db";
import { ALERT_LIMITS } from "@/lib/alert-limits";

const VALID_SEVERITIES = ["critical", "warning", "info"];
const VALID_STATUSES = [
  "running", "stopped", "provisioning", "error",
  "unknown", "starting", "stopping", "terminated",
];

/**
 * PUT /api/alerts/rules/[id] — update an alert rule
 */
export async function PUT(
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
  // Admin-only write: re-checked here, never trusted from the client UI.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { id } = await params;
  const idCheck = validateUuid(id);
  if (!idCheck.valid) {
    return NextResponse.json({ error: "Invalid rule ID" }, { status: 400 });
  }

  const { dbIdentifier, workspace, userid } = getDbParams(session);

  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();

    // Build SET clauses dynamically
    const setClauses: string[] = ["updated_at = now()"];
    const values: unknown[] = [];
    let paramIdx = 1;

    if (body.name !== undefined) {
      const nameCheck = validateTextField(
        sanitizeInput(body.name),
        "Rule name",
        ALERT_LIMITS.MAX_RULE_NAME_LENGTH
      );
      if (!nameCheck.valid) {
        return NextResponse.json({ error: nameCheck.error }, { status: 400 });
      }
      setClauses.push(`name = $${paramIdx}`);
      values.push(sanitizeInput(body.name));
      paramIdx++;
    }

    if (body.severity !== undefined) {
      if (!VALID_SEVERITIES.includes(body.severity)) {
        return NextResponse.json({ error: "Invalid severity" }, { status: 400 });
      }
      setClauses.push(`severity = $${paramIdx}`);
      values.push(body.severity);
      paramIdx++;
    }

    if (body.trigger_statuses !== undefined) {
      if (!Array.isArray(body.trigger_statuses) || body.trigger_statuses.length === 0) {
        return NextResponse.json(
          { error: "At least one trigger status is required" },
          { status: 400 }
        );
      }
      if (body.trigger_statuses.length > ALERT_LIMITS.MAX_TRIGGER_STATUSES) {
        return NextResponse.json(
          { error: `Maximum ${ALERT_LIMITS.MAX_TRIGGER_STATUSES} trigger statuses` },
          { status: 400 }
        );
      }
      for (const s of body.trigger_statuses) {
        if (!VALID_STATUSES.includes(s)) {
          return NextResponse.json({ error: `Invalid status: ${s}` }, { status: 400 });
        }
      }
      setClauses.push(`trigger_statuses = $${paramIdx}::jsonb`);
      values.push(JSON.stringify(body.trigger_statuses));
      paramIdx++;
    }

    if (body.desktop_filter !== undefined) {
      const filter = Array.isArray(body.desktop_filter) ? body.desktop_filter : [];
      if (filter.length > ALERT_LIMITS.MAX_DESKTOP_FILTER_SIZE) {
        return NextResponse.json(
          { error: `Maximum ${ALERT_LIMITS.MAX_DESKTOP_FILTER_SIZE} desktops in filter` },
          { status: 400 }
        );
      }
      setClauses.push(`desktop_filter = $${paramIdx}::jsonb`);
      values.push(JSON.stringify(filter));
      paramIdx++;
    }

    if (body.cooldown_minutes !== undefined) {
      const cooldown = body.cooldown_minutes != null
        ? parseInt(body.cooldown_minutes, 10)
        : null;
      if (cooldown !== null && (isNaN(cooldown) || cooldown < 0 || cooldown > 1440)) {
        return NextResponse.json(
          { error: "Cooldown must be between 0 and 1440 minutes" },
          { status: 400 }
        );
      }
      setClauses.push(`cooldown_minutes = $${paramIdx}`);
      values.push(cooldown);
      paramIdx++;
    }

    if (body.enabled !== undefined) {
      setClauses.push(`enabled = $${paramIdx}`);
      values.push(!!body.enabled);
      paramIdx++;
    }

    // WHERE clause params
    const idParam = paramIdx;
    values.push(id);
    paramIdx++;
    const wsParam = paramIdx;
    values.push(workspace);

    const row = await queryOne<Record<string, unknown>>(
      `UPDATE alert_rules SET ${setClauses.join(", ")} WHERE id = $${idParam} AND workspace = $${wsParam} AND deleted_at IS NULL RETURNING *`,
      values,
      dbIdentifier
    );

    if (!row) {
      return NextResponse.json({ error: "Rule not found" }, { status: 404 });
    }

    console.log(`[API CALL] PUT /api/alerts/rules/${id} updated`);

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "alert_rule_updated",
      "alert_rule",
      id
    );

    return NextResponse.json(row);
  } catch (error) {
    console.error(`[API CALL] Error updating alert rule: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * DELETE /api/alerts/rules/[id] — delete an alert rule
 */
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
  // Admin-only write: re-checked here, never trusted from the client UI.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { id } = await params;
  const idCheck = validateUuid(id);
  if (!idCheck.valid) {
    return NextResponse.json({ error: "Invalid rule ID" }, { status: 400 });
  }

  const { dbIdentifier, workspace, userid } = getDbParams(session);

  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // RETURNING is required for a real count — a bare UPDATE reports 0 through
    // the gateway even on success, which 404s a delete that actually landed.
    const affected = await executeCounted(
      `UPDATE alert_rules SET deleted_at = now(), updated_at = now()
        WHERE id = $1 AND workspace = $2 AND deleted_at IS NULL
        RETURNING id`,
      [id, workspace],
      dbIdentifier
    );

    if (affected === 0) {
      return NextResponse.json({ error: "Rule not found" }, { status: 404 });
    }

    console.log(`[API CALL] DELETE /api/alerts/rules/${id} soft-deleted`);

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "alert_rule_deleted",
      "alert_rule",
      id
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] Error deleting alert rule: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
