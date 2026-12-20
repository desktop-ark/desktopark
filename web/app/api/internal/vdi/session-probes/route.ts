import { NextResponse } from "next/server";
import { authenticateInternal, resolveAgentTenant } from "@/lib/internal-auth";
import { pickStaleSessions } from "@/lib/providers/hyperv/sessions";
import { VDI_SESSION_PROBE_MAX } from "@/lib/vdi-broker-limits";
import { linkedContexts } from "@/lib/workspace-links";

// ============================================================================
// INTERNAL — POST /api/internal/vdi/session-probes
//
// Read-only session-presence feed (isolated from the job queue). The agent's session
// prober asks for the stalest desktops to `quser`; this returns their vmIds. It ONLY reads
// the desktop list to choose targets — it starts no work and changes no state. Guarded by
// x-internal-secret. Body: { dbIdentifier, workspace, clusterId?, max? }
// Returns { targets: [{ vmId, desktopId }] }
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
  const resolved = resolveAgentTenant(authn.caller, body, "session-probes");
  if (!resolved.ok) return resolved.response;
  const { dbIdentifier, workspace } = resolved.tenant;
  const { clusterId } = resolved.tenant;
  const reqMax = typeof body.max === "number" ? Math.floor(body.max) : VDI_SESSION_PROBE_MAX;
  const max = Math.max(1, Math.min(reqMax, VDI_SESSION_PROBE_MAX));

  try {
    // Host + linked guests share the cluster, so probe targets come from all of them
    // (still capped at `max` total). Results route back by globally-unique vmId.
    const ctxs = await linkedContexts({ dbIdentifier, workspace });
    const targets: Awaited<ReturnType<typeof pickStaleSessions>> = [];
    for (const ctx of ctxs) {
      if (targets.length >= max) break;
      targets.push(...(await pickStaleSessions(ctx, clusterId, max - targets.length)));
    }
    return NextResponse.json({ targets });
  } catch (error) {
    console.error(`[API CALL] session-probes error: ${String(error)}`);
    return NextResponse.json({ error: "Probe pick failed" }, { status: 500 });
  }
}
