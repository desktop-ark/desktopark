import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, sanitizeInput, validateTextField, requireWorkspace } from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";
import { logApiResponse } from "@/lib/safe-data";

/**
 * GET /api/provider/aws/images — list custom WorkSpace images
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
    const ext = provider.getAwsExtensions?.();
    if (!ext) {
      return NextResponse.json({ error: "Images not available for this provider" }, { status: 400 });
    }
    const images = await ext.listImages();
    logApiResponse("GET AWS images", images);
    return NextResponse.json(images);
  } catch (error) {
    console.error(`[API CALL] Error fetching AWS images: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/provider/aws/images — create custom image from an existing workspace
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
    const { workspaceId, name, description } = body as {
      workspaceId?: string;
      name?: string;
      description?: string;
    };

    if (!workspaceId || !name) {
      return NextResponse.json({ error: "Workspace ID and name are required" }, { status: 400 });
    }

    const nameCheck = validateTextField(sanitizeInput(name), "name", 255);
    if (!nameCheck.valid) {
      return NextResponse.json({ error: nameCheck.error }, { status: 400 });
    }

    const sanitizedDesc = description ? sanitizeInput(description) : "";
    if (sanitizedDesc.length > 2000) {
      return NextResponse.json({ error: "Description must be 2000 characters or fewer" }, { status: 400 });
    }

    const wsIdCheck = validateTextField(sanitizeInput(workspaceId), "workspaceId", 255);
    if (!wsIdCheck.valid) {
      return NextResponse.json({ error: wsIdCheck.error }, { status: 400 });
    }

    const { dbIdentifier, workspace, userid } = getDbParams(session);
    const provider = await getProvider(dbIdentifier, workspace);
    const ext = provider.getAwsExtensions?.();
    if (!ext) {
      return NextResponse.json({ error: "Images not available for this provider" }, { status: 400 });
    }

    const image = await ext.createImage(workspaceId, sanitizeInput(name), sanitizedDesc);

    await logActivity(dbIdentifier, workspace, userid ?? "unknown", "image_created", "image", image.id, { workspaceId, name });

    return NextResponse.json(image, { status: 201 });
  } catch (error) {
    console.error(`[API CALL] Error creating AWS image: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
