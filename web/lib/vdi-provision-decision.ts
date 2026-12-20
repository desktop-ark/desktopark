// ============================================================================
// Provisioning decision — WHY a pool is (or isn't) cloning right now
//
// ONE pure function that decides how many desktops a pool should create, and
// names the reason when the answer is zero. It is the single source of truth for
// that decision, shared by:
//   - the reconciler (lib/providers/hyperv/reconciler.ts) — the real decision,
//   - GET /api/pools                                      — so the UI can show it,
//   - the agent check-in response                         — so it lands in the
//     agent log next to "snapshot gathered".
//
// Before this existed the reconciler computed a skip reason and threw it away, so
// a pool that silently declined to clone looked identical to one that was working.
// Any change to the rules belongs HERE, or the UI and the server will drift apart.
//
// Pure + client-safe on purpose: no DB, no server-only imports (limits are plain
// consts), so the dashboard can import it directly.
// ============================================================================

import {
  VDI_POOL_MAX_INFLIGHT_CLONES,
  VDI_RECONCILE_MAX_CREATE_PER_TICK,
  VDI_STORAGE_FREE_FLOOR_GB,
  VDI_MEMORY_FREE_FLOOR_MB,
} from "@/lib/vdi-broker-limits";

export type ProvisionReason =
  | "creating" // will create desktops right now
  | "no_target" // target_size is 0/unset — nothing asked for
  | "satisfied" // desired state already reached
  | "disabled" // pool.enabled = false → the reconciler skips it entirely
  | "inflight_cap" // already at the concurrent-clone chunk limit; more next tick
  | "low_storage" // least-free volume under the storage floor → paused
  | "low_memory" // least-free node RAM under the memory floor → paused
  | "stalled" // in-flight rows with no live job are holding the slots (auto-healing)
  | "missing"; // desktops the agent no longer sees are holding slots — Purge refills

export interface ProvisionInput {
  enabled: boolean;
  /** pending / cloning / specializing / joining / preparing */
  inflight: number;
  /** everything except 'deleting' — INCLUDING 'error' (failed clones hold their slot) */
  total: number;
  /** the pool's VM budget, and the ONLY number it provisions against. 0 = provisions nothing. */
  targetSize: number;
  /** least free GB the pool's cluster reported; null/undefined = unknown → no gate */
  storageFreeGb?: number | null;
  /**
   * WHICH volume that reading came from. Purely cosmetic — it never changes the decision,
   * it makes the pause actionable. "Least-free volume is 0 GB" on a cluster whose visible
   * storages were 11–69% free read as a bug in the gate; naming the volume turns the same
   * sentence into an instruction.
   */
  storageVolumeName?: string | null;
  /** per-cluster storage floor (GB); undefined → fall back to the global default constant */
  storageFloorGb?: number | null;
  /** least free RAM (MB) the pool's cluster reported across its nodes; null/undefined = unknown → no gate */
  memoryFreeMb?: number | null;
  /** per-cluster memory floor (MB); 0/undefined = OFF (opt-in guard) */
  memoryFloorMb?: number | null;
  /**
   * Subset of `inflight` that is ORPHANED — in-flight past the stall grace with no
   * queued/running job behind it. NEVER changes how many desktops we create (those
   * rows still legitimately hold their slot); it only changes the REASON we report, so
   * a pool one desktop short stops claiming "Target met" while a dead row hogs the slot.
   */
  stalled?: number;
  /**
   * Settled desktops ('available'/'assigned') the agent's inventory no longer names. Like
   * `stalled` it NEVER changes how many we create — those rows keep their slot so a fresh
   * clone (marked available before the next inventory lists it) is never re-cloned. It
   * only changes the REASON, so a pool of ghosts stops reporting "Target met".
   */
  missing?: number;
}

export interface ProvisionDecision {
  /** desktops to materialize on this tick */
  toCreate: number;
  reason: ProvisionReason;
  /** desired-state gap before the caps were applied (how much is still wanted) */
  need: number;
  /** admin-facing one-liner — safe to log and to render */
  message: string;
}

