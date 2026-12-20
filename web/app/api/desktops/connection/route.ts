import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import { validateApiKey, getDbParams, logActivity, requireWorkspace, requireAdminFromDb } from "@/app/api/auth/dostuff";
import { invalidateProvider } from "@/lib/providers/factory";
import { LIGHTHOUSE_MODE_ENABLED } from "@/lib/providers/azure/azure-auth";
import { getDbClient } from "@/lib/db";
import { logApiResponse } from "@/lib/safe-data";
import type { ProviderType } from "@/lib/providers/types";
import { PROVIDER_DISPLAY_NAMES } from "@/lib/providers/types";

// Providers a workspace may be bound to. Server-side re-check of the UI's list —
// and the more important gate of the two, because a workspace's provider is
// IMMUTABLE once set: accepting a benched provider here would permanently brick
// the workspace. "aws-workspaces" is excluded while it is benched in the provider
// factory; re-add it here only alongside its factory case.
// Keep in sync with the valid_provider_type CHECK on provider_connections (def.sql).
const VALID_PROVIDER_TYPES: ProviderType[] = ["azure-avd", "hyperv", "proxmox", "morpheus"];

/**
 * GET /api/desktops/connection — get current connection status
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
    const dbClient = getDbClient();
    console.log(`[API CALL] GET provider_connections for workspace: ${workspace}`);
    const result = await dbClient.query<{
      id: string;
      provider_type: ProviderType;
      verified: boolean;
      last_tested_at: string | null;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT id, provider_type, verified, last_tested_at, created_at, updated_at
       FROM provider_connections
       WHERE workspace = $1
       LIMIT 1`,
      [workspace],
      { database: dbIdentifier }
    );
    const rows = result.recordset ?? [];
    logApiResponse("GET provider_connections", rows);

    if (rows.length === 0) {
      return NextResponse.json({ status: "unconfigured" });
    }

    const row = rows[0];
    return NextResponse.json({
      ...row,
      providerDisplayName: PROVIDER_DISPLAY_NAMES[row.provider_type] ?? row.provider_type,
    });
  } catch (error) {
    console.error(`[API CALL] Error fetching provider connection: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/desktops/connection — test connection with provided credentials
 */
