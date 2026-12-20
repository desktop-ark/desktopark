// ============================================================================
// Provider Factory — SERVER-SIDE ONLY
// Creates & caches DesktopProvider instances per workspace.
// Reads provider_connections from the tenant DB.
// ============================================================================

import type {
  DesktopProvider,
  ProviderType,
  ProviderConnectionRow,
  AwsConnectionConfig,
  AzureConnectionConfig,
  HyperVConnectionConfig,
} from "./types";
// NOTE: the AWS provider is benched (see createProvider) — its module is
// intentionally not imported so its SDK stays out of the bundle.
import { HyperVProvider } from "./hyperv/hyperv-provider";
import { ProxmoxProvider } from "./proxmox/proxmox-provider";
import { MorpheusProvider } from "./morpheus/morpheus-provider";
import { getDbClient, parseJsonbColumn } from "@/lib/db";

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

interface CachedProvider {
  provider: DesktopProvider;
  expiresAt: number;
}

const PROVIDER_TTL_MS = 10 * 60 * 1000; // 10 minutes
const providerCache = new Map<string, CachedProvider>();

// Provider RESOLUTION is cached separately from the provider INSTANCE: the
// capabilities route asks "is this workspace set up" and then asks for the
// provider itself, and without this every such request paid for the same
// lookup twice (three times for a legacy workspace). Same TTL, same key, and
// invalidateProvider() clears both.
const resolutionCache = new Map<string, { resolved: ResolvedProvider; expiresAt: number }>();

function cacheKey(dbIdentifier: string, workspace: string): string {
  return `${dbIdentifier}:${workspace}`;
}

// ---------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------

interface ResolvedProvider {
  /** null ONLY when the workspace is genuinely brand new (no row, no estate). */
  providerType: ProviderType | null;
  /** true when a provider_connections row exists (the workspace chose explicitly). */
  explicit: boolean;
}

/**
 * Which provider does this workspace use, and did it say so explicitly?
 *
 * provider_connections is NEWER than the estates it describes: Hyper-V and
 * Proxmox workspaces ran for months with no row at all, because the provider
 * used to be implied per POOL (a Proxmox pool carries proxmox_template_vmid; a
 * Hyper-V pool carries a golden image) and the factory simply defaulted to
 * Hyper-V. Treating those workspaces as "not set up yet" is not a cosmetic bug:
 * the setup page then asks a live workspace to make a PERMANENT provider choice,
 * and picking the wrong one is unrecoverable.
 *
 * So: no row + an existing estate = a legacy workspace, and the provider is read
 * off the estate itself and LOGGED (not silently assumed). No row + no estate is
 * the only true first-run state.
 *
 * One round trip — the estate counts ride along with the row lookup.
 */
