package main

import "time"

// All tunable limits in ONE place (project convention). No inline magic numbers.
const (
	// ── HTTP transport to the VME / Morpheus API ──
	HTTPTimeout         = 30 * time.Second // per-request ceiling
	HTTPIdleConnTTL     = 90 * time.Second
	TLSHandshakeTimeout = 10 * time.Second
	MaxResponseBytes    = 8 << 20 // 8 MiB — bound any API response read into memory; over = fail LOUD, never a silently short read
	MaxErrorSnippet     = 300     // bytes of an error body kept for the SERVER-SIDE log

	// ── Auth (OAuth password grant → bearer token) ──
	// Since Morpheus 9.0 every password grant mints a NEW token, so the token is cached in
	// memory and renewed via refresh_token instead of logging in again per call.
	TokenRefreshSkew = 5 * time.Minute // renew this long before expiry
	// An appliance answering expires_in below this is misconfigured; renewing in a tight
	// loop would hammer it, so treat it as a hard error.
	TokenMinLifetime = 2 * time.Minute

	// ── Env file (--env-file) ──
	MaxEnvFileBytes = 64 << 10

	// ── --discover (a human-readable listing to pick ids from — NOT ground truth) ──
	// ONE call per resource with max=DiscoverMaxRows (no paging loop). When the appliance
	// reports more than that, the listing prints TRUNCATED loudly instead of looking complete.
	DiscoverMaxRows = 500

	// ── Worker (control-plane check-in + job consumer) — same cadence as proxmox-agent ──
	WorkerIntervalSecs           = 60  // active/min check-in cadence floor (each sleep is jittered)
	WorkerIntervalJitterPct      = 50  // ±% wobble on every sleep so the cadence isn't a fixed metronome (defeats IPS/DPI "beaconing" heuristics)
	WorkerReconcileEveryNTicks   = 4   // ship the (heavier) inventory snapshot every Nth tick
	WorkerIdleBackoffMaxSecs     = 180 // idle check-in interval ceiling (adaptive back-off)
	WorkerCheckinMaxJobs         = 5   // ceiling on jobs claimed per check-in (actual ask = free slots)
	WorkerMaxConcurrent          = 5   // PERSISTENT execution slots shared across ticks: a slow provision can't stall later claims
	WorkerClaimRetryAttempts     = 0   // no in-burst retry: a failed check-in waits for the next tick (SB wake covers job latency)
	WorkerClaimRetryBackoffSecs  = 2   // base linear backoff between check-in retries
	WorkerReportRetryAttempts    = 1   // job-result retries before stranding (the control plane's reclaim backstops)
	WorkerReportRetryBackoffSecs = 3   // base linear backoff between job-result retries
	ControlPlaneTimeout          = 30 * time.Second
	MaxControlPlaneResponseBytes = 4 << 20 // bound the check-in response read into memory

	// ── Instance lifecycle polling ──
	// VME provisions, deletes and power actions are asynchronous: the call returns at once and
	// the instance moves through states we poll. Every wait has a ceiling so a job always ends
	// in done or failed-with-a-reason, never stuck "running".
	InstancePollInterval = 10 * time.Second
	CreateReadyTimeout   = 30 * time.Minute // full-copy provision of a Windows image can be slow
	DeleteGoneTimeout    = 15 * time.Minute
	PowerStateTimeout    = 10 * time.Minute

	// ── Inventory reads (snapshot, refresh_state, duplicate-name check) ──
	// ONE GET each, never a paging loop. The instance list is read by the control plane as
	// ground truth, so when the appliance reports more rows than we asked for, the read FAILS
	// LOUD instead of shipping a short list (every missing VM would look deleted).
	SnapshotMaxInstances  = 1000
	SnapshotMaxHosts      = 500
	SnapshotMaxDatastores = 500
	NameCheckMaxRows      = 50

	// ── create_desktop spec bounds (validated before anything is sent to the appliance) ──
	MaxNameLength   = 63    // the instance name doubles as a hostname → RFC-1035 label cap
	MaxRootVolumeGB = 16384 // 16 TiB
	MaxCores        = 256
	MaxMemoryMB     = 4194304 // 4 TiB
	MaxIDLength     = 128     // string ids (networkId "network-2", resourcePoolId "pool-1")

	// ── Service Bus wake doorbell (optional; AGENT_SB_CONN) — same as proxmox-agent ──
	SBReceiveTimeoutSecs   = 50   // server-side long-poll hold per receive (<= client timeout)
	SBClientTimeoutSecs    = 65   // HTTP client timeout for the long-poll (must exceed the hold)
	SBTokenTTLSecs         = 3600 // SAS token lifetime
	SBBackoffMaxSecs       = 30   // receive-error backoff ceiling
	SBQueueMissingWaitSecs = 30   // re-poll cadence while /web hasn't provisioned the queue yet
)
