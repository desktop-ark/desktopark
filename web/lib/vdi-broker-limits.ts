// ============================================================================
// VDI connection-broker limits — single source of tunable limits for the broker
//
// Limits live in one reviewable place per concern (mirrors
// lib/tunnel-limits.ts). The broker engine (lib/providers/hyperv/broker.ts)
// reads these; never hard-code a limit inline.
// ============================================================================

// Input-shape bounds live in lib/validation.ts. Imported here so the runtime caps that
// MUST track them (see VDI_CHECKIN_MAX_POOLS) are derived, not copied.
import { VDI_POOL_LIMITS } from "@/lib/validation";

/**
 * Pooled-mode lease TTL, in minutes — the hard ceiling on how long one reservation can last.
 * personal (1:1) desktops never expire; their lease_expires_at stays NULL.
 *
 * A BACKSTOP, not the mechanism. Normal lease endings come from the guest: signed in and then
 * gone/idle past the resume window → the desktop is deleted and re-cloned. This TTL exists for
 * when the guest tells us nothing at all — a dead prober, a wedged QGA, a Hyper-V cluster with
 * no prober — where it becomes the ONLY thing that ever ends a lease.
 *
 * The two outcomes at TTL are NOT the same, and login_confirmed_at picks between them:
 *   never signed in → return to 'available' (the box is untouched, so reuse it)
 *   signed in       → DELETE and re-clone (someone's session is on it; never hand that on)
 *
 * Keep >= VDI_IDLE_RECYCLE_MINUTES so the TTL never cuts a lease the resume window still
 * considers live.
 */
export const VDI_LEASE_TTL_MINUTES = 1440; // 24h — matches the resume window

/**
 * Hard cap on how many desktops a single user may hold leased at once across
 * all pools in the workspace. Backstop so one user can't drain a pool by
 * repeatedly connecting from many distinct clients.
 */
export const VDI_MAX_DESKTOPS_PER_USER = 3;

// REMOVED: VDI_MAX_POOL_DESKTOPS (was 2000). It was imported NOWHERE — a dead constant
// that read like a guarantee the lease/list paths never actually had. A limit nothing
// enforces is worse than no limit: it makes the next reader stop looking. If those paths
// ever need bounding, add it back AND wire it.

/**
 * Max members (entitled users) a single pool may have / a list op will return.
 * Bounds the members query and the admin add-member loop.
 */
export const VDI_MAX_POOL_MEMBERS = 1000;

/**
 * Max (user, pool) entitlement rows the workspace-wide Access view will scan /
 * return in one query. Bounds the aggregate join behind GET /api/pools/access so
 * the Access tab can never pull an unbounded set as pools/members grow.
 */
export const VDI_MAX_ACCESS_ROWS = 5000;

/**
 * When true, releasing a POOLED desktop marks it 'recycling' (reset to the
 * golden image before it can be re-leased) instead of returning it straight to
 * 'available'. Resetting requires the Phase-2 async reconciler to actually
 * perform the wipe, so this stays OFF until that ships — otherwise a released
 * desktop would be stranded in 'recycling' forever with nothing to advance it.
 */
export const VDI_RECYCLE_POOLED_ON_RELEASE = false;

// ---------------------------------------------------------------------------
// Reconciler (Layer 3) — desired-state warming
// ---------------------------------------------------------------------------

/**
 * Safety cap on how many 'pending' desktops a single reconcile tick will
 * materialize. Stops one tick from enqueuing an entire pool's target at once;
 * the next tick continues toward min_ready. Bounds the batch insert + the
 * number of clone jobs handed to the Go executor per run.
 */
export const VDI_RECONCILE_MAX_CREATE_PER_TICK = 50;

/**
 * Max clones IN FLIGHT per pool at once (pending/cloning/specializing/joining/
 * preparing). This is the real "chunk size" for bulk scale-up: the reconciler
 * only tops up to this many concurrent clones, so a target of 200 drains a few
 * at a time as earlier ones finish — never a 200-clone stampede that fills the
 * CSV and pause-criticals the host. Keep it modest; each clone is disk + boot IO.
 */
export const VDI_POOL_MAX_INFLIGHT_CLONES = 4;

