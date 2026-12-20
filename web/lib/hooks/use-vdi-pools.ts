"use client";

import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiGet } from "@/lib/api-client";
import type { ProvisionDecision } from "@/lib/vdi-provision-decision";
import type { MorpheusPoolConfig } from "@/lib/providers/morpheus/morpheus-config";

/** Live per-pool lifecycle counts (GET /api/pools → pool.stats). */
export interface PoolCounts {
  available: number;
  /** lifecycle 'available' regardless of power state — what the reconciler calls ready */
  ready: number;
  assigned: number;
  /** 'available'/'assigned' rows whose VM the agent no longer reports — Purge clears them */
  missing: number;
  creating: number;
  /** subset of `creating` that is stuck: in flight with NO queued/running job behind it */
  stalled: number;
  /** provisioning FAILED but the VM still exists on the host — never leased, needs a human */
  faulty: number;
  error: number;
  total: number;
}

// Mirrors PoolSummary (GET /api/pools) + PoolMember (GET /api/pools/:id/members).
export interface VdiPool {
  id: string;
  name: string;
  description: string;
  assignmentModel: "pooled" | "personal";
  goldenImageId: string | null;
  imageVersion: number;
  minReady: number;
  targetSize: number;
  vlanId: number;
  clusterId: string | null;
  vmSpec: { cpu?: number; memoryMb?: number };
  enabled: boolean;
  createdAt: string;
  /** Morpheus / HPE VM Essentials provision context (null on Hyper-V + Proxmox pools). */
  morpheusConfig: MorpheusPoolConfig | null;
  /** Domain these desktops authenticate against; "" = workgroup. Applied automatically at
   *  connect — the end user never types or sees it. */
  signInDomain: string;
  /** Client routing policy: auto (probe → direct when identity-verified, else relay),
   *  relay-only, or direct-only. Native clients only; browser sessions always relay. */
  connectMode: "auto" | "relay-only" | "direct-only";
  // Enriched by GET /api/pools for honest bulk-scale progress + the storage gate.
  stats: PoolCounts;
  storagePaused: boolean;
  storageFreeGb: number | null;
  /** WHY this pool is (or isn't) cloning — computed server-side by decideProvision. */
  provision: ProvisionDecision;
}

export interface VdiPoolMember {
  /** Windows sign-in name granted access to the pool (not the app email). */
  osUsername: string;
  createdBy: string;
  createdAt: string;
}

export const vdiPoolKeys = {
  all: ["vdiPools"] as const,
  list: () => [...vdiPoolKeys.all, "list"] as const,
  mine: () => [...vdiPoolKeys.all, "mine"] as const,
  members: (poolId: string) => [...vdiPoolKeys.all, "members", poolId] as const,
  access: () => [...vdiPoolKeys.all, "access"] as const,
};

/** One pool the current user is entitled to connect to (GET /api/pools/mine). */
export interface EntitledPool {
  id: string;
  name: string;
  description: string;
  assignmentModel: "pooled" | "personal";
  enabled: boolean;
  available: number;
}

/** What POST /api/pools/:id/lease returns after the broker assigns a desktop. */
export interface LeaseResult {
  desktopId: string;
  desktopName: string;
  assignmentModel: "pooled" | "personal";
  reused: boolean;
}

/**
 * A Windows user's appliance-authenticator state. Present only for admins —
 * the server withholds it from members (under TOFU self-enrollment, "hasn't
 * enrolled yet" is a squatting hint). Never carries the secret.
 */
export interface PoolMfaStatus {
  osUsername: string;
  /** enrolled = confirmed by a valid code; pending = QR issued, never confirmed. */
  status: "enrolled" | "pending";
  locked: boolean;
  failedAttempts: number;
  enrolledAt: string;
  lastVerifiedAt: string | null;
  enrolledVia: string | null;
}

/** One Windows user's cross-pool entitlements (GET /api/pools/access → users[]). */
export interface AccessUser {
  osUsername: string;
  pools: { poolId: string; poolName: string }[];
  /** null = never enrolled, or the caller isn't an admin (see mfaVisible). */
  mfa: PoolMfaStatus | null;
  /** Enrollment survived after entitlement was revoked — safe to clear. */
  orphanedMfa?: boolean;
}

