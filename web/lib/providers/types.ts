// ============================================================================
// Desktop Provider Abstraction Layer — Common Types
// All providers (Hyper-V, Proxmox, Azure AVD, AWS WorkSpaces) implement these interfaces.
// The dashboard/API layer only uses these normalized types.
// ============================================================================

// ---------------------------------------------------------------------------
// Provider type identifier
// ---------------------------------------------------------------------------

export type ProviderType = 'aws-workspaces' | 'azure-avd' | 'hyperv' | 'proxmox' | 'morpheus';

export const PROVIDER_DISPLAY_NAMES: Record<ProviderType, string> = {
  'aws-workspaces': 'AWS WorkSpaces',
  'azure-avd': 'Azure Virtual Desktop',
  'hyperv': 'Hyper-V VDI',
  'proxmox': 'Proxmox VE',
  'morpheus': 'HPE VM Essentials / Morpheus',
};

// ---------------------------------------------------------------------------
// Normalized models — what the dashboard sees regardless of provider
// ---------------------------------------------------------------------------

export type DesktopStatus =
  | 'running'
  | 'stopped'
  | 'provisioning'
  | 'error'
  | 'unknown'
  | 'starting'
  | 'stopping'
  | 'deleting'
  | 'paused'
  | 'critical'
  | 'terminated'
  | 'maintenance';

/** Normalized desktop / VM — maps from RdServer, AWS Workspace, or Azure Session Host */
export interface Desktop {
  id: string;
  name: string;
  description: string;
  status: DesktopStatus;
  enabled: boolean;
  /** CPU load 0-100, null if unavailable */
  cpuLoad: number | null;
  /** Memory usage 0-100, null if unavailable */
  memoryUsage: number | null;
  /** Disk usage 0-100, null if unavailable */
  diskUsage: number | null;
  activeSessions: number;
  maxSessions: number;
  os: string | null;
  /** A command (create/delete/power) is queued/running → lock the row; don't guess status. */
  busy?: boolean;
  /** Provider-specific raw data for extension UIs */
  providerData?: Record<string, unknown>;
}

export type SessionState = 'Active' | 'Disconnected' | 'Idle';

/** Normalized user session */
export interface DesktopSession {
  id: string;
  userId: string;
  userName: string;
  desktopName: string;
  desktopId: string;
  clientDevice: string;
  state: SessionState;
  logonTime: string;
  duration: string;
  protocol: string;
  /** Session source / type (e.g. RDS, VDI, AVD, RemotePC) */
  source: string;
  /** Client IP address */
  clientIp: string;
  /** Idle time string (e.g. "0:05:32") */
  idleTime: string;
  /** Connection quality label (Excellent | Good | Fair | Poor) */
  connectionQuality: string;
  /** Round-trip latency in milliseconds */
  latencyMs: number | null;
  /** Server/host IP address */
  serverIp: string;
  /** Host pool or group name */
  poolName: string;
  /** Provider-specific rich data (resolution, bandwidth, FSLogix, etc.) */
  providerData?: Record<string, unknown>;
}

/** Normalized published application */
export interface ProviderApp {
  id: string;
  name: string;
  description: string;
  type: string;
  enabled: boolean;
  target: string | null;
  icon: string | null;
}

