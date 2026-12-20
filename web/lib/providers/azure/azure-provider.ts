// ============================================================================
// Azure Virtual Desktop Provider — SERVER-SIDE ONLY
// Implements DesktopProvider using Azure ARM SDKs.
//
// Scope: MANAGEMENT of AVD (inventory, power, sessions, host pools, images).
// Session-host provisioning is a long-running multi-resource operation and
// belongs on the job queue, not in a request handler — see createDesktop().
//
// Two ARM resource providers are in play:
//   Microsoft.DesktopVirtualization — host pools, session hosts, app groups
//   Microsoft.Compute               — the VMs behind those session hosts
// A session host and its VM are DIFFERENT objects with DIFFERENT names:
//   session host : "<hostPoolName>/<vmName>.<domain>"
//   VM resource  : "<vmName>"
// sessionHostToVmName() is the only correct bridge between them.
// ============================================================================

import { DesktopVirtualizationAPIClient, type HostPool } from "@azure/arm-desktopvirtualization";
import { ComputeManagementClient } from "@azure/arm-compute";
import { safeString } from "@/lib/safe-data";
import { withRawLog, type RawLogContext } from "@/lib/raw-api-log";
import { mapWithConcurrency } from "@/lib/async-pool";
import { resolveAzureCredential } from "./azure-auth";
import {
  AZURE_LIMITS,
  ALLOWED_HOST_POOL_TYPES,
  DEFAULT_PERSONAL_ASSIGNMENT_TYPE,
} from "@/lib/azure-limits";
import type {
  DesktopProvider,
  ProviderType,
  Desktop,
  DesktopStatus,
  DesktopSession,
  SessionState,
  ProviderApp,
  ProviderMetrics,
  ProviderCapabilities,
  CreateDesktopParams,
  AzureProviderExtensions,
  AzureHostPool,
  AzureAppGroup,
  AzureGalleryImage,
  AzureConnectionConfig,
  AdminSection,
} from "../types";

/**
 * Drain an Azure SDK async iterator into an array, refusing to exceed `cap`.
 *
 * Inventory lists are ground truth: a list that cannot be returned in full must
 * FAIL, not come back quietly short. Truncating here would surface as "the VM
 * disappeared" everywhere downstream, so the ceiling throws instead.
 */
async function drainIterator<T>(
  iterator: AsyncIterable<T>,
  cap: number,
  what: string
): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterator) {
    out.push(item);
    if (out.length > cap) {
      throw new Error(
        `Azure ${what}: exceeded sanity ceiling of ${cap}. Refusing to return a ` +
          `truncated inventory list — raise the ceiling in lib/azure-limits.ts if ` +
          `this environment is genuinely this large.`
      );
    }
  }
  return out;
}

/**
 * AVD names a session host "<hostPoolName>/<vmName>.<domain>"; the Compute API
 * knows it only as "<vmName>". Strip both the pool prefix and the DNS suffix.
 *
 * This mismatch is why per-host power-state lookups used to fail: the old code
 * passed the FQDN to the Compute API, every call 404'd, and the error was
 * swallowed — so every desktop silently fell back to session-host status.
 */
function sessionHostToVmName(sessionHostName: string): string {
  const afterPool = sessionHostName.includes("/")
    ? sessionHostName.slice(sessionHostName.indexOf("/") + 1)
    : sessionHostName;
  return afterPool.split(".")[0] ?? afterPool;
}

/** Session-host name without the "<hostPoolName>/" prefix, as the AVD API expects it. */
function stripPoolPrefix(sessionHostName: string): string {
  return sessionHostName.includes("/")
    ? sessionHostName.slice(sessionHostName.indexOf("/") + 1)
    : sessionHostName;
}

// ---------------------------------------------------------------------------
// Status mapping: Azure → normalized
// ---------------------------------------------------------------------------

