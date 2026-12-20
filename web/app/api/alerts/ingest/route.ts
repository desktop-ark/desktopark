import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, sanitizeInput, validateTextField, requireWorkspace } from "@/app/api/auth/dostuff";
import { execute } from "@/lib/db";
import { ALERT_LIMITS } from "@/lib/alert-limits";

const VALID_SEVERITIES = ["critical", "warning", "info"];

interface IngestAlert {
  alert_type: string;
  severity: string;
  desktop_id: string;
  desktop_name: string;
  title: string;
  message: string;
  previous_status?: string;
  current_status?: string;
  dedup_key: string;
  metadata?: Record<string, unknown>;
}

/**
 * POST /api/alerts/ingest — internal endpoint for future background worker
 * Accepts a batch of alert objects.
 */
export async function POST(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace } = getDbParams(session);

  try {
    const body = await req.json();

    if (!Array.isArray(body.alerts)) {
      return NextResponse.json({ error: "alerts array is required" }, { status: 400 });
    }

    const alerts: IngestAlert[] = body.alerts;

    // Cap batch size
    const maxBatch = ALERT_LIMITS.MAX_ALERTS_PER_PAGE; // re-use as batch limit
    if (alerts.length > maxBatch) {
      return NextResponse.json(
        { error: `Maximum ${maxBatch} alerts per batch` },
        { status: 400 }
      );
    }

    let inserted = 0;

    for (const alert of alerts) {
      // Validate each alert
      if (!alert.alert_type || !alert.severity || !alert.desktop_id || !alert.title || !alert.dedup_key) {
        console.error(`[API CALL] Ingest: skipping invalid alert — missing required fields`);
        continue;
      }

      if (!VALID_SEVERITIES.includes(alert.severity)) {
        console.error(`[API CALL] Ingest: skipping alert with invalid severity: ${alert.severity}`);
        continue;
      }

      const titleCheck = validateTextField(
        sanitizeInput(alert.title),
        "title",
        ALERT_LIMITS.MAX_ALERT_TITLE_LENGTH
      );
      if (!titleCheck.valid) {
        console.error(`[API CALL] Ingest: skipping alert — ${titleCheck.error}`);
        continue;
      }

      const messageCheck = validateTextField(
        sanitizeInput(alert.message || ""),
        "message",
        ALERT_LIMITS.MAX_ALERT_MESSAGE_LENGTH
      );
      if (!messageCheck.valid) {
        console.error(`[API CALL] Ingest: skipping alert — ${messageCheck.error}`);
        continue;
      }

      await execute(
        `INSERT INTO alerts (workspace, alert_type, severity, desktop_id, desktop_name, title, message, previous_status, current_status, dedup_key, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
        [
          workspace,
          sanitizeInput(alert.alert_type),
          alert.severity,
          sanitizeInput(alert.desktop_id),
          sanitizeInput(alert.desktop_name || ""),
          sanitizeInput(alert.title),
          sanitizeInput(alert.message || ""),
          alert.previous_status || null,
          alert.current_status || null,
          sanitizeInput(alert.dedup_key),
          JSON.stringify(alert.metadata ?? {}),
        ],
        dbIdentifier
      );
      inserted++;
    }

    console.log(`[API CALL] POST /api/alerts/ingest inserted ${inserted}/${alerts.length} alert(s) for workspace=${workspace}`);

    return NextResponse.json({ success: true, inserted });
  } catch (error) {
    console.error(`[API CALL] Error ingesting alerts: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