/** Dashboard summary metrics — provider-agnostic */
export interface ProviderMetrics {
  totalDesktops: number;
  onlineDesktops: number;
  totalSessions: number;
  activeSessions: number;
  publishedApps: number;
  /** Provider display name for the dashboard header */
  providerDisplayName: string;
  /** Provider-specific extra metrics */
  extra?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Provider capabilities — drives UI visibility
// ---------------------------------------------------------------------------

export interface ProviderCapabilities {
  providerType: ProviderType;
  providerDisplayName: string;
  /** Can start/stop individual desktops */
  canStartStop: boolean;
  /** Can publish/manage applications (AWS=no, Azure=yes) */
  canPublishApps: boolean;
  /** Has gateway management */
  canManageGateways: boolean;
  /** Has broker management */
  canManageBrokers: boolean;
  /** Has license management */
  canManageLicensing: boolean;
  /** Has host pool management (Azure-only) */
  canManageHostPools: boolean;
  /** Has workspace bundle management (AWS-only) */
  canManageBundles: boolean;
  /** Has image management (AWS=custom images, Azure=gallery images) */
  canManageImages: boolean;
  /** Supports multi-session hosts (Azure-only) */
  supportsMultiSession: boolean;
  /** Has rich session view support */
  canViewSessions: boolean;
  /** Has a commit/apply model for settings */
  requiresApplySettings: boolean;
  /** Provider-specific sidebar sections to add */
  adminSections: AdminSection[];
}

export interface AdminSection {
  label: string;
  href: string;
  icon: string; // lucide icon name
}

// ---------------------------------------------------------------------------
// Create desktop params — discriminated union by provider type
// ---------------------------------------------------------------------------

interface CreateDesktopBase {
  name: string;
  description?: string;
}

export interface CreateAwsDesktopParams extends CreateDesktopBase {
  providerType: 'aws-workspaces';
  bundleId: string;
  directoryId: string;
  userName: string;
}

export interface CreateAzureDesktopParams extends CreateDesktopBase {
  providerType: 'azure-avd';
  hostPoolName: string;
  vmSize: string;
  resourceGroup: string;
  imageId?: string;
}

export type CreateDesktopParams =
  | CreateAwsDesktopParams
  | CreateAzureDesktopParams;

// ---------------------------------------------------------------------------
// Provider extension interfaces — opt-in provider-specific features
// ---------------------------------------------------------------------------

export interface AwsProviderExtensions {
  listBundles(): Promise<AwsBundle[]>;
  listDirectories(): Promise<AwsDirectory[]>;
  batchCreateDesktops(params: CreateAwsDesktopParams[]): Promise<Desktop[]>;
  listImages(): Promise<AwsWorkspaceImage[]>;
  createImage(workspaceId: string, name: string, description: string): Promise<AwsWorkspaceImage>;
}

/** AWS custom WorkSpace images (AMIs created from existing workspaces) */
export interface AwsWorkspaceImage {
  id: string;
  name: string;
  description: string;
  state: string;           // AVAILABLE | PENDING | ERROR
  operatingSystem: string; // WINDOWS | AMAZON_LINUX
  createdTime: string;
  ownerAccountId: string;
}

export interface AwsBundle {
  id: string;
  name: string;
  description: string;
  computeType: string;
  rootStorage: number;
  userStorage: number;
}

export interface AwsDirectory {
  id: string;
  name: string;
  type: string;
  state: string;
}

export interface AzureProviderExtensions {
  listHostPools(): Promise<AzureHostPool[]>;
  /**
   * Create a host pool in the workspace's CONFIGURED resource group.
   *
   * SECURITY: the resource group is deliberately NOT a parameter. It is read
   * from the workspace's provider connection so a caller cannot direct writes
   * at an arbitrary resource group in the subscription (workspace isolation).
   */
  createHostPool(params: { name: string; hostPoolType: string }): Promise<AzureHostPool>;
  /** Delete a host pool in the workspace's configured resource group. See createHostPool re: RG scoping. */
  deleteHostPool(name: string): Promise<void>;
  listAppGroups(): Promise<AzureAppGroup[]>;
  listGalleryImages(): Promise<AzureGalleryImage[]>;
}

/** Azure Compute Gallery images for VM golden images */
export interface AzureGalleryImage {
  id: string;
  name: string;
  galleryName: string;
  osType: string;          // Windows | Linux
  osState: string;         // Generalized | Specialized
  location: string;
  description: string;
}

export interface AzureHostPool {
  id: string;
  name: string;
  resourceGroup: string;
  hostPoolType: 'Personal' | 'Pooled';
  maxSessionLimit: number;
  sessionHostCount: number;
  /**
   * Derived from observed state — AVD host pools have no status field of their
   * own. "Empty" = exists but has no session hosts, "Validation" = validation
   * environment (receives AVD agent updates first), "Active" = has hosts.
   * Never fabricated: every value maps to a property we actually read.
   */
  status: string;
  /** AVD metadata region for this pool. Immutable after creation. */
  location: string;
  /** Personal pools only — how desktops are bound to users. */
  personalDesktopAssignmentType?: string;
}

export interface AzureAppGroup {
  id: string;
  name: string;
  hostPoolName: string;
  type: 'Desktop' | 'RemoteApp';
  description: string;
}

// ---------------------------------------------------------------------------
// Core provider interface
// ---------------------------------------------------------------------------

export interface DesktopProvider {
  readonly providerType: ProviderType;

