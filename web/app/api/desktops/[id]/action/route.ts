import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  validateDesktopId,
  requireWorkspace,
  requireAdminFromDb,
} from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";
import { enqueueJob } from "@/lib/providers/hyperv/jobs";
import { VDI_JOB_PRIORITY_ADMIN } from "@/lib/vdi-broker-limits";

// ============================================================================
// ADMIN — POST /api/desktops/:id/action   (Model A)
//
// Power/reboot/delete commands DO NOT hit the in-DMZ agent directly. They are
// written to the job queue here (the DB is the single source of truth + audit),
// and the agent pulls them on its OUTBOUND check-in. Enqueued at ADMIN priority
// so a quick reboot jumps ahead of slow clones; max_attempts=1 so a failed
// command isn't silently retried.
//
// Body: { action: "start" | "stop" | "force-stop" | "restart" | "delete" }
// Auth: NextAuth session + workspace + admin role (NOT the agent secret).
// ============================================================================

const VM_GUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const ACTION_TO_JOB: Record<string, string> = {
  start: "start_vm",
  stop: "stop_vm",
  "force-stop": "force_stop_vm",
  restart: "restart_vm",
  delete: "delete_desktop",
};

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ts = new Date().toISOString();

  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  // Powering/deleting an infra desktop is an admin operation.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { id } = await params;
    if (!validateDesktopId(id).valid) {
      return NextResponse.json({ error: "Invalid desktop ID" }, { status: 400 });
    }

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const action = typeof body.action === "string" ? body.action : "";
    const jobType = ACTION_TO_JOB[action];
    if (!jobType) {
      return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }

    // Resolve the desktop's STABLE VM GUID (workspace-scoped, DB-only for Hyper-V).
    // The provider read here is what enforces row-level isolation — the admin can
    // only act on desktops in their own workspace.
    const provider = await getProvider(dbIdentifier, workspace);
    if (provider.providerType !== "hyperv") {
      return NextResponse.json({ error: "Action not supported for this desktop" }, { status: 400 });
    }
    const desktop = await provider.getDesktop(id);
    const vmId =
      typeof desktop.providerData?.vmId === "string" ? desktop.providerData.vmId.trim() : "";
    if (!VM_GUID_RE.test(vmId)) {
      return NextResponse.json({ error: "Desktop is not ready for this action" }, { status: 409 });
    }

    // Idempotency: a ~10s bucket collapses an accidental double-click into one
    // job, while a deliberate repeat later still goes through.
    const bucket = Math.floor(Date.now() / 10000);
    const clusterId =
      typeof desktop.providerData?.clusterId === "string"
        ? desktop.providerData.clusterId
        : null;
    await enqueueJob(
      { dbIdentifier, workspace },
      {
        jobType,
        desktopId: id,
        clusterId, // route to the cluster this desktop lives on
        // vmName lets the agent confirm the id still resolves to THIS desktop before it
        // acts — a VMID can be recycled onto an unrelated guest.
        payload: { vmId, vmName: desktop.name },
        priority: VDI_JOB_PRIORITY_ADMIN,
        maxAttempts: 1,
        idempotencyKey: `${jobType}:${id}:${bucket}`,
      }
    );

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      `vdi_desktop_${action.replace("-", "_")}`,
      "vdi_desktop",
      id,
      { vmId, jobType }
    );

    console.log(
      `[API CALL] ${ts} desktop action workspace=${workspace} desktop=${id} action=${action} -> queued`
    );
    // Async by design — the agent runs it on its next check-in. The UI should
    // reflect "pending" and confirm via the desktop's next state report.
    return NextResponse.json({ queued: true });
  } catch (error) {
    console.error(`[API CALL] ${ts} desktop action error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