// REMOVED 2026-07-28: VDI_RECYCLE_SWEEP_MAX_PER_TICK — it bounded the reservation sweep
// that recycled boxes from relay-reported 'reserved' sessions. That sweep is gone (the relay
// only ever saw remote users, so it decided lifecycle for some users and not others); the one
// remaining sweep is bounded by VDI_GROUND_TRUTH_RECLAIM_MAX_PER_TICK below.

// ---------------------------------------------------------------------------
// GUEST TRUTH — the ONE authority on whether a desktop is in use.
//
// There are exactly two inputs to desktop occupancy, and only one of them decides:
//
//   1. The CLIENT disconnect signal (Disconnect button / RDP exit / relay close). A HINT.
//      It is fast and usually right, but it fails in every interesting way — dropped
//      network, killed client, relay restart, laptop lid — so nothing may depend on it.
//   2. The GUEST PROBE (`quser` inside the VM: who is signed in, what state, how long idle).
//      The AUTHORITY. Every recycle/lease decision below reads this and nothing else.
//
// This replaced a model where the RELAY's close callback drove a 'reserved' state machine
// with its own grace clock. That made a remote user (through the DMZ relay) and a LAN user
// (direct, no relay) follow different lifecycle logic for the identical action of closing a
// window — and gave the LAN user no lifecycle at all. Network path is not a property of a
// session; who is signed in and for how long is. One rule, both paths, both hypervisors.
// ---------------------------------------------------------------------------

/**
 * ACTIVATION WINDOW (minutes) — how long a lease may sit without the guest ever showing a
 * signed-in session before the reservation lapses and the desktop returns to the pool.
 *
 * This is the "did they actually get in?" clock. The lease is a reservation, like a held DHCP
 * address: it stops anyone else taking the box while the user connects, and it has to expire on
 * its own if they never arrive — a client that crashed, a user who changed their mind, a logon
 * that failed. Otherwise one abandoned click removes a desktop from the pool for a full day.
 *
 * The box goes back to 'available', NOT to deletion: nobody signed in, so it is still pristine
 * (that is exactly what login_confirmed_at IS NULL means). Destroying it would spend a whole
 * clone cycle — storage, a clone slot, specialize, domain join — rebuilding something identical
 * to what we already had.
 *
 * Must comfortably exceed lease → actual login: boot/warm-up, the RDP handshake, the user
 * typing credentials, and a slow first-logon profile load. 10 minutes is generous for all of it.
 * It is only a floor on the WAIT, never a deadline the user can miss by being slow — once they
 * are in, login_confirmed_at is stamped and this clock stops mattering.
 */
export const VDI_LEASE_ACTIVATION_MINUTES = 10;

/**
 * Idle minutes before a pooled desktop with a signed-in session is recycled — the RESUME
 * window. Applies to ANY session state, Active and Disc alike (see below).
 *
 * Reconnect (or just touch the keyboard) inside this window and you keep the box and your
 * work; miss it and the VM is torn down and re-cloned, so the next user gets a clean desktop.
 * FILES are safe on the profile server — only OPEN APPS are lost.
 *
 * MEASURED FROM quser's IDLE TIME, inside the guest. On a `Disc` session that is
 * time-since-disconnect; on an `Active` session it is time-since-last-input. Either way it is
 * measured from when the human actually stopped, not from when some client happened to tell
 * us — which is what let this replace the relay's reservation clock.
 *
 * WHY STATE IS NOT ALSO CHECKED (changed 2026-07-30). The rule used to require 'Disc'. But
 * 'Active' only means a session is attached to a display, not that anyone is there — a
 * console/noVNC login left signed in reports Active indefinitely. Since the broker's presence
 * veto refuses to lease any box with a logged-on user, an Active-but-abandoned box could
 * neither be leased nor recycled: stranded capacity, with a hand-delete as the only exit.
 * Idle time already answers "has anyone touched this?" for both states.
 *
 * THE TRADE THIS BUYS, AND WHY THIS NUMBER IS THE ONLY LEVER. An attached session that is
 * merely input-idle is now recyclable, so an RDP window left open on a long render or a wall
 * dashboard will be destroyed at this threshold. That risk scales ENTIRELY with this value —
 * there is no state check left to save such a box. Do not shorten it casually.
 *
 * NOTE: 24h does NOT span a weekend (Fri evening → Mon morning ≈ 64h). Set 4320 (72h) if
 * resume-after-weekend matters. TUNE PER ENVIRONMENT.
 */
export const VDI_IDLE_RECYCLE_MINUTES = 1440; // 24h