  // --- Connection ---
  testConnection(): Promise<boolean>;

  // --- Desktops (normalized) ---
  listDesktops(): Promise<Desktop[]>;
  getDesktop(id: string): Promise<Desktop>;
  createDesktop(params: CreateDesktopParams): Promise<Desktop>;
  deleteDesktop(id: string): Promise<void>;
  startDesktop(id: string): Promise<void>;
  stopDesktop(id: string): Promise<void>;

  // --- Sessions ---
  listSessions(): Promise<DesktopSession[]>;

  // --- Apps ---
  listApps(): Promise<ProviderApp[]>;

  // --- Metrics ---
  getMetrics(): Promise<ProviderMetrics>;

  // --- Capabilities ---
  getCapabilities(): ProviderCapabilities;

  // --- Settings ---
  /** Apply pending settings. No-op for providers without a commit model. */
  applySettings(): Promise<void>;

  // --- Extension access ---
  getAwsExtensions?(): AwsProviderExtensions;
  getAzureExtensions?(): AzureProviderExtensions;
}

// ---------------------------------------------------------------------------
// Provider connection config stored in DB (config_encrypted JSONB)
// ---------------------------------------------------------------------------

export interface AwsConnectionConfig {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface AzureConnectionConfig {
  /**
   * How we authenticate to this customer's Azure.
   *
   * 'lighthouse' (default when absent) — they deployed an Azure Lighthouse
   * delegation to our tenant. We hold NO credential of theirs; tenantId /
   * clientId / clientSecret below are unused and must stay empty.
   *
   * 'service-principal' — fallback for customers who cannot delegate (Lighthouse
   * needs subscription Owner). Requires storing their client secret, so prefer
   * Lighthouse wherever possible.
   */
  authMode?: 'lighthouse' | 'service-principal';

  /** service-principal mode only. Never populated for Lighthouse connections. */
  tenantId?: string;
  /** service-principal mode only. */
  clientId?: string;
  /** service-principal mode only. */
  clientSecret?: string;

  subscriptionId: string;
  resourceGroup: string;
  /**
   * Azure region for AVD *metadata* (e.g. "eastus").
   *
   * This is the host pool / app group / workspace location, NOT where session
   * host VMs run — VMs may live in another region. It is IMMUTABLE once a host
   * pool exists (changing it means delete + recreate) and it fixes the data
   * residency of AVD service metadata. Required — never defaulted.
   */
  location: string;
}

/** Hyper-V VDI config — routing lives in vdi_pools/vdi_desktops, so this is empty. */
export interface HyperVConnectionConfig {
  /** Reserved for future routing; the provider reads vdi_desktops directly. */
  _placeholder?: never;
}

export type ProviderConnectionConfig =
  | AwsConnectionConfig
  | AzureConnectionConfig
  | HyperVConnectionConfig;

/** Row shape from provider_connections table */
export interface ProviderConnectionRow {
  id: string;
  workspace: string;
  provider_type: ProviderType;
  config_encrypted: ProviderConnectionConfig;
  verified: boolean;
  last_tested_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}