export interface WorkspaceAccess {
  users: AccessUser[];
  /** False for non-admins: hide the authenticator column entirely. */
  mfaVisible: boolean;
}

/**
 * Workspace-wide access map for the Access tab: every entitled user, which pools
 * they can claim from, and (admins only) their authenticator status. Single
 * aggregate call — the server joins both sets itself, never per-user (no N+1).
 */
export function useWorkspaceAccess(enabled = true) {
  return useQuery({
    queryKey: vdiPoolKeys.access(),
    queryFn: () => fetchJson<WorkspaceAccess>("/api/pools/access"),
    enabled,
  });
}

/**
 * Admin authenticator reset: soft-deletes the enrollment so the user re-enrolls
 * with a NEW secret on their next lease. Use when a device is lost or an
 * enrollment looks squatted.
 */
export function useResetPoolMfa() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (username: string) =>
      postLike("/api/pools/mfa", "DELETE", { username }),
    onSuccess: () => qc.invalidateQueries({ queryKey: vdiPoolKeys.access() }),
  });
}

/**
 * Admin lockout clear: zeroes the failed-attempt counter but KEEPS the
 * enrollment, so someone who just fat-fingered their code isn't forced to
 * re-pair their authenticator.
 */
export function useUnlockPoolMfa() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (username: string) =>
      postLike("/api/pools/mfa", "PATCH", { username }),
    onSuccess: () => qc.invalidateQueries({ queryKey: vdiPoolKeys.access() }),
  });
}

// Route reads through the centralized circuit-breaking client so a failing
// endpoint can never loop-hammer the shared DB gateway (see lib/api-client.ts).
async function fetchJson<T>(url: string): Promise<T> {
  return apiGet<T>(url);
}

/** Parse {error} out of a non-2xx response so the UI shows the server message. */
async function postLike(url: string, method: "POST" | "PUT" | "PATCH" | "DELETE", body: unknown) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `API error (${res.status})`);
  }
  return res.json();
}

export function useVdiPools(enabled = true) {
  return useQuery({
    queryKey: vdiPoolKeys.list(),
    queryFn: () => fetchJson<VdiPool[]>("/api/pools"),
    enabled,
  });
}

/** The pools THIS user may connect to (end-user launcher). Entitled-only. */
export function useMyPools(enabled = true) {
  return useQuery({
    queryKey: vdiPoolKeys.mine(),
    queryFn: () => fetchJson<EntitledPool[]>("/api/pools/mine"),
    enabled,
  });
}

/**
 * Claim a desktop from a pool (the broker picks/assigns one server-side, enforcing
 * entitlement + capacity). Returns the leased desktop handle — the caller then
 * connects via the existing /connect/[desktopId] renderer. Refreshes availability
 * counts on both the user launcher and the admin list.
 *
 * osUsername is the WINDOWS sign-in name, which is the entitlement identity — unrelated to the
 * OAuth session that authenticates the call. Required since 2026-07-31: leasing spends pool
 * capacity, so it is gated on pool membership server-side, and membership is keyed on this name.
 * Sending it is not what makes it safe; the server re-checks it against vdi_pool_members.
 */
export function useLeasePool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      poolId,
      osUsername,
    }: {
      poolId: string;
      osUsername: string;
    }): Promise<LeaseResult> =>
      postLike(`/api/pools/${encodeURIComponent(poolId)}/lease`, "POST", {
        username: osUsername,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: vdiPoolKeys.mine() });
      qc.invalidateQueries({ queryKey: vdiPoolKeys.list() });
    },
  });
}

/** A cluster the agent has reported (from the hyperv_clusters registry). */
export interface ClusterInfo {
  clusterId: string;
  clusterName: string;
  nodeCount: number;
  lastSeenAt: string;
  /** Admin-set provisioning guardrails (per cluster). */
  storageFloorGb: number;
  memoryFloorMb: number; // 0 = off
}

/** Clusters available to pin a pool to (one workspace can have many). */
export function useClusters(enabled = true) {
  return useQuery({
    queryKey: ["clusters", "list"],
    queryFn: () => fetchJson<ClusterInfo[]>("/api/clusters"),
    enabled,
  });
}

