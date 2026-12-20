package main

// All resource limits in one place.
const (
	MaxSnapshotsPerVm = 10
	MaxTemplates      = 20
	// Per-desktop hardware ceiling. Sized for real power users (CAD / dev / GPU
	// workstations), not for the median pooled desktop — the HOST is the true limit,
	// and a validation cap below what the hardware can serve just rejects legitimate
	// pools. Raised from 32 GB / 8 vCPU.
	MaxVmMemoryMB = 65536 // 64 GB
	MinVmMemoryMB = 512
	MaxVmCpuCount = 24
	MinVmCpuCount = 1
	MaxNameLength      = 100
	MaxDescriptionLength = 500
	MaxComputerNameLength = 15   // Windows NetBIOS computer-name hard limit
	MaxPathLength         = 1024 // golden VHDX path guard
	MaxSessionMessageLength = 1000 // helpdesk "msg" popup text cap
	MaxSessionIdDigits      = 6    // guest RDP/console session id is a small integer

	// AD user provisioning (create_ad_user / disable_ad_user)
	MaxSamAccountNameLength = 20  // AD sAMAccountName hard limit
	MaxUpnLength            = 256 // userPrincipalName cap
	MaxDisplayNameLength    = 64  // becomes the user's CN
	MaxAdUserGroups         = 32  // groups a single create job may add the user to

	// AD group provisioning (create_ad_group) + membership (add/remove_ad_group_member).
	// The group is a per-pool AD security group; a one-time GPO maps it to the pool
	// desktops' local "Remote Desktop Users", so membership == RDP logon rights.
	MaxGroupNameLength = 64 // group sAMAccountName/CN cap (AD allows 256; we stay short + transcribable)

	// Initial password the admin supplies for a new user. AD enforces domain
	// complexity itself; we only bound length + reject control chars, because the
	// password rides an ENV VAR into the child PowerShell — a CR/LF/NUL would corrupt
	// the process environment. The account is created "must change at next logon", so
	// this value is a throwaway the user replaces on first sign-in.
	MinTempPasswordLength = 12
	MaxTempPasswordLength = 128

	// Timeouts for PowerShell execution
	PSQueryTimeout    = 30  // seconds — read-only operations
	PSMutationTimeout = 120 // seconds — state-changing operations
	// Hard cap on failover clusters returned by domain discovery (Get-Cluster -Domain),
	// so a huge (or hostile) AD can never make the check-in body unbounded.
	MaxDiscoveredClusters = 200 // count
	// The cluster VM sweep is the heaviest read: it fans out across nodes AND
	// reads every VM's guest IP (Get-VMNetworkAdapter, Integration-Services-backed),
	// so it needs a longer budget than a normal query. Self-paced + non-fatal, so a
	// generous ceiling is safe — the loop just waits and jobs still flow.
	PSSnapshotTimeout = 150 // seconds — full cluster snapshot gather (outer Go backstop)
	// refresh_state (targeted post-action VM-state refresh) gets its OWN budget — a
	// dedicated ceiling, NOT the generic 30s PSQueryTimeout (which many quick reads share;
	// bumping that would let every read — quser, rdp-info — hang far longer). With the OS/KVP
	// enum removed this is normally a few seconds; 90s is a generous backstop for a busy
	// cluster, rarely hit.
	PSRefreshStateTimeout = 90 // seconds — targeted refresh_state gather
	// Per-node time budget for the VM/IP fan-out inside the snapshot. The fan-out runs as
	// a JOB and is Wait-Job'd for this long, so a slow-but-alive node (Integration Services
	// backed up, big VM count) is ABANDONED with a partial snapshot rather than dragging the
	// whole gather past the Go ceiling. Generous on purpose — guest IP is essential, so a
	// legitimately-slow node still gets its full budget; only a hung one is dropped.
	SnapshotVmBudgetSecs = 120 // < PSSnapshotTimeout, so the inner budget fires first

	// Graceful shutdown
	ShutdownTimeout = 10 // seconds — allow in-flight PS commands to finish

	// Worker (pool job-queue consumer)
	WorkerIntervalSecs       = 30 // min/active check-in cadence (also the floor when busy)
	WorkerIpWaitAttempts     = 18 // wait-for-boot polls before marking available
	WorkerIpWaitIntervalSecs = 5  // seconds between IP polls (~90s total)

	// Orphan reap sweep (reap_orphans job — reclaim clone debris a purge left behind).
	// The control plane sends a per-run grace in the job, but the agent enforces its OWN
	// hard floor: a freshly-created clone dir/VM is younger than this, so even a buggy 0
	// from the caller can NEVER reap an in-flight clone. Must exceed a clone+boot.
	ReapMinGraceMinutes = 15
	// Cap orphans reclaimed per sweep. Bounds the reclaim loop (each is a real host
	// teardown, not batchable safely) — the rest come on the next purge. Logged, never
	// silently dropped. Set generously: real debris is a handful, not hundreds.
	ReapMaxPerRun = 50
	// Sanity bound on the keep-list the agent will accept from a job payload. Guards the
	// in-memory set; a keep-list bigger than this means a control-plane bug → fail closed.
	ReapMaxKeepNames = 5000

	// Session-presence prober (READ-ONLY "who's logged in" refresh). A self-contained loop,
	// fully isolated from the worker/job queue: it pulls the stalest desktops, quser's each
	// over PowerShell Direct, and reports who's signed in. It triggers NOTHING else. Gated by
	// AGENT_SESSION_PROBE_ENABLED.
	SessionProbeIntervalSecs = 20 // cadence of the rolling stalest-first refresh
	SessionProbeBatchMax     = 5  // desktops probed per cycle (bounds the quser fan-out)
	SessionProbeConcurrency  = 3  // parallel quser probes per cycle (each is a per-VM PS Direct)

	// Golden replication (replicate_golden — copy a golden VHDX onto a cluster's storage).
	// A multi-GB robocopy can run for a long time, so it gets its OWN generous timeout and
	// runs on a DETACHED goroutine (never inside a worker tick — that would stall the whole
	// agent). robocopy /Z is restartable, so a kill (shutdown/timeout) resumes on re-claim.
	ReplicateTimeoutSecs = 10800 // 3h ceiling for one copy (async; blocks nothing)

	// Clone free-space floor (GB) — authoritative backstop. Before cloning, the
	// agent checks free space on the clone's target volume and REFUSES if below
	// this, so a bulk scale-up can never physically fill a CSV to 0% (which pauses
	// every VM on it — PausedCritical). Mirrors the control plane's reconciler gate
	// (VDI_STORAGE_FREE_FLOOR_GB); this is the last line of defense at the host.
	WorkerMinFreeGB = 50

	// Lazy power-on at connect (Horizon-style "boot the desktop when a user connects")
	MaxConcurrentPowerOns     = 8  // cap simultaneous cold boots — boot-storm protection
	PowerOnIpWaitAttempts     = 18 // wait-for-boot polls before giving up (~90s)
	PowerOnIpWaitIntervalSecs = 5  // seconds between IP polls after starting a stopped desktop

	// Worker check-in (ONE coalesced reconcile+claim call per tick — cuts the
	// always-on serverless call volume; idle ticks back off to save invocations)
	WorkerCheckinMaxJobs       = 5   // jobs drained per check-in (batch; rest drain next tick)
	WorkerReconcileEveryNTicks = 2   // ask /web to run the pool top-up only every Nth check-in (was 4: worst case ~12 min to start a clone)
	WorkerIdleBackoffMaxSecs   = 60  // idle check-in interval ceiling (adaptive back-off); 60s x 2 ticks = new work starts within ~2 min
	WorkerMaxConcurrent        = 5   // jobs executed in PARALLEL per tick (no agent head-of-line)

	// Worker durability/resilience (never silently lose a job result)
	WorkerReportRetryAttempts    = 1 // job-result retries before stranding (visibility-timeout reclaim backstops it); 4xx are never retried
	WorkerReportRetryBackoffSecs = 3 // base linear backoff between job-result retries
	WorkerClaimRetryAttempts     = 3 // transient check-in retries before waiting for the next tick
	WorkerClaimRetryBackoffSecs  = 2 // base linear backoff between check-in retries

	// Central log shipping (mirror logLine -> ingest gateway). Non-blocking: a full
	// buffer drops lines so logging never stalls the agent.
	LogShipBufferSize = 2000 // in-memory queue depth before lines are dropped
	LogShipBatchMax   = 100  // events per POST /ingest/logs.app.v1
	LogShipFlushSecs  = 5    // flush cadence

	// Service Bus wake doorbell (optional): the agent long-polls a queue over HTTPS
	// (outbound-only, DMZ-safe) so an enqueued job / scale change wakes it in ~ms
	// instead of waiting for the next poll. Best-effort: the poll loop is the
	// backstop, so a lost signal just falls back to "eventually".
	SBReceiveTimeoutSecs = 50 // server-side long-poll hold per receive (<= client timeout)
	SBClientTimeoutSecs  = 65 // HTTP client timeout for the long-poll (must exceed the hold)
	SBTokenTTLSecs       = 3600 // SAS token lifetime (regenerated each receive anyway)
	SBBackoffMaxSecs     = 30  // receive-error backoff ceiling before retrying the poll
	// The control plane creates the wake queue lazily (on the first job/scale for a
	// cluster), so a 404 is EXPECTED until then — not a fault. Poll on this calm fixed
	// interval (logged once) instead of hammering with the error backoff.
	SBQueueMissingWaitSecs = 30 // re-poll cadence while the wake queue isn't provisioned yet
)
