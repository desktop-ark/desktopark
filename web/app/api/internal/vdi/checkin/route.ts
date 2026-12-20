import { NextResponse } from "next/server";
import { authenticateInternal, resolveAgentTenant } from "@/lib/internal-auth";
import { query } from "@/lib/db";
import {
  claimNextJob,
  expireStaleJobs,
  expireZombieJobs,
  type ClaimedJob,
} from "@/lib/providers/hyperv/jobs";
import { reconcileWorkspacePools } from "@/lib/providers/hyperv/reconciler";
import { sweepLeases } from "@/lib/providers/hyperv/recycle-sweep";
import { applyHostSnapshot, type HostSnapshot } from "@/lib/providers/hyperv/snapshot";
import { VDI_CHECKIN_MAX_JOBS, VDI_MAX_DISCOVERED_CLUSTERS } from "@/lib/vdi-broker-limits";
import { linkedContexts, type WorkspaceCtx } from "@/lib/workspace-links";

// ============================================================================
// INTERNAL — POST /api/internal/vdi/checkin
//
// The on-prem agent's single coalesced heartbeat. It REPLACES the old per-tick
// reconcile + claim-job pair, halving the steady-state serverless call volume
// (the dominant always-on cost, which scales with clusters, not users):
//   - when `reconcile` is true, tops up every enabled pool's queue toward
//     min_ready (the agent throttles this to every Nth tick),
//   - then claims up to `maxJobs` due jobs (atomic SKIP-LOCKED) and returns them.
//
// Job RESULTS still come back on the separate, durable /job-result route (those
// are bursty + retried, not the always-on cost).
//
// Guarded by x-internal-secret, NOT a user session. A per-workspace agent KEY
// (lib/machine-keys.ts) derives the tenant + cluster server-side; the legacy
// global secret (our own lab agents only) still takes them from the body.
//
// Body:   { dbIdentifier, workspace, reconcile?, maxJobs? }
// Header: x-internal-secret: <VDI_INTERNAL_SECRET>
// Returns { jobs: ClaimedJob[], reconcile: PoolProvisionReport[] }
//         (jobs empty when the queue is dry; reconcile empty on non-reconcile ticks)
//
// LINKED GUESTS (lib/workspace-links.ts): if other workspaces name this one as their
// clusterHostWorkspace, the SAME check-in is replayed for each guest (snapshot,
// cluster registry, reconcile, sweeps) and the job claim round-robins across host +
// guests. The agent never knows - one agent serves the shared cluster. With no
// guests the flow is exactly the single-workspace one.
// ============================================================================

/** One pool's provisioning decision for this tick, mirrored to the agent so it can log
 *  WHY a pool did or didn't clone. Counts + reason only — no credentials, no paths. */
interface PoolProvisionReport {
  poolId: string;
  name: string;
  reason: string;
  created: number;
  ready: number;
  inflight: number;
  total: number;
  target: number;
  message: string;
}

interface WorkspaceCheckinInput {
  ts: string;
  clusterId: string | null;
  doReconcile: boolean;
  snapshot: HostSnapshot | null;
  domainClusters: string[];
}

interface WorkspaceCheckinResult {
  reconcileReport: PoolProvisionReport[];
  snapshotStatus: { accepted: false; reason: string } | null;
}

/**
 * Everything a check-in does for ONE workspace except the job claim: cluster
 * registry, discovered clusters, legacy backfill, snapshot, reconcile + sweeps.
 * Run once for the agent's own workspace and once per linked guest.
 */
