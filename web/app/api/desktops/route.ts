import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, sanitizeInput, validateTextField, requireWorkspace } from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";
import { logApiResponse } from "@/lib/safe-data";
import { getSessionHoldersByDesktop } from "@/lib/sessions/session-store";
import { isVdiMaintenance } from "@/lib/vdi-maintenance";

/**
 * GET /api/desktops — list desktops (provider-agnostic)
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
    const desktops = await provider.listDesktops();

    // Overlay LIVE session occupancy: the direct-connect path records who's on a box
    // in desktop_sessions (keyed by desktop_id), not the broker's assigned_user_email,
    // so the list would otherwise show a connected desktop as "Available". One
    // set-based query, best-effort — never fail the list on the overlay.
    try {
      const holders = await getSessionHoldersByDesktop(workspace);
      if (holders.size > 0) {
        for (const d of desktops) {
          const h = holders.get(d.id);
          if (h) {
            d.providerData = {
              ...(d.providerData ?? {}),
              sessionUser: h.userEmail,
              sessionOsUser: h.osUsername,
            };
          }
        }
      }
    } catch (err) {
      console.error(`[API CALL] GET desktops occupancy overlay error (non-fatal): ${String(err)}`);
    }

    // Overlay workspace-wide MAINTENANCE MODE onto the rows it actually affects: pool
    // desktops sitting 'available'. Those are the boxes the broker is refusing to hand
    // out, so labelling them "Available" while the switch is on states a falsehood.
    // Leased / in-use rows are left exactly as they are — maintenance doesn't touch
    // them, and their holders can still reconnect. One live flag read, applied in-memory;
    // same fail-open behavior as the broker gate (isVdiMaintenance logs and returns
    // false on a read error).
    if (await isVdiMaintenance((session as any)?.workspaceId)) {
      for (const d of desktops) {
        const pd = d.providerData as
          | { poolId?: unknown; lifecycleState?: unknown }
          | undefined;
        if (pd?.poolId && pd?.lifecycleState === "available") {
          d.providerData = { ...(d.providerData ?? {}), maintenance: true };
        }
      }
    }

    logApiResponse("GET desktops", desktops);
    return NextResponse.json(desktops);
  } catch (error) {
    console.error(`[API CALL] Error fetching desktops: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/desktops — create a desktop (provider-agnostic)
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

    // Validate common fields
    if (!body.name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }
    const nameCheck = validateTextField(sanitizeInput(body.name), "name", 255);
    if (!nameCheck.valid) {
      return NextResponse.json({ error: nameCheck.error }, { status: 400 });
    }

    const { dbIdentifier, workspace, userid } = getDbParams(session);
    const provider = await getProvider(dbIdentifier, workspace);
    const desktop = await provider.createDesktop(body);

    await logActivity(dbIdentifier, workspace, userid ?? "unknown", "desktop_created", "desktop", desktop.id, { name: body.name, providerType: provider.providerType });

    return NextResponse.json(desktop, { status: 201 });
  } catch (error) {
    console.error(`[API CALL] Error creating desktop: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