/** Save a cluster's guardrail floors (admin-gated + re-validated server-side). */
export function useUpdateClusterGuardrails() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { clusterId: string; storageFloorGb?: number; memoryFloorMb?: number }) =>
      postLike("/api/clusters", "PATCH", params),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["clusters", "list"] });
    },
  });
}

/** A cluster discovered in the AD domain (Get-Cluster -Domain), managed or not. */
export interface DiscoveredCluster {
  clusterName: string;
  lastSeenAt: string;
  managed: boolean; // true ⇒ an agent has checked in for it (row in hyperv_clusters)
}

/**
 * Every failover cluster the agent found in the domain, each flagged onboarded or not.
 * Read-only onboarding view — surfaces clusters that exist but have no agent yet.
 */
export function useDiscoveredClusters(enabled = true) {
  return useQuery({
    queryKey: ["clusters", "discovered"],
    queryFn: () => fetchJson<DiscoveredCluster[]>("/api/clusters/discovered"),
    enabled,
  });
}

/** Lazy per-pool members — only fetched when a dialog passes a poolId. */
export function useVdiPoolMembers(poolId: string | null) {
  return useQuery({
    queryKey: vdiPoolKeys.members(poolId ?? ""),
    queryFn: async () => {
      const data = await fetchJson<{ members: VdiPoolMember[] }>(
        `/api/pools/${encodeURIComponent(poolId!)}/members`
      );
      return data.members;
    },
    enabled: !!poolId,
  });
}

/** Grant a WINDOWS user access to a pool (admin-gated + re-validated server-side). */
export function useAddVdiPoolMember() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { poolId: string; username: string }) =>
      postLike(
        `/api/pools/${encodeURIComponent(params.poolId)}/members`,
        "POST",
        { username: params.username }
      ),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: vdiPoolKeys.members(vars.poolId) });
      qc.invalidateQueries({ queryKey: vdiPoolKeys.access() });
    },
  });
}

/** Revoke a WINDOWS user's access to a pool (admin-gated + re-validated server-side). */
export function useRemoveVdiPoolMember() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { poolId: string; username: string }) =>
      postLike(
        `/api/pools/${encodeURIComponent(params.poolId)}/members`,
        "DELETE",
        { username: params.username }
      ),
    onSuccess: (_d, vars) => {
      qc.invalidateQueries({ queryKey: vdiPoolKeys.members(vars.poolId) });
      qc.invalidateQueries({ queryKey: vdiPoolKeys.access() });
    },
  });
}

// ---- Golden images (the create-pool image picker) ----

export interface GoldenImage {
  id: string;
  name: string;
  version: number;
  osType?: string;
  description?: string;
  baseVhdxPath?: string;
  prepStatus?: string;
  createdAt?: string;
}

export function useGoldenImages(enabled = true) {
  return useQuery({
    queryKey: ["goldenImages", "list"],
    queryFn: () => fetchJson<GoldenImage[]>("/api/golden-images"),
    enabled,
  });
}

// ---- Register golden image (POST /api/golden-images — pure DB row, no PowerShell) ----
// Points the control plane at an ALREADY-prepared, generalized .vhdx on a host.
// Mirrors ImageInputFields the server validates (lib/validation.ts:validateImageInput).

export interface RegisterImageInput {
  name: string;
  description: string;
  osType: string;
  baseVhdxPath: string;
  hostId?: string;
  sourceVmName?: string;
  cpu: number;
  memoryMb: number;
  generation: number;
  vhdSizeGb?: number;
  fslogixBaked: boolean;
  agentBaked: boolean;
}

export function useRegisterGoldenImage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: RegisterImageInput) =>
      postLike("/api/golden-images", "POST", input),
    // Refresh the image list so the create-pool picker sees it immediately.
    onSuccess: () => qc.invalidateQueries({ queryKey: ["goldenImages", "list"] }),
  });
}

/** Soft-delete a golden image. Server returns 409 if a pool still pins it. */
export function useDeleteGoldenImage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      postLike(`/api/golden-images/${encodeURIComponent(id)}`, "DELETE", {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["goldenImages", "list"] }),
  });
}

