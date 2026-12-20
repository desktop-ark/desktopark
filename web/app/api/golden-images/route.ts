import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  logActivity,
  requireWorkspace,
  requireAdminFromDb,
  sanitizeInput,
} from "@/app/api/auth/dostuff";
import {
  validateImageInput,
  VDI_IMAGE_LIMITS,
  type ImageInputFields,
} from "@/lib/validation";
import {
  listGoldenImages,
  registerGoldenImage,
  countActiveGoldenImages,
} from "@/lib/providers/hyperv/goldenImages";

// ============================================================================
// VDI golden-image management (Layer 1) — list + register. Registering points
// the control plane at an already-prepared VHDX (runs zero PowerShell here).
// Workspace-scoped, soft-delete only. Pools reference these rows by id+version.
//
//   GET  /api/golden-images  -> list images in the workspace
//   POST /api/golden-images  -> register an existing prepared golden VHDX
// ============================================================================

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
    const images = await listGoldenImages(
      { dbIdentifier, workspace },
      VDI_IMAGE_LIMITS.maxImagesPerWorkspace
    );
    console.log(`[API CALL] GET /api/golden-images returned ${images.length} image(s) for workspace=${workspace}`);
    return NextResponse.json(images);
  } catch (error) {
    console.error(`[API CALL] GET /api/golden-images error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  // Registering a golden writes a path the agent later clones from — admin only.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ctx = { dbIdentifier, workspace };

  try {
    let body: ImageInputFields;
    try {
      body = (await req.json()) as ImageInputFields;
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    // Centralized input validation — field errors are user-actionable.
    const valid = validateImageInput(body);
    if (!valid.valid) {
      return NextResponse.json({ error: valid.error }, { status: 400 });
    }

    // Per-workspace image cap.
    const existing = await countActiveGoldenImages(ctx);
    if (existing >= VDI_IMAGE_LIMITS.maxImagesPerWorkspace) {
      return NextResponse.json(
        { error: `Maximum ${VDI_IMAGE_LIMITS.maxImagesPerWorkspace} golden images per workspace` },
        { status: 400 }
      );
    }

    // base_vhdx_path is NOT run through sanitizeInput (it would mangle the
    // Windows path); validateVhdxPath already rejected metacharacters, and it
    // goes into a parameterized query. The agent re-validates before use.
    const image = await registerGoldenImage(
      ctx,
      {
        name: sanitizeInput(String(body.name)),
        description: typeof body.description === "string" ? sanitizeInput(body.description) : "",
        osType: sanitizeInput(String(body.osType)),
        hostId: body.hostId ? String(body.hostId) : null,
        baseVhdxPath: String(body.baseVhdxPath).trim(),
        sourceVmName:
          typeof body.sourceVmName === "string" && body.sourceVmName.trim()
            ? sanitizeInput(body.sourceVmName)
            : null,
        fslogixBaked: body.fslogixBaked === true,
        agentBaked: body.agentBaked === true,
        cpu: Number(body.cpu),
        memoryMb: Number(body.memoryMb),
        generation: Number(body.generation),
        vhdSizeGb:
          body.vhdSizeGb !== undefined && body.vhdSizeGb !== null && body.vhdSizeGb !== ""
            ? Number(body.vhdSizeGb)
            : undefined,
      },
      userid
    );

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "vdi_golden_image_registered",
      "vdi_golden_image",
      image.id,
      { name: image.name, osType: image.osType }
    );

    return NextResponse.json(image, { status: 201 });
  } catch (error) {
    console.error(`[API CALL] POST /api/golden-images error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
