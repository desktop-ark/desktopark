package main

import "time"

// All tunable limits in ONE place (project convention). No inline magic numbers.
const (
	// ── Identifiers / naming ──
	MinVmid       = 100       // Proxmox reserves < 100
	MaxVmid       = 999999999 // Proxmox VMID hard ceiling
	MaxNameLength = 63        // VM name doubles as a DNS hostname → RFC-1035 label cap

	// ── HTTP transport to the Proxmox API ──
	HTTPTimeout      = 30 * time.Second // per-request ceiling (a request that isn't a long task)
	HTTPIdleConnTTL  = 90 * time.Second
	MaxResponseBytes = 4 << 20 // 4 MiB — bound the API response we read into memory

	// ── Async task (UPID) polling ──
	// Proxmox clone/start/stop/destroy return immediately with a UPID; the real work
	// runs as a node task we poll to completion.
	TaskPollInterval = 2 * time.Second
	// A linked clone is near-instant; a FULL clone copies the whole disk, so give the
	// poller a generous ceiling. Fail loud (error) rather than hang forever.
	TaskPollTimeout = 20 * time.Minute

	// ── Agent HTTP server ──
	ServerReadHeaderTimeout = 15 * time.Second
	ShutdownTimeout         = 20 * time.Second

	// ── Safety caps on inbound requests ──
	MaxRequestBodyBytes = 64 << 10 // 64 KiB — clone/delete bodies are tiny
	// REMOVED: MaxListVms (was 2000). It capped the VM list in BOTH the snapshot and
	// GET /vms. The control plane treats that list as ground truth — a VM absent from
	// it does not exist — so every VM past the cap read as DELETED and its desktop row
	// was retired. A cap that invents deletions is not a safety limit. The list is a
	// single /cluster/resources read already bounded by MaxResponseBytes, which fails
	// LOUD instead of silently returning a short list. Do not reintroduce it.

	// ── Clone free-space floor ──
	// Refuse to clone when the TARGET storage has less than this free. Proxmox had NO
	// floor on either side (the control plane's VDI_STORAGE_FREE_FLOOR_GB is disabled
	// because it gates on the MIN across ALL storages — including node boot disks a
	// clone never touches), so a bulk scale-up could run a datastore to 0%. Deliberately
	// LOW: this is a last-ditch "don't fill the disk" stop, not a capacity policy, so it
	// can't become an outage of its own. Checked against the clone's actual target
	// storage — never an unrelated volume.
	CloneMinFreeGB = 1

	// ── Worker (control-plane check-in + job consumer) ──
	// The worker rides in-process: on a timer it checks in to /web (shipping the host
	// snapshot on reconcile ticks) and drains any action jobs. Cadence is adaptive.
	WorkerIntervalSecs          = 60  // active/min check-in cadence floor (each sleep is jittered)
	WorkerIntervalJitterPct     = 50  // ±% wobble on every sleep so the cadence isn't a fixed metronome (defeats IPS/DPI "beaconing" heuristics)
	WorkerReconcileEveryNTicks  = 4   // ship the (heavier) host snapshot every Nth tick
	WorkerIdleBackoffMaxSecs    = 180 // idle check-in interval ceiling (adaptive back-off)
	WorkerCheckinMaxJobs        = 5   // ceiling on jobs claimed per check-in (actual ask = free slots)
	WorkerMaxConcurrent         = 5   // PERSISTENT execution slots shared across ticks (not per-tick): the loop never blocks on a running batch, so a slow clone can't stall later claims
	WorkerClaimRetryAttempts    = 0   // no in-burst retry: a failed check-in just waits for the next tick (the snapshot is idempotent + re-shipped then; SB wake covers job latency)
	WorkerClaimRetryBackoffSecs = 2   // base linear backoff between check-in retries
	WorkerReportRetryAttempts   = 1   // job-result retries before stranding (reclaim backstops)
	WorkerReportRetryBackoffSecs = 3  // base linear backoff between job-result retries

	// ── Clone VMID allocation race ──
	// /cluster/nextid is advisory: parallel clones (up to WorkerMaxConcurrent) all receive
	// the same lowest-free id, so all but one fail with "config file already exists". On an
	// auto-allocated id we re-pick + retry this many times, with a jittered backoff so
	// concurrent losers diverge instead of re-colliding on the same next id in lockstep.
	CloneVmidRetryAttempts    = 6
	CloneRetryBackoffBaseMs   = 200 // floor delay before a collision retry (backstop path)
	CloneRetryBackoffJitterMs = 800 // random extra [0,jitter) so parallel retries de-sync
	// Serialized allocation holds the id-alloc lock until the new VMID registers (nextid
	// advances past it). Healthy clones register in ~1s; the timeout caps how long one clone
	// can hold the lock (a fast-failing clone releases via the ceiling, not the full wait).
	CloneRegisterTimeoutSecs = 10  // max hold on the alloc lock waiting for the id to register
	CloneRegisterPollMs      = 200 // poll cadence while waiting for the id to register

	// ── Service Bus wake doorbell (optional; AGENT_SB_CONN) ──
	// Outbound HTTPS long-poll so an enqueued action job wakes the agent in ~ms instead
	// of waiting for the next poll. Best-effort — the poll loop is the backstop.
	SBReceiveTimeoutSecs   = 50   // server-side long-poll hold per receive (<= client timeout)
	SBClientTimeoutSecs    = 65   // HTTP client timeout for the long-poll (must exceed the hold)
	SBTokenTTLSecs         = 3600 // SAS token lifetime
	SBBackoffMaxSecs       = 30   // receive-error backoff ceiling
	SBQueueMissingWaitSecs = 30   // re-poll cadence while /web hasn't provisioned the queue yet

	// ── Guest specialization (QGA rename + domain-join) ──
	// After a pool clone boots, the agent execs an in-guest script (via qemu-guest-agent)
	// to rename + domain-join it, then reboots. Only runs when AGENT_JOIN_* is configured.
	QgaReadyTimeoutSecs        = 300 // wait for the guest to boot + QGA to answer (5 min)
	QgaPollIntervalSecs        = 5   // ping cadence while waiting for QGA
	// Guest-IP fan-out: Proxmox has NO bulk guest-IP endpoint, so IPs come from a per-VM
	// QGA call. We cap how many run at once (running VMs only, best-effort) so the snapshot
	// never turns into an unbounded burst against the API.
	QgaIPConcurrency = 8
	SpecializeTimeoutSecs      = 180 // ceiling for each in-guest specialize script (rename / join)
	SpecializePollIntervalSecs = 3   // exec-status poll cadence
	// specialize is two-pass: rename (workgroup) → reboot → join → reboot. After triggering the
	// rename reboot we wait for QGA to DROP (guest going down) before waiting for it to return;
	// this bounds that drop-wait so a fast/missed reboot can't hang the pass.
	RebootDownWaitSecs = 150

	// ── Session-presence prober (READ-ONLY "who's logged in") ──
	// A self-contained loop (own goroutine + endpoints, isolated from the job queue): pulls the
	// stalest desktops, quser's each via QGA (SYSTEM — no guest cred, unlike Hyper-V), and reports
	// who's signed in. Triggers NOTHING (the broker-reconcile is separate + server-side). Gated by
	// AGENT_SESSION_PROBE_ENABLED; cadence overridable via AGENT_SESSION_PROBE_INTERVAL_SECS.
	SessionProbeIntervalSecs = 300 // ~5 min cadence (sessions change on human timescales)
	SessionProbeBatchMax     = 25  // desktops probed per cycle (bounds the QGA fan-out)
	SessionProbeConcurrency  = 5   // parallel quser probes per cycle
	SessionProbeTimeoutSecs  = 30  // per-VM quser exec ceiling

	// REMOVED: the orphan reap sweep (ReapMinGraceMinutes / ReapMaxKeepNames / ReapMaxPerRun).
	// It destroyed any VM matching a pool's naming pattern that the control plane had no row
	// for — i.e. it deleted real VMs on the strength of OUR records being incomplete, which
	// is the exact state every stamp/snapshot bug produces. No amount of grace or capping
	// fixes a trigger condition that means "we are confused". A VM is now destroyed only when
	// a human points at a specific one, and only after its name is verified (verifyVmName).
	// Orphan debris is surfaced in the Cluster tab for a person to decide on.
)