async function checkinWorkspace(
  ctx: WorkspaceCtx,
  { ts, clusterId, doReconcile, snapshot, domainClusters }: WorkspaceCheckinInput
): Promise<WorkspaceCheckinResult> {
  // Per-pool provisioning decisions for THIS tick — returned to the agent so the reason
  // a pool isn't cloning shows up in the agent's own log. Empty on non-reconcile ticks.
  let reconcileReport: PoolProvisionReport[] = [];
  // Non-null only when the snapshot was REFUSED as ground truth (or failed to apply).
  // Rides back in the response so the agent logs its own check-in as degraded rather
  // than assuming the push landed.
  let snapshotStatus: { accepted: false; reason: string } | null = null;

  // 0a) Register/refresh this cluster so the pool→cluster picker + routing know it
  //     exists. Best-effort — never block the check-in on it.
  if (clusterId) {
    const nodeCount = Array.isArray(snapshot?.nodes) ? snapshot!.nodes!.length : 0;
    try {
      await query(
        `INSERT INTO hyperv_clusters (workspace, cluster_id, cluster_name, node_count, last_seen_at)
           VALUES ($1::text, $2::text, $3::text, $4::int, now())
         ON CONFLICT (workspace, cluster_id) DO UPDATE
           SET cluster_name = EXCLUDED.cluster_name, node_count = EXCLUDED.node_count, last_seen_at = now()`,
        [ctx.workspace, clusterId, clusterId, Math.trunc(nodeCount)],
        ctx.dbIdentifier
      );
    } catch (error) {
      console.error(`[API CALL] ${ts} checkin cluster register failed: ${String(error)}`);
    }
  }

  // 0b) Record every cluster the agent DISCOVERED in the AD domain (Get-Cluster
  //     -Domain), managed or not, so the UI can surface clusters that have no agent
  //     yet. Set-based (ONE jsonb param — the gateway has no array-param support),
  //     workspace-scoped, best-effort — a failure never blocks the check-in.
  if (domainClusters.length > 0) {
    try {
      await query(
        `INSERT INTO hyperv_domain_clusters (workspace, cluster_name, last_seen_at)
           SELECT $1::text, name, now()
             FROM jsonb_array_elements_text($2::jsonb) AS name
         ON CONFLICT (workspace, cluster_name) DO UPDATE SET last_seen_at = now()`,
        [ctx.workspace, JSON.stringify(domainClusters)],
        ctx.dbIdentifier
      );
      console.log(
        `[API CALL] ${ts} checkin recorded ${domainClusters.length} domain cluster(s) for workspace=${ctx.workspace}`
      );
    } catch (error) {
      console.error(`[API CALL] ${ts} checkin domain-cluster upsert failed: ${String(error)}`);
    }
  }

  // Self-heal the single-cluster transition: if this is the ONLY cluster in the
  // workspace, adopt any legacy NULL-cluster pools/desktops (rows that predate the
  // cluster_id column) so their jobs route + WAKE correctly. Only when unambiguous
  // (exactly one cluster) and only on reconcile ticks (cheap; no-op once healed).
  if (clusterId && doReconcile) {
    try {
      // ONE round-trip: count clusters + conditionally adopt legacy NULL-cluster
      // rows. Data-modifying CTEs always execute; the `(SELECT n FROM c) = 1` guard
      // makes both UPDATEs no-op unless this is the workspace's only cluster — same
      // behavior as the old 3-query version, a third of the round-trips, and it goes
      // fully dead (0 rows) the instant it's healed.
      const healed = await query<{ clusters: number; pools_healed: number; desktops_healed: number }>(
        `WITH c AS (
           SELECT COUNT(*)::int AS n FROM hyperv_clusters WHERE workspace = $1::text
         ),
         hp AS (
           UPDATE vdi_pools SET cluster_id = $2::text
            WHERE workspace = $1::text AND cluster_id IS NULL AND deleted_at IS NULL
              AND (SELECT n FROM c) = 1
           RETURNING 1
         ),
         hd AS (
           UPDATE vdi_desktops SET cluster_id = $2::text
            WHERE workspace = $1::text AND cluster_id IS NULL AND deleted_at IS NULL
              AND (SELECT n FROM c) = 1
           RETURNING 1
         )
         SELECT (SELECT n FROM c)              AS clusters,
                (SELECT COUNT(*)::int FROM hp) AS pools_healed,
                (SELECT COUNT(*)::int FROM hd) AS desktops_healed`,
        [ctx.workspace, clusterId],
        ctx.dbIdentifier
      );
      const h = healed[0];
      if (h && (h.pools_healed > 0 || h.desktops_healed > 0)) {
        console.log(
          `[API CALL] ${ts} checkin cluster backfill: adopted pools=${h.pools_healed} desktops=${h.desktops_healed} into cluster=${clusterId}`
        );
      }
    } catch (error) {
      // A duplicate-key failure here means two legacy cluster_id IS NULL desktop rows
      // share a vm_id: NULLs are DISTINCT in uq_vdi_desktops_cluster_vm, so they hide
      // from it until this backfill stamps a real cluster_id on both. It's a DATA
      // problem (dead rows from before that index existed) — soft-delete the duplicate,
      // don't code around it. Name the cause so it isn't a mystery for a month.
      console.error(
        `[API CALL] ${ts} checkin cluster backfill failed: ${String(error)} — if this is uq_vdi_desktops_cluster_vm, find the duplicates with: SELECT workspace, vm_id, count(*) FROM vdi_desktops WHERE deleted_at IS NULL AND vm_id IS NOT NULL GROUP BY 1,2 HAVING count(*) > 1;`
      );
    }
  }

  // 0b) Read half of web-first admin: store the agent's pushed host snapshot (live
  //    VM power state + heartbeat). Non-fatal — a snapshot hiccup must never stop
  //    the agent from getting its jobs.
  if (snapshot) {
    try {
      const applied = await applyHostSnapshot(ctx, snapshot, clusterId);
      // An INCOMPLETE gather is a FAILED snapshot report, not a smaller cluster. Say so
      // — in the log and back to the agent — instead of letting it pass as a quiet
      // success while the estate is only half visible.
      if (!applied.accepted) {
        snapshotStatus = { accepted: false, reason: applied.reason ?? "incomplete" };
        console.error(
          `[API CALL] ${ts} checkin snapshot REJECTED as ground truth (workspace=${ctx.workspace} cluster=${clusterId ?? "none"}): ${applied.reason ?? "incomplete"}`
        );
      }
    } catch (error) {
      snapshotStatus = { accepted: false, reason: "apply failed" };
      console.error(`[API CALL] ${ts} checkin snapshot apply failed: ${String(error)}`);
    }
  }

  // 1) Top up the queue — only when the agent asked (it throttles the decision
  //    pass to every Nth tick so it doesn't run on every single heartbeat). Scoped
  //    to THIS agent's cluster so each agent only reconciles its own pools.
  if (doReconcile) {
    // Keep the per-pool decisions instead of discarding them: they ride back in the
    // response so the AGENT logs why each pool did or didn't clone, right next to its
    // "snapshot gathered" line. Before this, a pool that declined to provision was
    // indistinguishable from a broken one unless you read the Vercel logs.
    // NOT wrapped in try/catch on purpose — a reconcile failure IS a check-in failure
    // (matches existing behavior; the sweeps below are the best-effort ones).
    reconcileReport = (await reconcileWorkspacePools(ctx, clusterId)).map((r) => ({
      poolId: r.poolId,
      name: r.poolName,
      reason: r.reason,
      created: r.created,
      ready: r.ready,
      inflight: r.inflight,
      total: r.total,
      target: r.target,
      message: r.message,
    }));
    // THE two lease endings, both read from the guest itself (see recycle-sweep.ts):
    //   - a reservation nobody ever signed into lapses back to 'available' (clean box, reused)
    //   - a desktop that WAS signed into and is now finished with is deleted and re-cloned
    //
    // Mostly a NO-OP on a cluster whose session prober isn't running — every guest rule
    // requires a fresh probe, leaving only the lease-TTL backstop. On Hyper-V (prober wired
    // out, see hyperv-remote-agent/main.go) the TTL is currently the ONLY thing that ends a
    // lease; enable its prober to get the rest.
    //
    // Clones-only + best-effort: a sweep failure must never break the check-in or the
    // claim below.
    try {
      await sweepLeases(ctx, clusterId);
    } catch (err) {
      console.error(`[API CALL] ${ts} checkin lease-sweep error (non-fatal): ${String(err)}`);
    }
    // Dead-letter interactive jobs (power/refresh) that sat unclaimed past the stale
    // window — e.g. a user kept clicking while this cluster's agent was down. Runs
    // BEFORE the claim below, so on reconnect we clear hours-old intent instead of
    // replaying it. Best-effort: never let it block the check-in / job claim.
    try {
      await expireStaleJobs(ctx, clusterId);
    } catch (err) {
      console.error(`[API CALL] ${ts} checkin expire-stale error (non-fatal): ${String(err)}`);
    }
    // Dead-letter IMMORTAL 'running' jobs (at max attempts, no result for hours) and
    // release the desktop rows they pinned in an in-flight state — those rows count
    // against the pool's concurrent-clone cap, so a few zombies stop provisioning
    // entirely. Best-effort: never let it block the check-in / job claim.
    try {
      await expireZombieJobs(ctx, clusterId);
    } catch (err) {
      console.error(`[API CALL] ${ts} checkin expire-zombie error (non-fatal): ${String(err)}`);
    }
  }

  return { reconcileReport, snapshotStatus };
}