async function resolveProviderType(
  dbIdentifier: string,
  workspace: string
): Promise<ResolvedProvider> {
  const key = cacheKey(dbIdentifier, workspace);
  const cached = resolutionCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.resolved;
  }

  const dbClient = getDbClient();
  console.log(`[API CALL] Resolving provider for workspace: ${workspace}`);

  const result = await dbClient.query<{
    provider_type: ProviderType | null;
    pool_count: number | string;
    proxmox_pool_count: number | string;
    morpheus_pool_count: number | string;
    desktop_count: number | string;
    cluster_count: number | string;
  }>(
    `SELECT
       (SELECT provider_type FROM provider_connections WHERE workspace = $1::text LIMIT 1) AS provider_type,
       (SELECT COUNT(*) FROM vdi_pools      WHERE workspace = $1::text) AS pool_count,
       (SELECT COUNT(*) FROM vdi_pools      WHERE workspace = $1::text AND proxmox_template_vmid IS NOT NULL) AS proxmox_pool_count,
       (SELECT COUNT(*) FROM vdi_pools      WHERE workspace = $1::text AND morpheus_config IS NOT NULL) AS morpheus_pool_count,
       -- vdi_desktops is the only big table here, and every index on it is partial
       -- on deleted_at IS NULL — so match that predicate or this becomes a seq scan.
       -- vdi_pools is a handful of rows per workspace and is counted unfiltered on
       -- purpose: a DELETED Proxmox pool still proves what this workspace is.
       (SELECT COUNT(*) FROM vdi_desktops   WHERE workspace = $1::text AND deleted_at IS NULL) AS desktop_count,
       (SELECT COUNT(*) FROM hyperv_clusters WHERE workspace = $1::text) AS cluster_count`,
    [workspace],
    { database: dbIdentifier }
  );

  const row = (result.recordset ?? [])[0];
  if (!row) {
    // The query itself returns exactly one row; no row means the gateway call
    // did not do what we asked. Guessing here would brick a live workspace.
    throw new Error(`provider resolution returned no row for workspace ${workspace}`);
  }

  const remember = (resolved: ResolvedProvider): ResolvedProvider => {
    resolutionCache.set(key, { resolved, expiresAt: Date.now() + PROVIDER_TTL_MS });
    return resolved;
  };

  if (row.provider_type) {
    console.log(`[API CALL] workspace ${workspace} provider = ${row.provider_type} (explicit)`);
    return remember({ providerType: row.provider_type, explicit: true });
  }

  const pools = Number(row.pool_count);
  const proxmoxPools = Number(row.proxmox_pool_count);
  const morpheusPools = Number(row.morpheus_pool_count);
  const desktops = Number(row.desktop_count);
  const clusters = Number(row.cluster_count);
  const hasEstate = pools > 0 || desktops > 0 || clusters > 0;

  if (!hasEstate) {
    console.log(`[API CALL] workspace ${workspace} has no provider row and no estate — first-run state`);
    // NOT cached: this is the state that flips the moment the admin picks a
    // provider or an agent checks in, and a stale "unconfigured" would strand
    // them on the setup page for up to the TTL.
    return { providerType: null, explicit: false };
  }

  // Mixed estates are possible (provider used to be per-pool), so log both counts:
  // any Proxmox (or Morpheus) pool makes this that kind of workspace for labelling purposes.
  const derived: ProviderType =
    morpheusPools > 0 ? "morpheus" : proxmoxPools > 0 ? "proxmox" : "hyperv";
  console.log(
    `[API CALL] LEGACY workspace ${workspace} has no provider_connections row — derived ${derived} ` +
      `from estate (pools=${pools}, proxmoxPools=${proxmoxPools}, morpheusPools=${morpheusPools}, desktops=${desktops}, clusters=${clusters}). ` +
      `Backfill provider_connections to make this explicit.`
  );
  return remember({ providerType: derived, explicit: false });
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Get (or create) a DesktopProvider for the given workspace.
 * Reads provider_connections from the tenant DB to determine which provider to use.
 *
 * @param dbIdentifier — workspace db routing key
 * @param workspace — workspace slug
 */
export async function getProvider(
  dbIdentifier: string,
  workspace: string
): Promise<DesktopProvider> {
  const key = cacheKey(dbIdentifier, workspace);

  // Check cache
  const cached = providerCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.provider;
  }

  // Fetch connection config from tenant DB
  const dbClient = getDbClient();
  console.log(`[API CALL] Fetching provider connection for workspace: ${workspace}`);

  const result = await dbClient.query<ProviderConnectionRow>(
    `SELECT id, workspace, provider_type, config_encrypted, verified, last_tested_at,
            created_by, created_at, updated_at
     FROM provider_connections
     WHERE workspace = $1 AND verified = true
     LIMIT 1`,
    [workspace],
    { database: dbIdentifier }
  );

  const rows = result.recordset ?? [];
  console.log(`[API CALL] provider_connections query returned ${rows.length} row(s)`);

  if (rows.length === 0) {
    // No verified connection row. Agent-backed workspaces (Hyper-V / Proxmox)
    // legitimately run this way — they predate provider_connections and the agent
    // authenticates itself, so there is nothing to store. Resolve from the estate
    // instead of hard-defaulting to Hyper-V, which mislabelled every Proxmox
    // workspace. Still logged, never silent.
    const resolved = await resolveProviderType(dbIdentifier, workspace);

    if (resolved.providerType === "azure-avd") {
      // Azure needs a config to talk to anything. Building one from {} would fail
      // later with a confusing SDK error instead of here, where the cause is clear.
      throw new Error(
        `Azure workspace ${workspace} has no verified provider_connections row — reconnect it in Settings`
      );
    }

    const providerType = resolved.providerType ?? "hyperv";
    console.log(
      `[API CALL] no verified provider_connection for workspace ${workspace} — using ${providerType}`
    );
    const provider =
      providerType === "proxmox"
        ? new ProxmoxProvider({ dbIdentifier, workspace })
        : providerType === "morpheus"
          ? new MorpheusProvider({ dbIdentifier, workspace })
          : new HyperVProvider({ dbIdentifier, workspace });
    providerCache.set(key, { provider, expiresAt: Date.now() + PROVIDER_TTL_MS });
    return provider;
  }

  const row = rows[0];
  // The gateway returns config_encrypted (JSONB) as a string — parse before use,
  // otherwise AWS/Azure providers receive a string instead of a config object.
  const config = parseJsonbColumn<ProviderConnectionRow["config_encrypted"]>(
    row.config_encrypted,
    {} as ProviderConnectionRow["config_encrypted"]
  );
  const provider = await createProvider(
    row.provider_type,
    config,
    dbIdentifier,
    workspace
  );

  providerCache.set(key, {
    provider,
    expiresAt: Date.now() + PROVIDER_TTL_MS,
  });

  return provider;
}