function mapAzureStatus(status?: string, powerState?: string): DesktopStatus {
  // Power state takes priority if available
  if (powerState) {
    switch (powerState) {
      case "PowerState/running":
        return "running";
      case "PowerState/deallocated":
      case "PowerState/stopped":
        return "stopped";
      case "PowerState/starting":
        return "starting";
      case "PowerState/deallocating":
      case "PowerState/stopping":
        return "stopping";
      default:
        break;
    }
  }

  // Fall back to session host status
  switch (status) {
    case "Available":
      return "running";
    case "Unavailable":
    case "Shutdown":
      return "stopped";
    case "NeedsAssistance":
    case "DomainTrustRelationshipLost":
      return "error";
    case "Upgrading":
      return "provisioning";
    default:
      return "unknown";
  }
}

function mapAzureSessionState(state?: string): SessionState {
  switch (state) {
    case "Active":
      return "Active";
    case "Disconnected":
      return "Disconnected";
    default:
      return "Idle";
  }
}

/**
 * Host pools have no status field in ARM. Derive one from properties we
 * actually read so the UI badge never shows a fabricated value.
 */
function deriveHostPoolStatus(validationEnvironment: boolean, sessionHostCount: number): string {
  if (validationEnvironment) return "Validation";
  return sessionHostCount === 0 ? "Empty" : "Active";
}

// ---------------------------------------------------------------------------
// Azure AVD Provider
// ---------------------------------------------------------------------------

export class AzureAvdProvider implements DesktopProvider {
  readonly providerType: ProviderType = "azure-avd";
  private readonly avdClient: DesktopVirtualizationAPIClient;
  private readonly computeClient: ComputeManagementClient;
  private readonly resourceGroup: string;
  private readonly location: string;
  private readonly ctx: RawLogContext | null;

  constructor(config: AzureConnectionConfig, ctx?: RawLogContext) {
    // Fail loudly on an incomplete connection rather than half-working later.
    // location in particular is IMMUTABLE per host pool and fixes metadata
    // residency — defaulting it would silently place Canadian tenants in the US.
    // Credentials are NOT checked here: under Lighthouse there are none, and
    // resolveAzureCredential() validates whichever auth mode is in play.
    const missing = (["subscriptionId", "resourceGroup", "location"] as const).filter(
      (k) => !config?.[k]
    );
    if (missing.length > 0) {
      throw new Error(`Azure provider connection is missing required field(s): ${missing.join(", ")}`);
    }

    const credential = resolveAzureCredential(config);
    this.avdClient = new DesktopVirtualizationAPIClient(credential, config.subscriptionId);
    this.computeClient = new ComputeManagementClient(credential, config.subscriptionId);
    this.resourceGroup = config.resourceGroup;
    this.location = config.location;
    this.ctx = ctx ?? null;
  }

  // --- Connection ---

  async testConnection(): Promise<boolean> {
    try {
      console.log("[API CALL] Azure AVD — testing connection");
      // List host pools (first page only) to verify credentials work
      await withRawLog(
        this.ctx,
        { method: "GET", path: "azure.hostPools.listByResourceGroup[head]" },
        async () => {
          const iterator = this.avdClient.hostPools.listByResourceGroup(this.resourceGroup);
          const first = await iterator.next();
          return first.value ?? null;
        }
      );
      console.log("[API CALL] Azure AVD — connection successful");
      return true;
    } catch (error) {
      console.error(`[API CALL] Azure AVD — connection failed: ${String(error)}`);
      return false;
    }
  }

  // --- Internal helpers ---

  /** All host pool names in the configured resource group. */
  private async listHostPoolNames(): Promise<string[]> {
    console.log("[API CALL] Azure AVD — listing host pools");
    const pools = await withRawLog(
      this.ctx,
      { method: "GET", path: "azure.hostPools.listByResourceGroup" },
      () =>
        drainIterator(
          this.avdClient.hostPools.listByResourceGroup(this.resourceGroup),
          AZURE_LIMITS.MAX_HOST_POOLS,
          "host pools"
        )
    );
    const names = pools.map((p) => p.name ?? "").filter((n): n is string => n.length > 0);
    console.log(`[API CALL] Azure AVD — found ${names.length} host pool(s)`);
    return names;
  }