// ---- Per-cluster golden replicas (the multi-cluster clone-path resolution) ----
// A golden's VHDX must be copied onto each cluster's own CSV; these rows map the image
// to its per-cluster path so a pool on cluster 2 clones from cluster 2's copy.

export interface GoldenImageReplica {
  id: string;
  goldenImageId: string;
  clusterId: string;
  baseVhdxPath: string;
  status: string; // pending | replicating | ready | error
  notes: string;
  createdAt: string;
}

const goldenReplicaKey = (imageId: string) => ["goldenImages", "replicas", imageId] as const;

/** Lazy per-image replica list — only fetched when an imageId is passed. */
export function useGoldenReplicas(imageId: string | null) {
  return useQuery({
    queryKey: goldenReplicaKey(imageId ?? ""),
    queryFn: () =>
      fetchJson<GoldenImageReplica[]>(`/api/golden-images/${encodeURIComponent(imageId!)}/replicas`),
    enabled: !!imageId,
  });
}

export interface RegisterReplicaInput {
  clusterId: string;
  baseVhdxPath: string; // target path on the cluster's storage (the future parent)
  status?: string;
  notes?: string;
  sourcePath?: string; // present ⇒ server automates the copy (replicating → ready)
}

/** Register / re-point a cluster's replica of a golden image. */
export function useRegisterGoldenReplica() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { imageId: string; input: RegisterReplicaInput }) =>
      postLike(
        `/api/golden-images/${encodeURIComponent(params.imageId)}/replicas`,
        "POST",
        params.input
      ),
    onSuccess: (_d, vars) =>
      qc.invalidateQueries({ queryKey: goldenReplicaKey(vars.imageId) }),
  });
}

/** Soft-delete a cluster's replica of a golden image. */
export function useRemoveGoldenReplica() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { imageId: string; replicaId: string }) =>
      postLike(
        `/api/golden-images/${encodeURIComponent(params.imageId)}/replicas`,
        "DELETE",
        { replicaId: params.replicaId }
      ),
    onSuccess: (_d, vars) =>
      qc.invalidateQueries({ queryKey: goldenReplicaKey(vars.imageId) }),
  });
}

// ---- Create pool (POST /api/pools — pure DB row, no PowerShell) ----

export interface CreatePoolInput {
  name: string;
  description: string;
  assignmentModel: "pooled" | "personal";
  goldenImageId: string;
  minReady: number;
  vlanId: number;
  clusterId: string | null;
  cpu: number;
  memoryMb: number;
  // Proxmox: clone off a template (vmid+node) instead of a golden image.
  proxmoxTemplateVmid?: number;
  proxmoxNode?: string;
  proxmoxFull?: boolean;
  // Morpheus / HPE VM Essentials: provision context instead of a golden image / template.
  morpheusConfig?: MorpheusPoolConfig;
}

export function useCreateVdiPool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreatePoolInput) => postLike("/api/pools", "POST", input),
    onSuccess: () => qc.invalidateQueries({ queryKey: vdiPoolKeys.list() }),
  });
}

// ---- Update pool (PUT /api/pools/:id — mutable policy only) ----
// assignment model + golden image are intentionally NOT editable (see PUT route).

export interface UpdatePoolInput {
  name: string;
  description: string;
  minReady: number;
  cpu: number;
  memoryMb: number;
  enabled: boolean;
  /** "" = workgroup (stored as NULL). Users never type this; it ships with each lease. */
  signInDomain: string;
  /** Routing policy (auto | relay-only | direct-only). REQUIRED so every full-replace
   *  caller (edit AND scale) must echo it — an optional field here is how scaling a pool
   *  would silently reset the policy (see the signInDomain echo note in useScalePool). */
  connectMode: "auto" | "relay-only" | "direct-only";
  /** Omit to leave the scale target unchanged; set (scale dialog) to converge to it. */
  targetSize?: number;
}

export function useUpdateVdiPool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { id: string; input: UpdatePoolInput }) =>
      postLike(`/api/pools/${encodeURIComponent(params.id)}`, "PUT", params.input),
    onSuccess: () => qc.invalidateQueries({ queryKey: vdiPoolKeys.list() }),
  });
}

