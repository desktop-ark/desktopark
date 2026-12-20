import { NextResponse } from "next/server";
import { authenticateInternal, resolveAgentTenant } from "@/lib/internal-auth";
import { applySessionResults, type SessionResult } from "@/lib/providers/hyperv/sessions";
import { VDI_SESSION_PROBE_MAX } from "@/lib/vdi-broker-limits";
import { linkedContexts } from "@/lib/workspace-links";

// ============================================================================
// INTERNAL — POST /api/internal/vdi/session-results
//
// The agent's session prober reports who's actually logged into a batch of desktops. This
// stamps the presence columns (logged_on_user / session_state / session_idle_minutes /
// session_checked_at) in ONE set-based UPDATE and returns the count. It writes ONLY those
// columns and starts nothing itself — but they are LOAD-BEARING now (lease veto + recycle
// decisions read them; see lib/providers/hyperv/sessions.ts). Guarded by x-internal-secret.
// Body: { dbIdentifier, workspace, clusterId, results: [{ vmId, user, state, idleMinutes }] }
// ============================================================================

export async function POST(req: Request) {
  const authn = await authenticateInternal(req, ["agent"]);
  if (!authn.ok) return authn.response;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Tenant identity: an agent KEY dictates workspace + cluster (body must agree);
  // only the legacy global secret still takes them from the body.
  const resolved = resolveAgentTenant(authn.caller, body, "session-results");
  if (!resolved.ok) return resolved.response;
  const { dbIdentifier, workspace } = resolved.tenant;
  // Cluster scope: for Proxmox vm_id is a cluster-LOCAL VMID, so results must only stamp THIS
  // cluster's desktops (null = legacy/Hyper-V match by vm_id alone — globally-unique GUIDs).
  const { clusterId } = resolved.tenant;

  // Sanitize + bound the batch: keep only well-formed rows, cap at the probe max.
  const raw = Array.isArray(body.results) ? body.results : [];
  const results: SessionResult[] = raw
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
    .map((r) => ({
      vmId: typeof r.vmId === "string" ? r.vmId : "",
      user: typeof r.user === "string" && r.user ? r.user.slice(0, 320) : null,
      state: typeof r.state === "string" && r.state ? r.state.slice(0, 40) : "unknown",
      // Idle minutes drives a RECYCLE, so anything not a clean non-negative integer becomes
      // null ("unknown"), never a number. A garbled value coerced to 0 would read as "active
      // right now" and hold a box forever; coerced to something large it would delete a live
      // desktop. null is the only safe reading of a value we don't trust.
      idleMinutes:
        typeof r.idleMinutes === "number" && Number.isInteger(r.idleMinutes) && r.idleMinutes >= 0
          ? r.idleMinutes
          : null,
    }))
    .filter((r) => r.vmId)
    .slice(0, VDI_SESSION_PROBE_MAX);

  try {
    // Each workspace stamps only ITS OWN rows (matched by vmId within the workspace), so
    // applying the batch to host + linked guests routes every result to its owner.
    const ctxs = await linkedContexts({ dbIdentifier, workspace });
    let updated = 0;
    for (const ctx of ctxs) {
      updated += await applySessionResults(ctx, results, clusterId);
    }
    return NextResponse.json({ updated });
  } catch (error) {
    console.error(`[API CALL] session-results error: ${String(error)}`);
    return NextResponse.json({ error: "Result apply failed" }, { status: 500 });
  }
}