  /**
   * Power state for every VM in the resource group, in ONE ARM call.
   *
   * Replaces the old per-session-host instanceView lookup, which was an N+1:
   * 10 pools x 50 hosts meant ~500 sequential ARM requests for a single page
   * load, and ARM throttles per subscription long before that.
   */
  private async getPowerStateMap(): Promise<Map<string, string>> {
    console.log("[API CALL] Azure Compute — listing VMs with instanceView (bulk power state)");
    const vms = await withRawLog(
      this.ctx,
      { method: "GET", path: "azure.virtualMachines.list?$expand=instanceView" },
      () =>
        drainIterator(
          this.computeClient.virtualMachines.list(this.resourceGroup, { expand: "instanceView" }),
          AZURE_LIMITS.MAX_SESSION_HOSTS_PER_POOL,
          "virtual machines"
        )
    );

    const map = new Map<string, string>();
    let missingInstanceView = 0;
    for (const vm of vms) {
      if (!vm.name) continue;
      const code = vm.instanceView?.statuses?.find((s) => s.code?.startsWith("PowerState/"))?.code;
      if (!code) {
        missingInstanceView++;
        continue;
      }
      map.set(vm.name.toLowerCase(), code);
    }

    console.log(
      `[API CALL] Azure Compute — power state resolved for ${map.size}/${vms.length} VM(s)`
    );
    if (missingInstanceView > 0) {
      // Not fatal (status falls back to the AVD session-host view) but never silent:
      // a persistent count here means $expand=instanceView is not being honoured.
      console.warn(
        `[API CALL] Azure Compute — ${missingInstanceView} VM(s) returned no instanceView; ` +
          `their status falls back to AVD session-host status`
      );
    }
    return map;
  }

  // --- Desktops (mapped from session hosts across all host pools) ---

  async listDesktops(): Promise<Desktop[]> {
    // Both halves are independent: pool enumeration (AVD) and power state
    // (Compute). Run them together instead of back to back.
    const [poolNames, powerStates] = await Promise.all([
      this.listHostPoolNames(),
      this.getPowerStateMap(),
    ]);

    // Bounded fan-out: one sessionHosts.list per pool, ARM_FANOUT_CONCURRENCY at
    // a time. Sequential await here would be the N+1 this replaces.
    const perPool = await mapWithConcurrency(
      poolNames,
      AZURE_LIMITS.ARM_FANOUT_CONCURRENCY,
      async (poolName) => {
        const hosts = await withRawLog(
          this.ctx,
          { method: "GET", path: `azure.sessionHosts.list/${poolName}` },
          () =>
            drainIterator(
              this.avdClient.sessionHosts.list(this.resourceGroup, poolName),
              AZURE_LIMITS.MAX_SESSION_HOSTS_PER_POOL,
              `session hosts in pool ${poolName}`
            )
        );
        console.log(`[API CALL] Azure AVD — pool ${poolName}: ${hosts.length} session host(s)`);

        return hosts.map((host): Desktop => {
          const rawName = host.name ?? "";
          const sessionHostName = stripPoolPrefix(rawName);
          const vmName = sessionHostToVmName(rawName);
          const powerState = powerStates.get(vmName.toLowerCase());

          return {
            id: rawName,
            name: sessionHostName,
            description: `Host Pool: ${poolName}`,
            status: mapAzureStatus(host.status, powerState),
            enabled: host.allowNewSession ?? true,
            cpuLoad: null, // Would need Azure Monitor for this
            memoryUsage: null,
            diskUsage: null,
            activeSessions: host.sessions ?? 0,
            maxSessions: 0, // Set at pool level
            os: host.osVersion ?? null,
            providerData: {
              hostPoolName: poolName,
              vmName,
              lastHeartBeat: host.lastHeartBeat,
              agentVersion: host.agentVersion,
              assignedUser: host.assignedUser,
              resourceId: host.resourceId,
            },
          };
        });
      }
    );

    const desktops = perPool.flat();
    console.log(`[API CALL] Azure AVD — total ${desktops.length} session hosts`);
    return desktops;
  }