/** Coerce to a finite integer — the DB gateway can hand back strings/nulls, and a
 *  NaN sneaking into the Math.min below would silently zero out provisioning. */
function int(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/** Volume free-space arrives as a raw float from the Proxmox agent (69.09923…) — one
 *  decimal is all an admin-facing sentence needs. */
function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/**
 * Decide whether to clone, and if not, why not. Gate ORDER is significant and
 * mirrors the reconciler exactly: disabled → storage → desired-state → capacity →
 * in-flight chunk → per-tick cap.
 */
export function decideProvision(input: ProvisionInput): ProvisionDecision {
  const inflight = int(input.inflight);
  const total = int(input.total);
  const targetSize = int(input.targetSize);

  if (!input.enabled) {
    return {
      toCreate: 0,
      need: 0,
      reason: "disabled",
      message: "Pool is disabled — enable it to provision desktops.",
    };
  }

  // Storage floor first: a low volume pauses creation entirely. null = no snapshot
  // yet → unknown → never block on it. Per-cluster floor overrides the global default.
  const storageFloor = typeof input.storageFloorGb === "number" ? input.storageFloorGb : VDI_STORAGE_FREE_FLOOR_GB;
  const freeGb = input.storageFreeGb;
  if (typeof freeGb === "number" && freeGb < storageFloor) {
    const vol = input.storageVolumeName ? ` (${input.storageVolumeName})` : "";
    return {
      toCreate: 0,
      need: 0,
      reason: "low_storage",
      message: `Paused — least-free volume${vol} is ${round1(freeGb)} GB, under the ${storageFloor} GB floor. Free space and it resumes automatically.`,
    };
  }

  // Memory floor: a low-RAM node pauses creation the same way. OPT-IN — only gates when the
  // cluster's floor is > 0 AND we actually have a RAM reading (null = no snapshot yet → no gate).
  const memoryFloor = typeof input.memoryFloorMb === "number" ? input.memoryFloorMb : VDI_MEMORY_FREE_FLOOR_MB;
  const freeMb = input.memoryFreeMb;
  if (memoryFloor > 0 && typeof freeMb === "number" && freeMb < memoryFloor) {
    return {
      toCreate: 0,
      need: 0,
      reason: "low_memory",
      message: `Paused — least-free node RAM is ${freeMb} MB, under the ${memoryFloor} MB floor. Free RAM (or power off idle desktops) and it resumes automatically.`,
    };
  }

  // Occupancy is simply the pool's own rows. There is nothing else to add: a desktop row
  // IS the pool's claim on a slot, and every row that isn't 'deleting' counts.
  const occupancy = total;

  // ── THE RULE ────────────────────────────────────────────────────────────────
  // Below target, clone the difference. At or above it, do nothing. That is all.
  //
  // target_size is the ONE number a pool is measured against. There is no second
  // ceiling: max_size was retired 2026-07-28 because two numbers meant two answers —
  // a pool could be under one and over the other, and every call site had to pick.
  // A pool that wants more desktops raises its target; nothing else grants a slot.
  const need = Math.max(targetSize - occupancy, 0);
  const inflightBudget = VDI_POOL_MAX_INFLIGHT_CLONES - inflight;
  const toCreate = Math.max(
    0,
    Math.min(need, inflightBudget, VDI_RECONCILE_MAX_CREATE_PER_TICK)
  );

  if (toCreate > 0) {
    const remaining = need - toCreate;
    return {
      toCreate,
      need,
      reason: "creating",
      message:
        `Creating ${toCreate} desktop${toCreate === 1 ? "" : "s"} now (${occupancy} of ${targetSize})` +
        (remaining > 0 ? ` — ${remaining} more follow as these finish.` : "."),
    };
  }

  // Nothing to create — but if dead in-flight rows are what's filling the target, say
  // THAT instead of "satisfied". This is the case that burned us: a pool sitting at
  // 1 ready + 1 phantom "creating" reported "Target met" indefinitely, so the missing
  // desktop looked like a decision, not a fault. Checked before the satisfied/capacity
  // branches because a stalled row is the CAUSE of both.
  const stalled = int(input.stalled);
  if (stalled > 0) {
    return {
      toCreate: 0,
      need,
      reason: "stalled",
      // Says what the server will ACTUALLY do. The three outcomes below are the three
      // code paths — no job → re-armed by the reconciler; job finished + VM present →
      // adopted from the snapshot; job finished + VM absent → retired. An earlier
      // version promised "re-armed automatically" for all of them, which was a lie for
      // the commonest case and left admins waiting on a fix that was never coming.
      message: `${stalled} desktop${stalled === 1 ? " is" : "s are"} stuck mid-provision with no active job — ${stalled === 1 ? "it is" : "they are"} holding ${stalled === 1 ? "a slot" : "slots"} against the target. The next reconcile check-in resolves ${stalled === 1 ? "it" : "them"} against the live host inventory: re-armed if the clone job went missing, adopted if the VM exists, retired if it never appeared. Still stuck after a check-in? Purge the pool's stuck desktops.`,
    };
  }

  // Same idea for settled desktops the agent can't see: they fill the target while
  // giving users nothing. Purge soft-deletes them (only rows with no VM), then the
  // next reconcile refills the slots.
  const missing = int(input.missing);
  if (missing > 0 && targetSize > 0) {
    return {
      toCreate: 0,
      need,
      reason: "missing",
      message: `${missing} desktop${missing === 1 ? " is" : "s are"} no longer on the cluster (the agent doesn't report ${missing === 1 ? "its VM" : "their VMs"}) but still ${missing === 1 ? "holds a slot" : "hold slots"} against the target. Purge the pool to clear ${missing === 1 ? "it" : "them"} — replacements clone automatically.`,
    };
  }

  if (need <= 0) {
    // The distinction that matters most in practice: "target reached" vs
    // "you never set a target". Both used to log as a bare 'satisfied'.
    if (targetSize <= 0) {
      return {
        toCreate: 0,
        need,
        reason: "no_target",
        message: `No scale target set (target = 0) — this pool provisions nothing. Set a target with Scale pool.`,
      };
    }
    return {
      toCreate: 0,
      need,
      reason: "satisfied",
      message: `Target met — ${occupancy} desktop${occupancy === 1 ? "" : "s"} against a target of ${targetSize}. Raise the target to add more.`,
    };
  }
  if (inflightBudget <= 0) {
    return {
      toCreate: 0,
      need,
      reason: "inflight_cap",
      message: `${inflight} clone${inflight === 1 ? "" : "s"} already in flight (cap ${VDI_POOL_MAX_INFLIGHT_CLONES}) — ${need} more start as these finish.`,
    };
  }
  // Unreachable given the branches above; keep it honest rather than silent.
  return {
    toCreate: 0,
    need,
    reason: "satisfied",
    message: `Wants ${need} more but created none this tick — check the per-tick clone caps.`,
  };
}

/** Short label for a badge / compact UI (the message is the full sentence). */
export function provisionLabel(reason: ProvisionReason): string {
  switch (reason) {
    case "creating":
      return "Cloning";
    case "no_target":
      return "No target set";
    case "satisfied":
      return "Target met";
    case "disabled":
      return "Pool disabled";
    case "inflight_cap":
      return "Clone limit reached";
    case "low_storage":
      return "Paused — low storage";
    case "low_memory":
      return "Paused — low memory";
    case "stalled":
      return "Stuck — no active job";
    case "missing":
      return "Missing — purge to refill";
  }
}

/** True when the reason is something an admin probably needs to act on. */
export function provisionNeedsAttention(reason: ProvisionReason): boolean {
  return (
    reason === "disabled" ||
    reason === "low_storage" ||
    reason === "low_memory" ||
    reason === "stalled" ||
    reason === "missing"
  );
}