export async function POST(req: Request) {
  const ts = new Date().toISOString();
  const authn = await authenticateInternal(req, ["agent"]);
  if (!authn.ok) return authn.response;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Tenant identity: an agent KEY dictates workspace + cluster (body must agree);
  // only the legacy global secret still takes them from the body.
  const resolved = resolveAgentTenant(authn.caller, body, "checkin");
  if (!resolved.ok) return resolved.response;
  const { dbIdentifier, workspace } = resolved.tenant;
  // The multi-cluster routing key. With an agent key it is the KEY's cluster; with
  // the global secret it is self-reported and optional, so a pre-upgrade agent (no
  // clusterId) still works (claim/reconcile fall back to workspace-wide).
  const { clusterId } = resolved.tenant;

  const doReconcile = body.reconcile === true;
  const reqMax = typeof body.maxJobs === "number" ? Math.floor(body.maxJobs) : 1;
  // 0 is a VALID ask: an agent whose execution slots are all busy still checks in to
  // ship its snapshot (and let reconcile run) without claiming a job it can't start.
  // Clamping 0 up to 1 would park that job 'running' behind the agent's semaphore.
  const maxJobs = Math.max(0, Math.min(reqMax, VDI_CHECKIN_MAX_JOBS));

  try {
    const host: WorkspaceCtx = { dbIdentifier, workspace };

    const domainClusters = Array.isArray(body.domainClusters)
      ? (body.domainClusters as unknown[])
          .filter((c): c is string => typeof c === "string" && c.trim() !== "")
          .map((c) => c.trim().slice(0, 255))
          .slice(0, VDI_MAX_DISCOVERED_CLUSTERS)
      : [];
    const snapshot =
      body.snapshot && typeof body.snapshot === "object" ? (body.snapshot as HostSnapshot) : null;
    const input: WorkspaceCheckinInput = { ts, clusterId, doReconcile, snapshot, domainClusters };

    // Host first, then each linked guest (lib/workspace-links.ts). Sequential on
    // purpose: at most VDI_MAX_GUEST_WORKSPACES extra passes, and a guest failure
    // must never take the host's check-in down with it.
    const ctxs = await linkedContexts(host);
    const hostResult = await checkinWorkspace(host, input);
    const reconcileReport: PoolProvisionReport[] = [...hostResult.reconcileReport];
    const snapshotStatus = hostResult.snapshotStatus;
    for (const guest of ctxs.slice(1)) {
      try {
        const r = await checkinWorkspace(guest, input);
        reconcileReport.push(...r.reconcileReport.map((p) => ({ ...p, name: `[guest] ${p.name}` })));
        if (r.snapshotStatus) {
          console.error(
            `[API CALL] ${ts} checkin guest=${guest.workspace} snapshot not accepted: ${r.snapshotStatus.reason}`
          );
        }
      } catch (error) {
        console.error(`[API CALL] ${ts} checkin guest=${guest.workspace} failed (host unaffected): ${String(error)}`);
      }
    }

    // 2) Claim a bounded batch of due jobs. This loops claimNextJob up to maxJobs
    //    — a SMALL constant, never table size — each call being one atomic
    //    SKIP-LOCKED UPDATE + spec resolve. The cap keeps it from being an
    //    unbounded N+1; the agent drains the remainder on its next (fast) tick.
    //    With linked guests the claim ROUND-ROBINS across host + guests (still capped
    //    at maxJobs total) so neither side starves the other; a workspace whose queue
    //    comes back dry drops out of the rotation.
    const jobs: ClaimedJob[] = [];
    let rotation = [...ctxs];
    let turn = 0;
    while (jobs.length < maxJobs && rotation.length > 0) {
      const c = rotation[turn % rotation.length];
      const job = await claimNextJob(c, clusterId);
      if (!job) {
        rotation = rotation.filter((x) => x !== c);
        continue;
      }
      jobs.push(job);
      turn++;
    }

    console.log(
      `[API CALL] ${ts} checkin workspace=${workspace} guests=${ctxs.length - 1} cluster=${clusterId ?? "-"} reconcile=${doReconcile} claimed=${jobs.length}` +
        (snapshotStatus ? ` snapshot=REJECTED(${snapshotStatus.reason})` : "") +
        (reconcileReport.length > 0
          ? ` pools=[${reconcileReport.map((p) => `${p.name}:${p.reason}${p.created > 0 ? `(+${p.created})` : ""}`).join(" ")}]`
          : "")
    );
    return NextResponse.json({
      jobs,
      reconcile: reconcileReport,
      // Present ONLY when the snapshot was refused. Jobs still flow (a degraded read
      // must never stop the write half), but the agent is told its push was not
      // accepted as truth so the failure is visible on BOTH sides of the wire.
      ...(snapshotStatus ? { snapshot: snapshotStatus } : {}),
    });
  } catch (error) {
    console.error(`[API CALL] ${ts} checkin error: ${String(error)}`);
    return NextResponse.json({ error: "Check-in failed" }, { status: 500 });
  }
}