  async getDesktop(id: string): Promise<Desktop> {
    // id format: "hostPoolName/sessionHostName"
    const [poolName, hostName] = id.split("/");
    if (!poolName || !hostName) {
      throw new Error("Invalid desktop ID — expected format: hostPoolName/sessionHostName");
    }

    console.log(`[API CALL] Azure AVD — getting session host ${hostName} in pool ${poolName}`);
    const host = await withRawLog(
      this.ctx,
      { method: "GET", path: `azure.sessionHosts.get/${poolName}/${hostName}` },
      () => this.avdClient.sessionHosts.get(this.resourceGroup, poolName, hostName)
    );

    const vmName = sessionHostToVmName(hostName);
    let powerState: string | undefined;
    try {
      const vm = await withRawLog(
        this.ctx,
        { method: "GET", path: `azure.virtualMachines.instanceView/${vmName}` },
        () => this.computeClient.virtualMachines.instanceView(this.resourceGroup, vmName)
      );
      powerState = vm.statuses?.find((s) => s.code?.startsWith("PowerState/"))?.code;
    } catch (error) {
      // Non-fatal: status falls back to the AVD session-host view. Logged, never
      // swallowed — a 404 here usually means the VM lives outside this RG.
      console.warn(
        `[API CALL] Azure Compute — instanceView failed for VM ${vmName}, ` +
          `falling back to session-host status: ${String(error)}`
      );
    }

    return {
      id: host.name ?? id,
      name: hostName,
      description: `Host Pool: ${poolName}`,
      status: mapAzureStatus(host.status, powerState),
      enabled: host.allowNewSession ?? true,
      cpuLoad: null,
      memoryUsage: null,
      diskUsage: null,
      activeSessions: host.sessions ?? 0,
      maxSessions: 0,
      os: host.osVersion ?? null,
      providerData: {
        hostPoolName: poolName,
        vmName,
        lastHeartBeat: host.lastHeartBeat,
        agentVersion: host.agentVersion,
        assignedUser: host.assignedUser,
        resourceId: host.resourceId,
      },
    };
  }

  async createDesktop(_params: CreateDesktopParams): Promise<Desktop> {
    // Azure desktop creation is a multi-step process:
    // 1. Create VM 2. Join domain 3. Install AVD agent 4. Register with host pool
    // Long-running processes should use Azure Service Bus
    throw new Error(
      "Azure desktop creation is a long-running operation. " +
      "Use Azure Service Bus task queue for provisioning."
    );
  }

  /**
   * Remove a session host from its host pool and deallocate the backing VM.
   *
   * NOTE — deliberately non-destructive: this unregisters the host and powers
   * it down. The VM, its disks and its data are left intact and the host can be
   * re-registered with a fresh pool registration token.
   */
  async deleteDesktop(id: string): Promise<void> {
    const [poolName, hostName] = id.split("/");
    if (!poolName || !hostName) {
      throw new Error("Invalid desktop ID — expected format: hostPoolName/sessionHostName");
    }

    console.log(`[API CALL] Azure AVD — removing session host ${hostName} from pool ${poolName}`);
    await withRawLog(
      this.ctx,
      { method: "DELETE", path: `azure.sessionHosts.delete/${poolName}/${hostName}` },
      () => this.avdClient.sessionHosts.delete(this.resourceGroup, poolName, hostName)
    );

    // Also deallocate the underlying VM
    const vmName = sessionHostToVmName(hostName);
    try {
      console.log(`[API CALL] Azure Compute — deallocating VM ${vmName}`);
      await withRawLog(
        this.ctx,
        { method: "POST", path: `azure.virtualMachines.beginDeallocate/${vmName}` },
        () => this.computeClient.virtualMachines.beginDeallocate(this.resourceGroup, vmName)
      );
    } catch (error) {
      console.error(`[API CALL] Azure Compute — failed to deallocate VM ${vmName}: ${String(error)}`);
      // Don't throw — session host was already removed
    }
  }