/**
 * How fresh (minutes) a guest probe must be to be trusted by the lease sweeps. Older than this
 * and we treat the desktop as unknown: the lease is neither activated, released, nor recycled on
 * it. Stops us acting on data from before the agent went down.
 *
 * This is what makes a DEAD PROBER safe rather than catastrophic. Every sweep rule below demands
 * a fresh probe, so if the prober stops (agent down, QGA wedged, Hyper-V where it never ran) the
 * sweeps simply do nothing and leases stand until their TTL. The alternative — treating "no
 * data" as "nobody signed in" — would release every active user's desktop ten minutes into
 * their work day.
 *
 * MUST EXCEED A FULL PROBE ROTATION, or everything downstream silently stops:
 *
 *     rotation = ceil(desktops_per_cluster / SessionProbeBatchMax) * SessionProbeIntervalSecs
 *
 * With the agent's current settings (batch 25, cadence 5 min) that is 5 min per 25 desktops.
 * At 60 min this covers ~300 desktops per cluster.
 *
 * This was 10 minutes, which covered only ~50. Past that every probe would have been stale
 * before the sweep looked at it, and the failure is INVISIBLE — no error, no log, the sweep
 * just returns 0 forever and the lease veto stops blocking. Getting this wrong doesn't break
 * loudly; it quietly turns the safety off. If you grow past ~300 desktops on one cluster,
 * raise the agent's batch size or cadence, not just this number.
 */
export const VDI_GROUND_TRUTH_FRESH_MINUTES = 60;

/**
 * Max desktops a single lease sweep will act on per tick (each of release + recycle). Bounds the
 * set-based flip (never table size); the rest drain on the next check-in.
 */
export const VDI_GROUND_TRUTH_RECLAIM_MAX_PER_TICK = 20;

/**
 * REMOVED 2026-07-31: VDI_PRESENCE_BLOCKS_LEASE — the "ground-truth occupancy veto", which
 * refused to lease any desktop the guest reported someone was signed into, regardless of
 * whether we had ever leased it to them.
 *
 * It was a patch for a hole that no longer exists. Occupancy is THE LEASE now: one user picks a
 * pool, one desktop is reserved for them, and a desktop that has been USED is destroyed rather
 * than returned to the pool (see login_confirmed_at). A box in 'available' is therefore clean by
 * construction, and there is nothing for a veto to protect against.
 *
 * What the veto actually caught was out-of-band access — a direct-to-IP connect or a Proxmox
 * console login, neither of which goes through the broker. Those are DELIBERATELY outside this
 * system (admin paths). The cost of keeping the veto for them was high and paid by everyone: a
 * desktop with any signed-in session became unleasable, so one admin console login left open
 * silently removed a desktop from the pool with no path back except a hand-delete.
 *
 * The trade, stated plainly: if someone signs in out-of-band to a desktop the broker considers
 * available, the broker can still lease that desktop to somebody else. That is accepted — it is
 * the price of not letting an admin's stray login strand pool capacity.
 */

/**
 * Free-space floor (GB). If the LEAST-free storage volume the agent reported (see
 * hyperv_cluster_state.volumes) is below this, the reconciler PAUSES creation for
 * every pool and flags them 'low_storage' — the guard that stops a bulk scale-up
 * from ever refilling a CSV to 0%. The agent enforces the same floor at clone time
 * as the authoritative backstop. Tune per environment; never hard-code inline.
 */
// Set to 1 GB, deliberately LOW. This gate still takes the MIN free across ALL storages
// — including per-node boot disks (local@PVEnn) and small shared volumes a VDI clone
// never touches — which is exactly why it was switched off entirely: at a realistic
// floor it paused every pool because of a volume the clone would never write to. At
// 1 GB it can only fire on a volume that is genuinely out of space, so it catches the
// catastrophic case without becoming an outage of its own.
//
// Both executors also enforce their OWN floor at clone time, against the clone's ACTUAL
// target — the authoritative check: Hyper-V WorkerMinFreeGB, Proxmox CloneMinFreeGB.
// The proper fix here is the same thing: gate on the target storage, not the minimum.
export const VDI_STORAGE_FREE_FLOOR_GB = 1;