export async function POST(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  try {
    const body = await req.json();
    const { providerType, config } = body as {
      providerType?: ProviderType;
      config?: Record<string, unknown>;
    };

    if (!providerType || !VALID_PROVIDER_TYPES.includes(providerType)) {
      return NextResponse.json({ error: "Invalid provider type" }, { status: 400 });
    }

    if (!config || typeof config !== "object") {
      return NextResponse.json({ error: "Config is required" }, { status: 400 });
    }

    // Validate config fields per provider
    const configError = validateProviderConfig(providerType, config);
    if (configError) {
      return NextResponse.json({ error: configError }, { status: 400 });
    }

    // No valid provider has a config-level connection test: Hyper-V / Proxmox are
    // agent-backed (the agent's check-in IS the test), and Azure's lands with its
    // delegation flow.
    console.log(`[API CALL] ${new Date().toISOString()} Provider connection test not implemented for ${providerType}`);
    return NextResponse.json({ error: "Connection testing not yet implemented for this provider" }, { status: 501 });
  } catch (error) {
    console.error(`[API CALL] Error testing provider connection: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * PUT /api/desktops/connection — save/update provider connection config
 *
 * ADMIN ONLY: this binds the workspace's provider (immutable once chosen) and
 * writes the credentials every desktop operation runs under.
 */
export async function PUT(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;
  const adminCheck = await requireAdminFromDb(session);
  if (adminCheck) return adminCheck;

  try {
    const body = await req.json();
    const { providerType, config } = body as {
      providerType?: ProviderType;
      config?: Record<string, unknown>;
    };

    if (!providerType || !VALID_PROVIDER_TYPES.includes(providerType)) {
      return NextResponse.json({ error: "Invalid provider type" }, { status: 400 });
    }

    if (!config || typeof config !== "object") {
      return NextResponse.json({ error: "Config is required" }, { status: 400 });
    }

    // Validate config fields per provider
    const configError = validateProviderConfig(providerType, config);
    if (configError) {
      return NextResponse.json({ error: configError }, { status: 400 });
    }

    const { dbIdentifier, workspace, userid } = getDbParams(session);

    const dbClient = getDbClient();

    // A workspace's provider is CHOSEN ONCE and then immutable.
    //
    // Switching it is not an edit — it is a silent data orphaning. Pools,
    // desktops, sessions, leases and entitlements are all written in the shape
    // of the provider that created them (a Hyper-V desktop id is a GUID, an AVD
    // one is "<hostPool>/<sessionHost>"), and nothing reconciles rows belonging
    // to a provider the workspace no longer uses. Config CAN still be updated
    // in place — rotating a secret or fixing a resource group is expected.
    //
    // To move a workspace to another provider: create a new workspace.
    const existing = await dbClient.query<{ provider_type: ProviderType }>(
      `SELECT provider_type FROM provider_connections WHERE workspace = $1 LIMIT 1`,
      [workspace],
      { database: dbIdentifier }
    );
    const existingRows = existing.recordset ?? [];
    console.log(`[API CALL] provider_connections existing check returned ${existingRows.length} row(s)`);

    if (existingRows.length > 0 && existingRows[0].provider_type !== providerType) {
      console.error(
        `[API CALL] REJECTED provider change for workspace ${workspace}: ` +
          `${existingRows[0].provider_type} -> ${providerType}`
      );
      return NextResponse.json(
        { error: "This workspace's provider cannot be changed. Create a new workspace instead." },
        { status: 409 }
      );
    }

    // TODO: encrypt config before storing
    const configJson = JSON.stringify(config);

    console.log(`[API CALL] UPSERT provider_connections for workspace: ${workspace}`);
    await dbClient.query(
      `INSERT INTO provider_connections (workspace, provider_type, config_encrypted, verified, created_by)
       VALUES ($1, $2, $3::jsonb, true, $4)
       ON CONFLICT (workspace)
       -- provider_type deliberately NOT in the SET list: the provider is
       -- immutable once chosen (see the guard above). Only config is updatable,
       -- so even a future caller that skips the guard cannot switch providers.
       DO UPDATE SET config_encrypted = $3::jsonb, verified = true, updated_at = NOW()`,
      [workspace, providerType, configJson, userid ?? "unknown"],
      { database: dbIdentifier }
    );

    // Invalidate cached provider
    invalidateProvider(dbIdentifier, workspace);

    await logActivity(dbIdentifier, workspace, userid ?? "unknown", "provider_connection_saved", "provider_connection", null, { providerType });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`[API CALL] Error saving provider connection: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function validateProviderConfig(
  providerType: ProviderType,
  config: Record<string, unknown>
): string | null {
  switch (providerType) {
    case "hyperv":
    case "proxmox":
    case "morpheus": {
      // Agent-backed providers: routing lives in vdi_pools/vdi_desktops and the
      // agent authenticates itself, so there is no connection config to validate.
      // The row exists purely to record which provider this workspace chose.
      return null;
    }
    case "aws-workspaces": {
      const { region, accessKeyId, secretAccessKey } = config as Record<string, string>;
      if (!region || !accessKeyId || !secretAccessKey) return "Region, access key ID, and secret access key are required";
      if (region.length > 50) return "Region too long";
      if (accessKeyId.length > 128) return "Access key ID too long";
      if (secretAccessKey.length > 256) return "Secret access key too long";
      return null;
    }
    case "azure-avd": {
      const { authMode, tenantId, clientId, clientSecret, subscriptionId, resourceGroup, location } =
        config as Record<string, string>;

      if (authMode !== "lighthouse" && authMode !== "service-principal") {
        return "Auth mode must be 'lighthouse' or 'service-principal'";
      }
      // Lighthouse runs as OUR platform identity, so saving a subscription ID
      // without proof of ownership is a cross-tenant takeover. Refused until the
      // ownership proof exists — see LIGHTHOUSE_MODE_ENABLED in azure-auth.ts.
      if (authMode === "lighthouse" && !LIGHTHOUSE_MODE_ENABLED) {
        return "Lighthouse mode is not available yet";
      }

      // Required in BOTH modes. location is the AVD metadata region: immutable
      // once a host pool exists and it fixes metadata data residency, so it is
      // required here rather than defaulted anywhere downstream.
      if (!subscriptionId || !resourceGroup || !location) {
        return "Subscription ID, resource group, and location are required";
      }
      if (subscriptionId.length > 100) return "Subscription ID too long";
      if (resourceGroup.length > 90) return "Resource group too long";
      // Azure region names are lowercase alphanumeric, e.g. "eastus".
      if (!/^[a-z0-9]{3,40}$/.test(location)) return "Invalid location";

      if (authMode === "service-principal") {
        // Only this mode stores a customer credential — hence the extra fields.
        if (!tenantId || !clientId || !clientSecret) {
          return "Tenant ID, client ID, and client secret are required for service-principal mode";
        }
        if (tenantId.length > 100) return "Tenant ID too long";
        if (clientId.length > 100) return "Client ID too long";
        if (clientSecret.length > 256) return "Client secret too long";
      } else {
        // Lighthouse authenticates as OUR platform identity. Reject any credential
        // sent alongside it rather than quietly persisting a secret we never use —
        // a stored-but-ignored credential is still a stored credential.
        if (tenantId || clientId || clientSecret) {
          return "Credentials must not be supplied for lighthouse mode";
        }
      }

      return null;
    }
    default:
      return "Unknown provider type";
  }
}