  async startDesktop(id: string): Promise<void> {
    const vmName = sessionHostToVmName(safeString(id, "startDesktop.id"));
    if (!vmName) throw new Error("Invalid desktop ID for Azure provider");
    console.log(`[API CALL] Azure Compute — starting VM ${vmName}`);
    await withRawLog(
      this.ctx,
      { method: "POST", path: `azure.virtualMachines.beginStart/${vmName}` },
      () => this.computeClient.virtualMachines.beginStart(this.resourceGroup, vmName)
    );
  }

  async stopDesktop(id: string): Promise<void> {
    const vmName = sessionHostToVmName(safeString(id, "stopDesktop.id"));
    if (!vmName) throw new Error("Invalid desktop ID for Azure provider");
    console.log(`[API CALL] Azure Compute — deallocating VM ${vmName}`);
    await withRawLog(
      this.ctx,
      { method: "POST", path: `azure.virtualMachines.beginDeallocate/${vmName}` },
      () => this.computeClient.virtualMachines.beginDeallocate(this.resourceGroup, vmName)
    );
  }

  // --- Sessions ---

  async listSessions(): Promise<DesktopSession[]> {
    console.log("[API CALL] Azure AVD — listing user sessions");
    const poolNames = await this.listHostPoolNames();

    const perPool = await mapWithConcurrency(
      poolNames,
      AZURE_LIMITS.ARM_FANOUT_CONCURRENCY,
      async (poolName) => {
        const userSessions = await withRawLog(
          this.ctx,
          { method: "GET", path: `azure.userSessions.listByHostPool/${poolName}` },
          () =>
            drainIterator(
              this.avdClient.userSessions.listByHostPool(this.resourceGroup, poolName),
              AZURE_LIMITS.MAX_USER_SESSIONS,
              `user sessions in pool ${poolName}`
            )
        );

        return userSessions.map((session): DesktopSession => {
          // session.name is "<hostPool>/<sessionHost>/<sessionId>"
          const sessionParts = safeString(session.name).split("/");
          const hostName = sessionParts[1] ?? "";
          return {
            id: session.name ?? "",
            userId: session.userPrincipalName ?? "",
            userName: session.userPrincipalName ?? "",
            desktopName: hostName,
            desktopId: `${poolName}/${hostName}`,
            clientDevice: "",
            state: mapAzureSessionState(session.sessionState),
            logonTime: session.createTime?.toISOString() ?? "",
            duration: "",
            protocol: session.applicationType ?? "",
            source: "AVD",
            clientIp: "",
            idleTime: "",
            connectionQuality: "",
            latencyMs: null,
            serverIp: "",
            poolName,
          };
        });
      }
    );

    const sessions = perPool.flat();
    console.log(`[API CALL] Azure AVD — total ${sessions.length} user session(s)`);
    return sessions;
  }

  // --- Apps ---

  async listApps(): Promise<ProviderApp[]> {
    console.log("[API CALL] Azure AVD — listing applications from RemoteApp groups");
    const groups = await withRawLog(
      this.ctx,
      { method: "GET", path: "azure.applicationGroups.listByResourceGroup" },
      () =>
        drainIterator(
          this.avdClient.applicationGroups.listByResourceGroup(this.resourceGroup),
          AZURE_LIMITS.MAX_APPS,
          "application groups"
        )
    );

    const remoteAppGroups = groups
      .filter((g) => g.name && g.applicationGroupType === "RemoteApp")
      .map((g) => g.name as string);

    const perGroup = await mapWithConcurrency(
      remoteAppGroups,
      AZURE_LIMITS.ARM_FANOUT_CONCURRENCY,
      async (groupName) => {
        const appItems = await withRawLog(
          this.ctx,
          { method: "GET", path: `azure.applications.list/${groupName}` },
          () =>
            drainIterator(
              // NOTE: the operation is applications.list(rg, appGroup) — there is
              // no listByApplicationGroup() in @azure/arm-desktopvirtualization.
              this.avdClient.applications.list(this.resourceGroup, groupName),
              AZURE_LIMITS.MAX_APPS,
              `applications in group ${groupName}`
            )
        );

        return appItems.map((app): ProviderApp => ({
          id: app.name ?? "",
          name: app.friendlyName ?? app.name ?? "",
          description: app.description ?? "",
          type: "RemoteApp",
          enabled: true,
          target: app.filePath ?? null,
          icon: null,
        }));
      }
    );

    const apps = perGroup.flat();
    console.log(`[API CALL] Azure AVD — total ${apps.length} application(s)`);
    return apps;
  }