/**
 * Invalidate cached provider for a workspace (e.g., after updating connection config).
 */
export function invalidateProvider(
  dbIdentifier: string,
  workspace: string
): void {
  providerCache.delete(cacheKey(dbIdentifier, workspace));
  resolutionCache.delete(cacheKey(dbIdentifier, workspace));
}

/**
 * Is this workspace set up, and with what?
 *
 * Drives first-run UI: a brand new workspace must be able to look blank and
 * offer a provider choice, not silently present as a configured Hyper-V
 * workspace with an empty desktop list. Note "set up" is NOT the same as "has a
 * provider_connections row" — see resolveProviderType() for why a live estate
 * counts even without one.
 *
 * Returns null ONLY for a workspace that has neither a provider_connections row
 * nor any estate. A workspace with pools/desktops/clusters but no row is a
 * pre-provider_connections workspace, NOT a first-run one — see
 * resolveProviderType().
 */
export async function getConfiguredProviderType(
  dbIdentifier: string,
  workspace: string
): Promise<ProviderType | null> {
  const resolved = await resolveProviderType(dbIdentifier, workspace);
  return resolved.providerType;
}

/**
 * Lightweight query to get just the provider type for a workspace.
 * Useful for UI routing without full provider instantiation.
 * Returns null if no provider is configured.
 */
export async function getProviderType(
  dbIdentifier: string,
  workspace: string
): Promise<ProviderType | null> {
  const resolved = await resolveProviderType(dbIdentifier, workspace);
  // Callers here ask "what do we talk to", so an empty workspace still needs an
  // answer: Hyper-V, the agent-backed default. Logged by resolveProviderType().
  return resolved.providerType ?? "hyperv";
}

// ---------------------------------------------------------------------------
// Provider instantiation
// ---------------------------------------------------------------------------

async function createProvider(
  providerType: ProviderType,
  config: AwsConnectionConfig | AzureConnectionConfig | HyperVConnectionConfig,
  dbIdentifier: string,
  workspace: string
): Promise<DesktopProvider> {
  switch (providerType) {
    // BENCHED 2026-08-06 — effort is focused on Azure AVD management.
    // AWS WorkSpaces code is kept and re-enabling is just restoring this case.
    // Failing loudly beats a silent no-op provider.
    case "aws-workspaces":
      throw new Error("AWS WorkSpaces provider is benched — Azure AVD is the active focus");

    case "azure-avd":
      return createAzureProvider(config as AzureConnectionConfig, dbIdentifier, workspace);

    case "hyperv":
      // DB-only provider — no external SDK to lazy-load.
      return new HyperVProvider({ dbIdentifier, workspace });

    case "proxmox":
      // Same DB-only path as Hyper-V (vdi_desktops + outbound job queue); only the
      // clone-spec resolution differs, and that lives in the reconciler/jobs claim path.
      return new ProxmoxProvider({ dbIdentifier, workspace });

    case "morpheus":
      // Same DB-only path again; the Morpheus provision context (morpheus_config) is
      // resolved into the clone spec on the jobs claim path.
      return new MorpheusProvider({ dbIdentifier, workspace });

    default:
      throw new Error(`Unknown provider type: ${providerType}`);
  }
}

function createAzureProvider(
  config: AzureConnectionConfig,
  dbIdentifier: string,
  workspace: string
): DesktopProvider {
  // Lazy import to avoid loading Azure SDK until needed
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AzureAvdProvider } = require("./azure/azure-provider");
  return new AzureAvdProvider(config, { dbIdentifier, workspace, provider: "azure-avd" });
}