// Default free-RAM floor (MB) for the per-cluster memory guardrail. 0 = OFF, so the guard is
// strictly opt-in per cluster (set it in the cluster's settings) — a default > 0 could
// surprise-pause an estate that was provisioning fine. When a cluster sets its own
// memory_free_floor_mb > 0, the reconciler pauses new clones while the least-free node's RAM is
// under it (auto-resumes when RAM frees). Analog of VDI_STORAGE_FREE_FLOOR_GB.
export const VDI_MEMORY_FREE_FLOOR_MB = 0;

// Sane bounds for the admin-editable per-cluster floors (validated server-side on save).
export const VDI_STORAGE_FLOOR_MAX_GB = 100_000; // 100 TB — generous ceiling, just bounds input
export const VDI_MEMORY_FLOOR_MAX_MB = 8_000_000; // ~8 TB RAM — generous ceiling

// ---------------------------------------------------------------------------
// VM naming — a short, FRIENDLY LABEL. Not an identity, and not admin-editable.
//
// Identity is the hypervisor's own handle: the GUID on Hyper-V, vmid + name on Proxmox
// (where vmid is a small recycled integer, so it needs the pair). The name exists to be
// readable in a list. Anything that JOINS on it is a bug — see reconciler.ts.
//
// 5 chars is plenty for a label. It is deliberately NOT sized for uniqueness, because
// uniqueness is not its job; the DB unique index (uq_vdi_desktops_ws_name) keeps the
// list unambiguous and a rare retry costs nothing.
// ---------------------------------------------------------------------------
/**
 * Desktops page auto-refresh period (ms). ONE page-level timer (useAutoRefresh) re-pulls
 * the desktop list, cluster snapshot and pool cards — the same three reads as the Refresh
 * button. It also refreshes once on mount (tab switch) and when the browser tab becomes
 * visible, so the period only governs an idle, open page. Skipped while hidden. 0 = off.
 * 20s ~ the agent's 30s busy report cadence; faster shows nothing new.
 */
export const VDI_DASHBOARD_AUTO_REFRESH_MS = 20_000;

export const VDI_VM_NAME_PREFIX = "ARK-";
export const VDI_VM_NAME_CODE_LENGTH = 5; // → ARK-K7M2Q (9 chars, well inside NetBIOS 15)

/**
 * POSIX regex (for Postgres `~`) matching ONLY a name this system generated — the fixed
 * convention above, anchored, exact length. Derived from the two constants so it cannot drift
 * away from `newVmName()` in reconciler.ts.
 *
 * WHAT IT GUARDS. Two things that touch a guest we did not create, and must not:
 *
 *   1. THE RECYCLE SWEEP (recycle-sweep.ts) — an automatic, irreversible destroy. Provenance
 *      (`pool_id IS NOT NULL`) is the primary gate and the agent re-verifies the live VM's name
 *      before destroying, so this is a THIRD, independent layer. It catches the one case the
 *      other two cannot: a vdi_desktops row that legitimately belongs to a pool but whose
 *      vm_name is NOT ours — an imported/hand-inserted VM, or a row repointed by a bad stamp.
 *      Clusters host customer infrastructure (DCs, CAs, golden-image masters, the Proxmox nodes themselves);
 *      "the pool row said so" is not enough justification to delete one of those.
 *   2. THE SESSION PROBER's work list (sessions.ts pickStaleSessions) — we run `quser` INSIDE
 *      the guest. Nobody's domain controller should be getting exec'd on because a stray row
 *      pointed at it, and we do not care who is signed into a VM we don't manage.
 *
 * SHAPE, NOT ALPHABET: [0-9A-Z] rather than the generator's I/L/O-less alphabet. Both exclude
 * every infra name in the estate (PVE02, WIN11-MASTER, DC01…), and the looser class means a future
 * tweak to VM_NAME_ALPHABET cannot silently stop recycling.
 *
 * IF YOU CHANGE VDI_VM_NAME_PREFIX: every desktop cloned under the OLD prefix stops matching.
 * The sweep LOGS each row it refuses on this guard for exactly that reason — it must fail loud,
 * because failing quiet here strands capacity invisibly (the bug we just spent a day on).
 */
export const VDI_MANAGED_VM_NAME_REGEX = `^${VDI_VM_NAME_PREFIX}[0-9A-Z]{${VDI_VM_NAME_CODE_LENGTH}}$`;

// ---------------------------------------------------------------------------
// Agent check-in (coalesced reconcile + claim heartbeat)
// ---------------------------------------------------------------------------