  // --- Metrics ---

  async getMetrics(): Promise<ProviderMetrics> {
    // Independent reads — run concurrently rather than three round trips deep.
    const [desktops, sessions, apps] = await Promise.all([
      this.listDesktops(),
      this.listSessions(),
      this.listApps(),
    ]);

    const onlineDesktops = desktops.filter((d) => d.status === "running").length;
    const activeSessions = sessions.filter((s) => s.state === "Active").length;

    return {
      totalDesktops: desktops.length,
      onlineDesktops,
      totalSessions: sessions.length,
      activeSessions,
      publishedApps: apps.length,
      providerDisplayName: "Azure Virtual Desktop",
    };
  }

  // --- Capabilities ---

  getCapabilities(): ProviderCapabilities {
    return {
      providerType: "azure-avd",
      providerDisplayName: "Azure Virtual Desktop",
      canStartStop: true,
      canPublishApps: true,
      canManageGateways: false,
      canManageBrokers: false,
      canManageLicensing: false,
      canManageHostPools: true,
      canManageBundles: false,
      canManageImages: true,
      supportsMultiSession: true,
      canViewSessions: true,
      requiresApplySettings: false,
      adminSections: AZURE_ADMIN_SECTIONS,
    };
  }

  // --- Settings ---

  async applySettings(): Promise<void> {
    // No-op: Azure doesn't have a commit model
  }

  // --- Azure Extensions ---

  getAzureExtensions(): AzureProviderExtensions {
    return {
      listHostPools: () => this.listHostPoolsExt(),
      createHostPool: (params) => this.createHostPoolExt(params),
      deleteHostPool: (name) => this.deleteHostPoolExt(name),
      listAppGroups: () => this.listAppGroupsExt(),
      listGalleryImages: () => this.listGalleryImagesExt(),
    };
  }

  // --- Extension implementations ---

  private async listHostPoolsExt(): Promise<AzureHostPool[]> {
    console.log("[API CALL] Azure AVD — listing host pools (extension)");
    const rawPools = await withRawLog(
      this.ctx,
      { method: "GET", path: "azure.hostPools.listByResourceGroup" },
      () =>
        drainIterator(
          this.avdClient.hostPools.listByResourceGroup(this.resourceGroup),
          AZURE_LIMITS.MAX_HOST_POOLS,
          "host pools"
        )
    );

    // Session-host counts need one call per pool (ARM has no cross-pool list).
    // Bounded fan-out instead of a sequential loop.
    const result = await mapWithConcurrency(
      rawPools,
      AZURE_LIMITS.ARM_FANOUT_CONCURRENCY,
      async (pool): Promise<AzureHostPool> => {
        let sessionHostCount = 0;
        if (pool.name) {
          const poolName = pool.name;
          const hosts = await withRawLog(
            this.ctx,
            { method: "GET", path: `azure.sessionHosts.list/${poolName}` },
            () =>
              drainIterator(
                this.avdClient.sessionHosts.list(this.resourceGroup, poolName),
                AZURE_LIMITS.MAX_SESSION_HOSTS_PER_POOL,
                `session hosts in pool ${poolName}`
              )
          );
          // Real count — never clamped. A clamped count reads as a smaller pool.
          sessionHostCount = hosts.length;
        }

        return {
          id: pool.id ?? "",
          name: pool.name ?? "",
          resourceGroup: this.resourceGroup,
          hostPoolType: (pool.hostPoolType as "Personal" | "Pooled") ?? "Pooled",
          maxSessionLimit: pool.maxSessionLimit ?? 0,
          sessionHostCount,
          status: deriveHostPoolStatus(pool.validationEnvironment ?? false, sessionHostCount),
          location: pool.location ?? "",
          personalDesktopAssignmentType: pool.personalDesktopAssignmentType,
        };
      }
    );

    console.log(`[API CALL] Azure AVD — host pools returned ${result.length} row(s)`);
    return result;
  }

