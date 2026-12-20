import { NextResponse } from "next/server";
import { authenticateInternal, resolveAgentTenant } from "@/lib/internal-auth";
import { claimNextJob } from "@/lib/providers/hyperv/jobs";

// ============================================================================
// INTERNAL — POST /api/internal/vdi/claim-job
//
// The on-prem agent polls this to claim the next queued provisioning job for a
// tenant (atomic SKIP-LOCKED). Returns { job } (null when the queue is empty).
// Guarded by x-internal-secret, NOT a user session.
//
// Body: { dbIdentifier, workspace }
// Header: x-internal-secret: <VDI_INTERNAL_SECRET>
// ============================================================================

export async function POST(req: Request) {
  const ts = new Date().toISOString();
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
  const resolved = resolveAgentTenant(authn.caller, body, "claim-job");
  if (!resolved.ok) return resolved.response;
  const { dbIdentifier, workspace } = resolved.tenant;

  try {
    // A key-authenticated agent claims only its OWN cluster's jobs; the legacy
    // global caller keeps the old workspace-wide claim.
    const job = await claimNextJob(
      { dbIdentifier, workspace },
      authn.caller.kind === "machine" ? resolved.tenant.clusterId : undefined
    );
    return NextResponse.json({ job });
  } catch (error) {
    console.error(`[API CALL] ${ts} claim-job error: ${String(error)}`);
    return NextResponse.json({ error: "Claim failed" }, { status: 500 });
  }
}
