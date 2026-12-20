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
  validateUuid,
  validateImageUpdate,
  type ImageInputFields,
} from "@/lib/validation";
import {
  getGoldenImage,
  updateGoldenImage,
  softDeleteGoldenImage,
  countPoolsUsingImage,
} from "@/lib/providers/hyperv/goldenImages";

// ============================================================================
// VDI golden-image management (Layer 1) — single image read / update / delete.
//
//   GET    /api/golden-images/:id  -> fetch one image
//   PUT    /api/golden-images/:id  -> update metadata (name/description/flags)
//   DELETE /api/golden-images/:id  -> soft-delete (blocked while pools pin it)
// ============================================================================

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace } = getDbParams(session);

  try {
    const { id } = await params;
    if (!validateUuid(id).valid) {
      return NextResponse.json({ error: "Invalid image ID" }, { status: 400 });
    }
    const image = await getGoldenImage({ dbIdentifier, workspace }, id);
    if (!image) {
      return NextResponse.json({ error: "Image not found" }, { status: 404 });
    }
    return NextResponse.json(image);
  } catch (error) {
    console.error(`[API CALL] GET /api/golden-images/[id] error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  // Mutating a golden affects what the agent clones — admin only.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ctx = { dbIdentifier, workspace };

  try {
    const { id } = await params;
    if (!validateUuid(id).valid) {
      return NextResponse.json({ error: "Invalid image ID" }, { status: 400 });
    }

    let body: ImageInputFields;
    try {
      body = (await req.json()) as ImageInputFields;
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const valid = validateImageUpdate(body);
    if (!valid.valid) {
      return NextResponse.json({ error: valid.error }, { status: 400 });
    }

    const updated = await updateGoldenImage(ctx, id, {
      name: sanitizeInput(String(body.name)),
      description: typeof body.description === "string" ? sanitizeInput(body.description) : "",
      fslogixBaked: body.fslogixBaked === true,
      agentBaked: body.agentBaked === true,
    });
    if (!updated) {
      return NextResponse.json({ error: "Image not found" }, { status: 404 });
    }

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "vdi_golden_image_updated",
      "vdi_golden_image",
      id,
      { name: updated.name }
    );

    return NextResponse.json(updated);
  } catch (error) {
    console.error(`[API CALL] PUT /api/golden-images/[id] error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  // Mutating a golden affects what the agent clones — admin only.
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  if (!userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const ctx = { dbIdentifier, workspace };

  try {
    const { id } = await params;
    if (!validateUuid(id).valid) {
      return NextResponse.json({ error: "Invalid image ID" }, { status: 400 });
    }

    // Don't yank an image a pool is pinned to — its desktops clone from this
    // parent disk. The admin must delete/repoint those pools first.
    const inUse = await countPoolsUsingImage(ctx, id);
    if (inUse > 0) {
      return NextResponse.json({ error: "Image is in use by one or more pools" }, { status: 409 });
    }

    const deleted = await softDeleteGoldenImage(ctx, id);
    if (!deleted) {
      return NextResponse.json({ error: "Image not found" }, { status: 404 });
    }

    await logActivity(
      dbIdentifier,
      workspace,
      userid,
      "vdi_golden_image_deleted",
      "vdi_golden_image",
      id,
      null
    );

    return NextResponse.json({ deleted: true });
  } catch (error) {
    console.error(`[API CALL] DELETE /api/golden-images/[id] error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