  /**
   * Create a host pool.
   *
   * SCOPE WARNING — this creates the host pool ONLY. A pool is not usable until
   * it also has a Desktop application group, a workspace referencing that group,
   * and a "Desktop Virtualization User" role assignment. Those span three ARM
   * resource providers and should be deployed as one idempotent ARM/Bicep
   * deployment rather than a chain of imperative calls that can half-fail.
   *
   * The registration token minted below is the join secret for the pool: any
   * machine holding it can register as a session host. It is intentionally
   * short-lived and is NOT returned to the client.
   */
  private async createHostPoolExt(params: {
    name: string;
    hostPoolType: string;
  }): Promise<AzureHostPool> {
    // Server-side re-validation — the client's choice is never trusted.
    if (!(ALLOWED_HOST_POOL_TYPES as readonly string[]).includes(params.hostPoolType)) {
      throw new Error(
        `Invalid host pool type: ${params.hostPoolType}. ` +
          `Allowed: ${ALLOWED_HOST_POOL_TYPES.join(", ")}`
      );
    }
    const isPersonal = params.hostPoolType === "Personal";

    console.log(
      `[API CALL] Azure AVD — creating ${params.hostPoolType} host pool ${params.name} ` +
        `in ${this.resourceGroup}/${this.location}`
    );

    const expirationTime = new Date(
      Date.now() + AZURE_LIMITS.REGISTRATION_TOKEN_TTL_HOURS * 60 * 60 * 1000
    );

    const request: HostPool = {
      // Metadata region from the workspace connection — never defaulted, and
      // immutable once the pool exists.
      location: this.location,
      hostPoolType: params.hostPoolType,
      loadBalancerType: isPersonal ? "Persistent" : "BreadthFirst",
      preferredAppGroupType: "Desktop",
      maxSessionLimit: isPersonal
        ? AZURE_LIMITS.PERSONAL_MAX_SESSION_LIMIT
        : AZURE_LIMITS.DEFAULT_POOLED_MAX_SESSION_LIMIT,
      // Without a registration token no session host can ever join the pool.
      registrationInfo: {
        expirationTime,
        registrationTokenOperation: "Update",
      },
    };
    // Required for Personal pools — Azure rejects the create without it.
    if (isPersonal) {
      request.personalDesktopAssignmentType = DEFAULT_PERSONAL_ASSIGNMENT_TYPE;
    }

    const pool = await withRawLog(
      this.ctx,
      {
        method: "PUT",
        path: `azure.hostPools.createOrUpdate/${params.name}`,
        // The response carries the registration token; the request body does not.
        requestBody: request,
      },
      () => this.avdClient.hostPools.createOrUpdate(this.resourceGroup, params.name, request)
    );

    console.log(
      `[API CALL] Azure AVD — host pool ${params.name} created; registration token valid until ` +
        expirationTime.toISOString()
    );

    return {
      id: pool.id ?? "",
      name: pool.name ?? params.name,
      resourceGroup: this.resourceGroup,
      hostPoolType: (pool.hostPoolType as "Personal" | "Pooled") ?? "Pooled",
      maxSessionLimit: pool.maxSessionLimit ?? 0,
      sessionHostCount: 0,
      status: deriveHostPoolStatus(pool.validationEnvironment ?? false, 0),
      location: pool.location ?? this.location,
      personalDesktopAssignmentType: pool.personalDesktopAssignmentType,
    };
  }

