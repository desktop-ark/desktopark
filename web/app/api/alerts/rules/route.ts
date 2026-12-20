import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  sanitizeInput,
  validateTextField,
  requireWorkspace,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { query, queryOne, execute } from "@/lib/db";
import { ALERT_LIMITS } from "@/lib/alert-limits";
import { logApiResponse } from "@/lib/safe-data";

const VALID_SEVERITIES = ["critical", "warning", "info"];
const VALID_STATUSES = [
  "running", "stopped", "provisioning", "error",
  "unknown", "starting", "stopping", "terminated",
];

/**
 * Seed default alert rules if workspace has none.
 */
async function seedDefaultRules(
  dbIdentifier: string,
  workspace: string,
  createdBy: string
): Promise<void> {
  const defaults = [
    {
      name: "Critical — Error or Terminated",
      trigger_statuses: ["error", "terminated"],
      severity: "critical",
    },
    {
      name: "Warning — Stopped or Unknown",
      trigger_statuses: ["stopped", "unknown"],
      severity: "warning",
    },
    {
      name: "Info — Recovered to Running",
      trigger_statuses: ["running"],
      severity: "info",
    },
  ];

  for (const rule of defaults) {
    await execute(
      `INSERT INTO alert_rules (workspace, name, enabled, trigger_statuses, severity, created_by)
       VALUES ($1, $2, true, $3::jsonb, $4, $5)`,
      [
        workspace,
        rule.name,
        JSON.stringify(rule.trigger_statuses),
        rule.severity,
        createdBy,
      ],
      dbIdentifier
    );
  }

  console.log(`[API CALL] Seeded ${defaults.length} default alert rules for workspace=${workspace}`);
}

/**
 * GET /api/alerts/rules — list rules (lazy-seeds defaults if 0 exist)
 */
export async function GET(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);

  try {
    // Check if rules exist
    const countRow = await queryOne<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM alert_rules WHERE workspace = $1 AND deleted_at IS NULL`,
      [workspace],
      dbIdentifier
    );

    if (parseInt(countRow?.count ?? "0", 10) === 0 && userid) {
      await seedDefaultRules(dbIdentifier, workspace, userid);
    }

    const rows = await query<Record<string, unknown>>(
      `SELECT * FROM alert_rules WHERE workspace = $1 AND deleted_at IS NULL ORDER BY created_at ASC LIMIT $2`,
      [workspace, ALERT_LIMITS.MAX_ALERT_RULES_PER_WORKSPACE],
      dbIdentifier
    );

    logApiResponse("GET /api/alerts/rules", rows);
    return NextResponse.json(rows);
  } catch (error) {
    console.error(`[API CALL] Error fetching alert rules: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/alerts/rules — create a new alert rule
 */
export async function POST(req: Request) {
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

  const { dbIdentifier, workspace, userid } = getDbParams(session);

  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();

    // Validate name
    if (!body.name) {
      return NextResponse.json({ error: "Rule name is required" }, { status: 400 });
    }
    const nameCheck = validateTextField(
      sanitizeInput(body.name),
      "Rule name",
      ALERT_LIMITS.MAX_RULE_NAME_LENGTH
    );
    if (!nameCheck.valid) {
      return NextResponse.json({ error: nameCheck.error }, { status: 400 });
    }

    // Validate severity
    if (!body.severity || !VALID_SEVERITIES.includes(body.severity)) {
      return NextResponse.json({ error: "Invalid severity" }, { status: 400 });
    }

    // Validate trigger_statuses
    if (!Array.isArray(body.trigger_statuses) || body.trigger_statuses.length === 0) {
      return NextResponse.json(
        { error: "At least one trigger status is required" },
        { status: 400 }
      );
    }
    if (body.trigger_statuses.length > ALERT_LIMITS.MAX_TRIGGER_STATUSES) {
      return NextResponse.json(
        { error: `Maximum ${ALERT_LIMITS.MAX_TRIGGER_STATUSES} trigger statuses allowed` },
        { status: 400 }
      );
    }
    for (const s of body.trigger_statuses) {
      if (!VALID_STATUSES.includes(s)) {
        return NextResponse.json({ error: `Invalid status: ${s}` }, { status: 400 });
      }
    }

    // Validate desktop_filter (optional)
    const desktopFilter: string[] = Array.isArray(body.desktop_filter)
      ? body.desktop_filter
      : [];
    if (desktopFilter.length > ALERT_LIMITS.MAX_DESKTOP_FILTER_SIZE) {
      return NextResponse.json(
        { error: `Maximum ${ALERT_LIMITS.MAX_DESKTOP_FILTER_SIZE} desktops in filter` },
        { status: 400 }
      );
    }

    // Validate cooldown_minutes (optional)
    const cooldown = body.cooldown_minutes != null
      ? parseInt(body.cooldown_minutes, 10)
      : null;
    if (cooldown !== null && (isNaN(cooldown) || cooldown < 0 || cooldown > 1440)) {
      return NextResponse.json(
        { error: "Cooldown must be between 0 and 1440 minutes" },
        { status: 400 }
      );
    }

    // Check rule count limit
    const countRow = await queryOne<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM alert_rules WHERE workspace = $1 AND deleted_at IS NULL`,
      [workspace],
      dbIdentifier
    );
    if (parseInt(countRow?.count ?? "0", 10) >= ALERT_LIMITS.MAX_ALERT_RULES_PER_WORKSPACE) {
      return NextResponse.json(
        { error: `Maximum ${ALERT_LIMITS.MAX_ALERT_RULES_PER_WORKSPACE} rules per workspace` },
        { status: 400 }
      );
    }

    const enabled = body.enabled !== false;

    const row = await queryOne<Record<string, unknown>>(
      `INSERT INTO alert_rules (workspace, name, enabled, trigger_statuses, desktop_filter, severity, cooldown_minutes, created_by)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)
       RETURNING *`,
      [
        workspace,
        sanitizeInput(body.name),
        enabled,
        JSON.stringify(body.trigger_statuses),
        JSON.stringify(desktopFilter),
        body.severity,
        cooldown,
        userid,
      ],
      dbIdentifier
    );

    console.log(`[API CALL] POST /api/alerts/rules created rule for workspace=${workspace}`);

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "alert_rule_created",
      "alert_rule",
      (row as any)?.id ?? null,
      { name: body.name, severity: body.severity }
    );

    return NextResponse.json(row, { status: 201 });
  } catch (error) {
    console.error(`[API CALL] Error creating alert rule: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
