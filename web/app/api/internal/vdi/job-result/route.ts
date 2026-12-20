import { NextResponse } from "next/server";
import { authenticateInternal, resolveAgentTenant } from "@/lib/internal-auth";
import { resolveJobOwner } from "@/lib/workspace-links";
import { completeJob } from "@/lib/providers/hyperv/jobs";
import type { PartialVm } from "@/lib/providers/hyperv/snapshot";
import { validateUuid } from "@/lib/validation";

// ============================================================================
// INTERNAL — POST /api/internal/vdi/job-result
//
// The agent reports a job's outcome here. On a successful create it hands back
// the provisioned VM's id + live IP, which the webapp stamps onto the desktop
// (lifecycle -> 'available'). On failure it's retried with backoff, then failed.
// Guarded by x-internal-secret.
//
// Body: { dbIdentifier, workspace, jobId, success, desktop?, error? }
//   desktop?: { vmId?, ipAddress?, hostId? }   (on a successful create)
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
  const resolved = resolveAgentTenant(authn.caller, body, "job-result");
  if (!resolved.ok) return resolved.response;
  const { dbIdentifier, workspace } = resolved.tenant;
  const jobId = typeof body.jobId === "string" ? body.jobId : "";
  if (!validateUuid(jobId).valid) {
    return NextResponse.json({ error: "Invalid job ID" }, { status: 400 });
  }

  const success = body.success === true;
  const desktop =
    body.desktop && typeof body.desktop === "object"
      ? (body.desktop as { vmId?: string; ipAddress?: string; hostId?: string; powerState?: string })
      : undefined;
  const error = typeof body.error === "string" ? body.error : undefined;
  // A refresh_state job returns the current state of the VMs it was asked about.
  const vms = Array.isArray(body.vms) ? (body.vms as PartialVm[]) : undefined;
  // AD job results: create_ad_user → { sam, dn } (NO password); create_ad_group → { name, dn }.
  const adUser =
    body.adUser && typeof body.adUser === "object"
      ? (body.adUser as { sam?: string; dn?: string })
      : undefined;
  const adGroup =
    body.adGroup && typeof body.adGroup === "object"
      ? (body.adGroup as { name?: string; dn?: string })
      : undefined;

  try {
    // The agent always reports as its own (host) workspace; a job it claimed for a
    // linked GUEST workspace must complete there (lib/workspace-links.ts). No guests =
    // the host itself, unchanged.
    const owner = await resolveJobOwner({ dbIdentifier, workspace }, jobId);
    if (!owner) {
      // Same outcome as before linking existed (completeJob on an unknown id is a
      // no-op): ack it so the agent doesn't retry forever, but say so loudly.
      console.error(`[API CALL] ${ts} job-result: job ${jobId} not owned by ${workspace} or its guests — ignored`);
      return NextResponse.json({ ok: true });
    }
    await completeJob(owner, { jobId, success, desktop, error, vms, adUser, adGroup });
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error(`[API CALL] ${ts} job-result error: ${String(e)}`);
    return NextResponse.json({ error: "Update failed" }, { status: 500 });
  }
}