  /**
   * Delete a host pool.
   *
   * DESTRUCTIVE and NOT recoverable — ARM has no soft delete for host pools, and
   * this operates on a customer's tenant. Callers must gate it behind an
   * explicit confirmation; the pool must be empty (Azure refuses otherwise
   * unless force is passed, which we never do).
   */
  private async deleteHostPoolExt(name: string): Promise<void> {
    console.log(`[API CALL] Azure AVD — deleting host pool ${name} in ${this.resourceGroup}`);
    await withRawLog(
      this.ctx,
      { method: "DELETE", path: `azure.hostPools.delete/${name}` },
      () => this.avdClient.hostPools.delete(this.resourceGroup, name)
    );
  }

  private async listAppGroupsExt(): Promise<AzureAppGroup[]> {
    console.log("[API CALL] Azure AVD — listing app groups (extension)");
    const rawGroups = await withRawLog(
      this.ctx,
      { method: "GET", path: "azure.applicationGroups.listByResourceGroup" },
      () =>
        drainIterator(
          this.avdClient.applicationGroups.listByResourceGroup(this.resourceGroup),
          AZURE_LIMITS.MAX_APPS,
          "application groups"
        )
    );

    const groups: AzureAppGroup[] = rawGroups.map((group) => ({
      id: group.id ?? "",
      name: group.name ?? "",
      hostPoolName: group.hostPoolArmPath?.split("/").pop() ?? "",
      type: (group.applicationGroupType as "Desktop" | "RemoteApp") ?? "Desktop",
      description: group.description ?? "",
    }));

    console.log(`[API CALL] Azure AVD — app groups returned ${groups.length} row(s)`);
    return groups;
  }

  /** List Compute Gallery images across all galleries in the resource group. */
  private async listGalleryImagesExt(): Promise<AzureGalleryImage[]> {
    console.log("[API CALL] Azure Compute — listing galleries");
    const galleries = await withRawLog(
      this.ctx,
      { method: "GET", path: "azure.galleries.listByResourceGroup" },
      () =>
        drainIterator(
          this.computeClient.galleries.listByResourceGroup(this.resourceGroup),
          AZURE_LIMITS.MAX_GALLERY_IMAGES,
          "galleries"
        )
    );

    const galleryNames = galleries
      .map((g) => g.name)
      .filter((n): n is string => !!n && n.length > 0);

    const perGallery = await mapWithConcurrency(
      galleryNames,
      AZURE_LIMITS.ARM_FANOUT_CONCURRENCY,
      async (galleryName) => {
        console.log(`[API CALL] Azure Compute — listing images in gallery: ${galleryName}`);
        const galleryImgs = await withRawLog(
          this.ctx,
          { method: "GET", path: `azure.galleryImages.listByGallery/${galleryName}` },
          () =>
            drainIterator(
              this.computeClient.galleryImages.listByGallery(this.resourceGroup, galleryName),
              AZURE_LIMITS.MAX_GALLERY_IMAGES,
              `images in gallery ${galleryName}`
            )
        );

        return galleryImgs.map((img): AzureGalleryImage => ({
          id: img.id ?? "",
          name: img.name ?? "",
          galleryName,
          osType: img.osType ?? "Unknown",
          osState: img.osState ?? "Unknown",
          location: img.location ?? "",
          description: img.description ?? "",
        }));
      }
    );

    const images = perGallery.flat();
    if (images.length > AZURE_LIMITS.MAX_GALLERY_IMAGES) {
      throw new Error(
        `Azure gallery images: exceeded sanity ceiling of ${AZURE_LIMITS.MAX_GALLERY_IMAGES} ` +
          `across all galleries. Refusing to return a truncated list.`
      );
    }

    console.log(`[API CALL] Azure gallery images returned ${images.length} row(s)`);
    return images;
  }
}

// ---------------------------------------------------------------------------
// Azure admin sidebar sections
// ---------------------------------------------------------------------------

const AZURE_ADMIN_SECTIONS: AdminSection[] = [
  { label: "Host Pools", href: "/dashboard/host-pools", icon: "Layers" },
  { label: "Images", href: "/dashboard/images", icon: "Image" },
];