// ---- Scale a pool to a target size (bulk desired-state provisioning) ----
// Reuses the validated PUT with the pool's current policy + the new target_size;
// the reconciler then converges the pool's total desktops toward it, chunked +
// storage-gated. Refreshes the pool list (which carries the live progress stats).
// Bounded, self-terminating list refresh — deliberately NOT a poll loop. Scaling a
// pool creates desktop rows ASYNCHRONOUSLY (the reconciler enqueues clones on the
// agent's next check-in), so the immediate invalidate fires before the rows exist.
// A few spaced one-shot refetches surface the new "provisioning" rows without
// continuous polling — cost is O(clicks), never O(time × users), so it can't
// recreate the load that took down the DB gateway.
const SCALE_REFRESH_DELAYS_MS = [5000, 15000, 40000];
function scheduleScaleRefresh(qc: QueryClient) {
  SCALE_REFRESH_DELAYS_MS.forEach((ms) =>
    setTimeout(() => qc.invalidateQueries({ queryKey: ["desktops"] }), ms)
  );
}

export function useScalePool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { pool: VdiPool; targetSize: number }) =>
      postLike(`/api/pools/${encodeURIComponent(params.pool.id)}`, "PUT", {
        name: params.pool.name,
        description: params.pool.description,
        minReady: params.pool.minReady,
        cpu: params.pool.vmSpec.cpu ?? 2,
        memoryMb: params.pool.vmSpec.memoryMb ?? 4096,
        enabled: params.pool.enabled,
        // Echoed back UNCHANGED. PUT is a full replace, so every field this call omits is
        // cleared — scaling a pool would silently wipe its sign-in domain and break every
        // connect to it with an NLA failure. `satisfies UpdatePoolInput` is what makes that
        // a compile error rather than a discovery in production.
        signInDomain: params.pool.signInDomain ?? "",
        connectMode: params.pool.connectMode ?? "auto",
        targetSize: params.targetSize,
      } satisfies UpdatePoolInput),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: vdiPoolKeys.list() });
      qc.invalidateQueries({ queryKey: ["desktops"] });
      // Reconciler creates the rows a few seconds later — bounded refresh (not polling).
      scheduleScaleRefresh(qc);
    },
  });
}

/** Result of a pool purge (POST /api/pools/:id/purge). DB-only — no VM is ever touched. */
export interface PurgeResult {
  purgedRows: number; // rows soft-deleted — the agent reports no VM by that name
  keptWithVm: number; // rows left alone because their VM is alive on the host
  noInventory: boolean; // no trusted VM inventory for the cluster → nothing was purged
}

/**
 * Clear a pool's dead rows. DATABASE ONLY: it soft-deletes rows the agent's live inventory
 * says have no VM, and never issues a delete to the host. Rows whose VM is alive are left
 * alone (removing those would leave the VM running unmanaged while the reconciler cloned a
 * duplicate). Effect is immediate — no agent round-trip to wait for.
 */
export function usePurgePool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (poolId: string): Promise<PurgeResult> =>
      postLike(`/api/pools/${encodeURIComponent(poolId)}/purge`, "POST", {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: vdiPoolKeys.list() });
      qc.invalidateQueries({ queryKey: ["desktops"] });
      scheduleScaleRefresh(qc); // errored-with-VM deletes land async on the agent
    },
  });
}

// ---- Delete (soft-delete) a pool. Server returns 409 if a desktop is leased. ----
// Note: this does NOT delete the pool's desktops — kill them separately (the
// reconciler stops re-creating them once the pool is gone).

export function useDeleteVdiPool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (poolId: string) =>
      postLike(`/api/pools/${encodeURIComponent(poolId)}`, "DELETE", {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: vdiPoolKeys.list() }),
  });
}

// ---- Add one desktop to a pool (enqueues a clone job; agent provisions it) ----

export function useAddPoolDesktop() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (poolId: string) =>
      postLike(`/api/pools/${encodeURIComponent(poolId)}/desktops`, "POST", {}),
    // Refresh the desktop list so the new 'provisioning' row shows up.
    onSuccess: () => qc.invalidateQueries({ queryKey: ["desktops"] }),
  });
}
