import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, sanitizeInput, validateTextField, requireWorkspace } from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";
import { logApiResponse } from "@/lib/safe-data";

/**
 * GET /api/desktops/apps — list published apps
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

    if (!provider.getCapabilities().canPublishApps) {
      return NextResponse.json([]); // Provider doesn't support apps
    }

    const apps = await provider.listApps();
    logApiResponse("GET apps", apps);
    return NextResponse.json(apps);
  } catch (error) {
    console.error(`[API CALL] Error fetching apps: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/desktops/apps — publish an app (not implemented for any provider yet)
 */
export async function POST(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  try {
    const body = await req.json();
    const { name, target } = body as { name?: string; target?: string };

    if (!name || !target) {
      return NextResponse.json({ error: "Name and target are required" }, { status: 400 });
    }

    const nameCheck = validateTextField(sanitizeInput(name), "name", 255);
    if (!nameCheck.valid) {
      return NextResponse.json({ error: nameCheck.error }, { status: 400 });
    }
    if (target.length > 1024) {
      return NextResponse.json({ error: "Target path too long" }, { status: 400 });
    }

    const { dbIdentifier, workspace, userid } = getDbParams(session);
    const provider = await getProvider(dbIdentifier, workspace);

    if (!provider.getCapabilities().canPublishApps) {
      return NextResponse.json({ error: "App publishing not supported by this provider" }, { status: 400 });
    }

    // The unified apps API is a pass-through for now; publishing lives in each
    // provider's own API.
    return NextResponse.json({ error: "App publishing not implemented for this provider" }, { status: 501 });
  } catch (error) {
    console.error(`[API CALL] Error publishing app: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
