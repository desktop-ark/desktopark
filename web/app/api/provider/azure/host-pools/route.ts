import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, sanitizeInput, validateTextField, requireWorkspace, requireAdminFromDb } from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";
import { logApiResponse } from "@/lib/safe-data";
import { ALLOWED_HOST_POOL_TYPES } from "@/lib/azure-limits";

/**
 * GET /api/provider/azure/host-pools — list host pools
 */
export async function GET(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace } = getDbParams(session);
  try {
    const provider = await getProvider(dbIdentifier, workspace);
    const ext = provider.getAzureExtensions?.();
    if (!ext) {
      return NextResponse.json({ error: "Host pools not available for this provider" }, { status: 400 });
    }
    const pools = await ext.listHostPools();
    logApiResponse("GET host pools", pools);
    return NextResponse.json(pools);
  } catch (error) {
    console.error(`[API CALL] Error fetching host pools: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/provider/azure/host-pools — create a host pool
 */
export async function POST(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  // Admin-only write: creates real Azure resources. Re-checked against the DB
  // here, never trusted from the client UI.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  try {
    const body = await req.json();
    // SECURITY: resourceGroup is deliberately NOT read from the request body.
    // It comes from the workspace's own provider connection — otherwise a caller
    // could aim writes at any resource group the service principal can reach,
    // escaping workspace isolation.
    const { name, hostPoolType } = body as {
      name?: string;
      hostPoolType?: string;
    };

    if (!name || !hostPoolType) {
      return NextResponse.json({ error: "Name and host pool type are required" }, { status: 400 });
    }

    const nameCheck = validateTextField(sanitizeInput(name), "name", 255);
    if (!nameCheck.valid) {
      return NextResponse.json({ error: nameCheck.error }, { status: 400 });
    }

    // Re-check the client's choice server-side against the allowlist.
    if (!(ALLOWED_HOST_POOL_TYPES as readonly string[]).includes(hostPoolType)) {
      return NextResponse.json({ error: "Invalid host pool type" }, { status: 400 });
    }

    const { dbIdentifier, workspace, userid } = getDbParams(session);
    const provider = await getProvider(dbIdentifier, workspace);
    const ext = provider.getAzureExtensions?.();
    if (!ext) {
      return NextResponse.json({ error: "Host pools not available for this provider" }, { status: 400 });
    }

    const pool = await ext.createHostPool({ name, hostPoolType });

    await logActivity(dbIdentifier, workspace, userid ?? "unknown", "host_pool_created", "host_pool", pool.id, { name });

    return NextResponse.json(pool, { status: 201 });
  } catch (error) {
    console.error(`[API CALL] Error creating host pool: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
