/**
 * Linked (guest) workspaces — SERVER-SIDE ONLY.
 *
 * A GUEST workspace has no agent of its own. It shares the HOST workspace's agent
 * and cluster (e.g. a department workspace riding the IT workspace's agent), so we
 * don't run a second identical agent against the same hosts.
 *
 *   workspaces.settings.clusterHostWorkspace = '<host slug>'          (on the GUEST)
 *   workspaces.settings.clusterGuestWorkspaces = ['<guest slug>', ...] (on the HOST)
 *
 * TWO-SIDED: a link is live only when BOTH rows name each other, and both keys are
 * set by SQL only (the settings APIs whitelist user-editable keys). So no tenant can
 * attach itself to someone else's agent even if one key were ever writable. Effects:
 *   - every host check-in also stores the snapshot, reconciles pools and claims
 *     jobs for each guest (app/api/internal/vdi/checkin)
 *   - job results / session probes the agent reports "as the host" are routed to
 *     the workspace that actually owns the job / desktop
 *   - a guest is CLUSTER-ISOLATED: /api/cluster only shows VMs its own pools own,
 *     never the host's VMs that share the cluster
 *
 * Lookups are cached per serverless instance (VDI_GUEST_LINK_CACHE_MS) because the
 * host→guests read runs on every agent check-in. That's a perf cache, not a
 * security control — a stale entry only delays a link change by ≤60s.
 */
import { query, systemQuery, systemQueryOne } from "@/lib/db";
import { VDI_GUEST_LINK_CACHE_MS, VDI_MAX_GUEST_WORKSPACES } from "@/lib/vdi-broker-limits";

export interface WorkspaceCtx {
  dbIdentifier: string;
  workspace: string;
}

const guestCache = new Map<string, { at: number; guests: string[] }>();
const hostCache = new Map<string, { at: number; host: string | null }>();

function fresh(at: number): boolean {
  return Date.now() - at < VDI_GUEST_LINK_CACHE_MS;
}

/**
 * Guest workspace slugs linked to `host` (same tenant DB only). Empty for every
 * workspace that isn't a host — the normal case.
 */
export async function getGuestWorkspaces(host: WorkspaceCtx): Promise<string[]> {
  const key = `${host.dbIdentifier}|${host.workspace}`;
  const hit = guestCache.get(key);
  if (hit && fresh(hit.at)) return hit.guests;

  // Guest names the host AND the host lists the guest (two-sided consent).
  const rows = await systemQuery<{ slug: string }>(
    `SELECT g.slug FROM workspaces g
       JOIN workspaces h ON h.slug = $1::text AND h.db_identifier = $2::text
      WHERE g.settings->>'clusterHostWorkspace' = $1::text
        AND g.db_identifier = $2::text
        AND g.slug <> $1::text
        AND COALESCE(h.settings->'clusterGuestWorkspaces', '[]'::jsonb) ? g.slug
      ORDER BY g.created_at ASC
      LIMIT $3::int`,
    [host.workspace, host.dbIdentifier, VDI_MAX_GUEST_WORKSPACES]
  );
  const guests = rows.map((r) => r.slug);
  console.log(
    `[API CALL] ${new Date().toISOString()} getGuestWorkspaces host=${host.workspace} rows=${guests.length}`
  );
  guestCache.set(key, { at: Date.now(), guests });
  return guests;
}

/** Host + its guests as contexts, host FIRST. */
export async function linkedContexts(host: WorkspaceCtx): Promise<WorkspaceCtx[]> {
  const guests = await getGuestWorkspaces(host);
  return [host, ...guests.map((workspace) => ({ dbIdentifier: host.dbIdentifier, workspace }))];
}

/**
 * Host slug `workspaceSlug` rides (settings.clusterHostWorkspace), or null when it
 * isn't a guest. ONE-sided read — callers that need a LIVE link must also check the
 * host lists this guest (getGuestWorkspaces).
 */
export async function getClusterHostWorkspace(workspaceSlug: string): Promise<string | null> {
  const hit = hostCache.get(workspaceSlug);
  if (hit && fresh(hit.at)) return hit.host;
  const row = await systemQueryOne<{ host: string | null }>(
    `SELECT settings->>'clusterHostWorkspace' AS host
       FROM workspaces WHERE slug = $1::text LIMIT 1`,
    [workspaceSlug]
  );
  const host = row?.host ? String(row.host) : null;
  console.log(
    `[API CALL] ${new Date().toISOString()} getClusterHostWorkspace ws=${workspaceSlug} rows=${row ? 1 : 0} host=${host ?? "none"}`
  );
  hostCache.set(workspaceSlug, { at: Date.now(), host });
  return host;
}

/** True when `workspaceSlug` is a guest (rides another workspace's cluster). */
export async function isClusterIsolatedWorkspace(workspaceSlug: string): Promise<boolean> {
  return (await getClusterHostWorkspace(workspaceSlug)) !== null;
}

/**
 * Which linked workspace owns `jobId`? The agent always reports as the host, so a
 * guest's job result must be routed back to the guest. Returns null if the job
 * belongs to none of them (never guesses).
 */
export async function resolveJobOwner(host: WorkspaceCtx, jobId: string): Promise<WorkspaceCtx | null> {
  const ctxs = await linkedContexts(host);
  if (ctxs.length === 1) return host; // no guests: byte-for-byte the old behavior
  const rows = await query<{ workspace: string }>(
    `SELECT workspace FROM vdi_provisioning_jobs
      WHERE id = $1::uuid
        AND workspace IN (SELECT jsonb_array_elements_text($2::jsonb))
      LIMIT 1`,
    [jobId, JSON.stringify(ctxs.map((c) => c.workspace))],
    host.dbIdentifier
  );
  console.log(
    `[API CALL] ${new Date().toISOString()} resolveJobOwner job=${jobId} rows=${rows.length} owner=${rows[0]?.workspace ?? "none"}`
  );
  if (!rows[0]) return null;
  return { dbIdentifier: host.dbIdentifier, workspace: rows[0].workspace };
}