/**
 * Max jobs a single agent check-in will hand back (batch drain). Bounds the
 * claim loop so one heartbeat can't pull an unbounded number of jobs; the agent
 * keeps its fast cadence while work remains, so the rest drain on the next tick.
 */
export const VDI_CHECKIN_MAX_JOBS = 5;

/**
 * Max enabled pools a single check-in reconcile pass will top up. Caps the per-pool
 * reconcile loop (bounded by pool count, never table size).
 *
 * DERIVED, never a standalone number: the reconcile query orders by id, so any pool
 * beyond this cap would not be reconciled LATE — it would never be reconciled at all,
 * silently sitting at its old size forever. Pinning it to the maximum number of pools
 * that can exist makes that starvation structurally impossible, and keeps the two from
 * drifting apart the day someone raises the pool cap alone.
 */
export const VDI_CHECKIN_MAX_POOLS = VDI_POOL_LIMITS.maxPoolsPerWorkspace;

/**
 * Visibility timeout (minutes). A job an agent claimed ('running') but never
 * reported back within this window is treated as ABANDONED (the agent crashed or
 * hung) and becomes re-claimable. MUST exceed the longest real job, or a job that is
 * still working gets STOLEN and re-executed while the first attempt runs on.
 *
 * Was 15, on the assumption that "a clone + domain-join + boot wait is ~3-5 min". That
 * is a Hyper-V number. VDI_JOB_ZOMBIE_MINUTES below documents the real ceiling: the
 * Proxmox two-pass specialize (QGA wait → rename → reboot → join → reboot) can run
 * ~25 min. So every domain-joined Proxmox clone became re-claimable ~10 min BEFORE it
 * could finish, and the second attempt cloned a second VM — one desktop row, two VMs.
 * The old orphan-reap sweep used to quietly destroy the duplicate, which is exactly how
 * a bug like this hides for months.
 *
 * 40 = the slowest known create (~25 min) plus real headroom. Raise it if a provider
 * ever gets slower; never lower it below the slowest create.
 */
export const VDI_JOB_VISIBILITY_TIMEOUT_MINUTES = 40;

/**
 * Dead-letter window (minutes) for INTERACTIVE jobs. A power/refresh_state job that
 * has sat 'queued' (never claimed) longer than this is EXPIRED — moved to a terminal
 * 'expired' state so a returning agent never replays stale intent (the "agent was down,
 * user kept clicking, then 40 stale starts fire on reconnect" case). ONLY power +
 * refresh jobs are reaped — create/delete are owned by the reconciler/purge and are
 * idempotent, so expiring them would strand a desktop row (see expireStaleJobs).
 * Keep comfortably above the visibility timeout + a slow idle check-in cadence.
 */
export const VDI_JOB_STALE_MINUTES = 20;

/**
 * Zombie window (minutes) for a job stuck 'running' that can NEVER be reclaimed:
 * attempts has already reached max_attempts, so the visibility-timeout reclaim in
 * claimNextJob (which requires attempts < max_attempts) skips it forever, and
 * expireStaleJobs only ever looked at state='queued'. Such a job is immortal — and
 * worse, its desktop row stays in an in-flight state ('cloning'/'specializing'/…),
 * which the reconciler counts against VDI_POOL_MAX_INFLIGHT_CLONES. A few of these
 * silently starve a pool's provisioning forever (we found one 'cloning' since June).
 *
 * MUST sit far above the slowest LEGITIMATE create, or it would kill healthy work: the
 * Proxmox two-pass specialize (QGA wait → rename → reboot → join → reboot) can run
 * ~25 min. 2h means "no create is plausibly still alive".
 */
export const VDI_JOB_ZOMBIE_MINUTES = 120;

/**
 * Grace (minutes) before an in-flight desktop row with NO live job is treated as
 * ORPHANED. This is the hole every other sweep missed: the desktop row and its
 * create_desktop job used to be two separate INSERTs, so anything that killed the
 * request between them (gateway error, serverless timeout, a job row deleted by hand)
 * left a 'pending' row that NOTHING owns — no job to claim, no zombie to expire, no
 * error to show. It still counts toward `total`, so the pool reads "Target met" forever
 * while sitting one desktop short. Rows past this grace get their create job re-armed
 * (healOrphanedInflight) and are surfaced as `stalled` on the pool card.
 *
 * Sits above the reconcile cadence so a row created seconds ago is never "healed" while
 * it is perfectly healthy and simply waiting for an agent to claim it.
 */
