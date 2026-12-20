import { NextResponse } from "next/server";
import { authenticateInternal } from "@/lib/internal-auth";
import { validateUuid } from "@/lib/validation";
import { reconcilePool } from "@/lib/providers/hyperv/reconciler";
import { clusterCapacityByCluster } from "@/lib/providers/hyperv/pools";

// ============================================================================
// INTERNAL — POST /api/internal/vdi/reconcile
//
// Machine-to-machine trigger for the reconcile DECISION pass. Called by the
// Azure Service Bus scheduler (one message per pool), NOT by a user — so it is
// guarded by a shared secret header, not the NextAuth session.
//
// Body: { dbIdentifier, workspace, poolId }
// Header: x-internal-secret: <VDI_INTERNAL_SECRET>
//
// Fail-closed: if VDI_INTERNAL_SECRET is unset the endpoint refuses outright
// (no silent fallback). Client-facing errors stay generic.
// ============================================================================

export async function POST(req: Request) {
  const ts = new Date().toISOString();

  // Shared guard: fail-closed missing-secret check, then a timing-safe compare.
  // This route used to carry its own copy of that logic; one implementation means
  // a fix to the gate can never miss a route.
  // Global secret ONLY — this is our Service Bus scheduler, never a customer
  // machine, so no machine-key kind is accepted here.
  const authn = await authenticateInternal(req, []);
  if (!authn.ok) return authn.response;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const dbIdentifier = typeof body.dbIdentifier === "string" ? body.dbIdentifier : "";
  const workspace = typeof body.workspace === "string" ? body.workspace : "";
  const poolId = typeof body.poolId === "string" ? body.poolId : "";

  if (!dbIdentifier || !workspace) {
    return NextResponse.json({ error: "Missing tenant context" }, { status: 400 });
  }
  if (!validateUuid(poolId).valid) {
    return NextResponse.json({ error: "Invalid pool ID" }, { status: 400 });
  }

  try {
    // Same per-cluster capacity map the reconcile pass loads — reconcilePool requires it and
    // resolves the pool's OWN cluster from it, so this path can neither run with the floors
    // absent nor gate the pool on a different cluster's free space.
    const ctx = { dbIdentifier, workspace };
    const result = await reconcilePool(ctx, poolId, await clusterCapacityByCluster(ctx));
    return NextResponse.json(result);
  } catch (error) {
    console.error(`[API CALL] ${ts} reconcile trigger error: ${String(error)}`);
    return NextResponse.json({ error: "Reconcile failed" }, { status: 500 });
  }
}