export const VDI_INFLIGHT_STALL_MINUTES = 10;

/**
 * A desktop that settled ('available'/'assigned') within this many seconds BEFORE the
 * agent's last trustworthy inventory is still treated as "awaiting inventory", not
 * missing. Covers a snapshot whose host gather STARTED before the clone finished but was
 * INGESTED after it (the stored timestamp is ingest time). One more snapshot settles it.
 */
export const VDI_INVENTORY_GATHER_SLACK_SECONDS = 180;

// REMOVED 2026-07-27, together: VDI_DESKTOP_MISSING_GRACE_MINUTES (was 15) and
// VDI_SNAPSHOT_MAX_PRUNE (was 25). Both existed to make the snapshot RETIRE pass safe — a
// grace window before a missing name was retired, and a blast-radius cap on how many rows
// one pass could delete.
//
// The retire pass is gone, so neither has anything to protect. Worth recording WHY, because
// the shape recurs: each was a guard bolted onto a premise that did not hold — that a report
// the agent CALLS complete is proof a VM no longer exists. An agent asserted exactly that
// while omitting 19 running desktops; the grace window had already been removed as
// "redundant", and the cap let 19 through because 19 < 25. Two guards, one wrong premise,
// and the guards were where the attention went.
//
// A VM absent from the snapshot now simply drops out of the desktops list until it is
// reported again (listDesktops requires the name to be in the current inventory). Nothing
// is deleted, so nothing needs a blast radius. See lib/providers/hyperv/snapshot.ts.

/**
 * How stale (minutes) a cluster's last_seen_at may get before the dashboard treats its
 * agent as OFFLINE (the workspace-level banner). Check-in is frequent (seconds when busy,
 * ~a minute when idle), so a few minutes of silence means genuinely down/unreachable, not
 * idle. The client compares now - lastSeenAt; surfaced by the offline banner.
 */
export const VDI_CLUSTER_OFFLINE_MINUTES = 5;

/**
 * Job priorities (higher = claimed first). Interactive admin commands (power on/
 * off/reboot) jump ahead of slow reconciler-enqueued clones, so one long create
 * never blocks a quick "reboot this desktop". Reconciler create jobs stay NORMAL.
 */
export const VDI_JOB_PRIORITY_NORMAL = 0;
export const VDI_JOB_PRIORITY_ADMIN = 100;

// ---------------------------------------------------------------------------
// Cluster VM delete (raw host-VM teardown from the Cluster view)
// ---------------------------------------------------------------------------

// NOTE: the old CLUSTER_VM_DELETE_PROTECTED_PREFIXES name-prefix allowlist was
// REMOVED. Deletability is now decided by PROVENANCE — does a vdi_desktops row exist
// for the VM's GUID (i.e. did WE clone it) — which is rename-proof, fail-closed, and
// DB-controlled. Enforced in /api/cluster/vms/[vmId] (server guard) and surfaced to
// the UI via the `provisioned` flag from /api/cluster.

/**
 * Retry budget for a raw cluster-VM delete job. Low on purpose: a delete that
 * keeps failing is a problem to surface, not something to hammer the host with.
 */
export const CLUSTER_VM_DELETE_MAX_ATTEMPTS = 2;

/**
 * Retry budget for a create_desktop job (clone + in-guest specialize/domain-join).
 * A failed specialize DESTROYS the clone before requeueing, so each retry is a full
 * clone from scratch — keep the budget low (2) so a systemic failure (bad join creds,
 * DNS, DC unreachable) surfaces fast instead of churning clones. Requeues carry a 30s
 * backoff (completeJob), so 2 attempts = one retry ~30s later, then the desktop errors.
 */
export const VDI_CREATE_DESKTOP_MAX_ATTEMPTS = 2;

/**
 * Max failover clusters accepted from a single agent domain-discovery report and
 * returned by GET /api/clusters/discovered. Bounds both the per-check-in upsert and
 * the read so a large (or hostile) AD can't blow up either path.
 */
export const VDI_MAX_DISCOVERED_CLUSTERS = 200;

/**
 * Max length for the desktop-list search box. Purely a client-side filter (never
 * sent to the server), but bounded anyway so the input can't grow unbounded.
 */
export const DESKTOP_LIST_FILTER_MAX_LENGTH = 100;

// ---------------------------------------------------------------------------
// Purge (bulk cleanup of errored / stuck desktops)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// REMOVED: every purge/reap knob (VDI_PURGE_STALE_MINUTES, VDI_PURGE_JOB_PRIORITY,
// VDI_PURGE_MAX_DELETE_ATTEMPTS, VDI_REAP_GRACE_MINUTES, VDI_REAP_JOB_PRIORITY,
// VDI_REAP_MAX_ATTEMPTS, VDI_REAP_MAX_KEEP_NAMES).
//
// They all tuned the same idea: infer which VMs are debris from the ABSENCE of a DB row,
// then destroy them. That trigger condition is indistinguishable from our own bugs — a
// lost vm_id stamp, a recycled VMID, a partial snapshot all produce it — so no grace
// window or cap made it safe. Purge is now DB-only (purgePoolDesktops) and the reap sweep
// is gone; a VM is destroyed only when a human points at a specific one, name-verified by
// the agent first. Nothing here needs tuning because nothing here infers a destroy.
// ---------------------------------------------------------------------------

/** Max rows the Jobs/Activity view returns in one read (recent-first). Bounds the query. */
export const VDI_MAX_JOBS_LIST = 200;

/**
 * Max desktops the session-presence prober asks for / accepts in one batch. Bounds both
 * the stalest-first picker query and the bulk result UPDATE. This is a READ-ONLY
 * observability feed (the agent quser's these + reports who's logged in) — it never drives
 * recycle/lease/reconcile. Keep modest: each probe is a per-VM PowerShell-Direct call.
 */
export const VDI_SESSION_PROBE_MAX = 20;

/**
 * Max per-cluster golden replicas a single list op returns for one image. Bounds the
 * replica list query — a workspace has far fewer clusters than this, so it's a ceiling,
 * not a real limit.
 */
export const VDI_MAX_GOLDEN_REPLICAS = 200;

/**
 * Priority for a replicate_golden (golden VHDX copy) job. Below interactive admin and
 * clones — a background copy must never jump ahead of a user-facing clone. It runs
 * async on the agent (a detached copy that doesn't hold a worker slot), so a modest
 * priority is fine; it just needs to get claimed within a check-in or two.
 */
export const VDI_REPLICATE_JOB_PRIORITY = 4;

/**
 * Retry budget for a replicate_golden job. Low (2): a genuine copy failure (bad source /
 * no space) should surface as replica 'error', not loop a multi-GB copy. The agent
 * de-dupes an in-flight copy in memory + robocopy /Z resumes, so a visibility-timeout
 * re-claim during a healthy long copy is a harmless no-op — this budget just also lets a
 * crash mid-copy be re-claimed once and resumed.
 */
export const VDI_REPLICATE_MAX_ATTEMPTS = 2;

// ---------------------------------------------------------------------------
// AD provisioning (create user / group + membership) — fire-and-forget jobs.
// We are a PROVISIONER, not a directory: we issue one-way commands and never
// read AD back / reconcile. vdi_ad_users is an action LOG, not a mirror.
// ---------------------------------------------------------------------------

/** Max users the Users admin list scans / returns in one read. Bounds the query. */
export const VDI_MAX_AD_USERS_LIST = 1000;

/** Max pools a single "create user" call may entitle + seed groups for at once. */
export const VDI_MAX_AD_USER_POOLS = 32;

/**
 * Retry budget for AD jobs. ONE attempt on purpose: a create that already ran
 * would fail "user exists" on retry, and disable/membership are idempotent — so a
 * transient miss should surface, not hammer the DC. (The visibility-timeout
 * reclaim still can't double-run a job inside its window.)
 */
export const VDI_AD_JOB_MAX_ATTEMPTS = 1;

// ── Linked (guest) workspaces ────────────────────────────────────────────────
// A GUEST workspace has no agent of its own: it rides the HOST workspace's
// agent (workspaces.settings.clusterHostWorkspace = <host slug>). Every host check-in
// fans out to its guests. Bounded so a mis-set link can't multiply check-in work.
// Each guest adds one snapshot write set per host
// check-in, so this is also the cap on how much one check-in fans out.
export const VDI_MAX_GUEST_WORKSPACES = 10;
/** Per-instance cache for the host→guests lookup (it runs on EVERY agent check-in). */
export const VDI_GUEST_LINK_CACHE_MS = 60_000;
