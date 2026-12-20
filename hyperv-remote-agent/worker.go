package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ──────────────────────────── Pool worker ────────────────────────────
//
// The worker is the agent's IN-PROCESS queue consumer — a goroutine in the SAME
// binary as the HTTP server, NOT a separate process and NOT Node. On a timer it:
//   1. CHECK-IN (one coalesced OUTBOUND call, DMZ-safe): asks /web to top up the
//      job queue (only every Nth tick) and hands back a BATCH of due jobs.
//   2. executes each job in-process (the SAME createDesktop()/hardDeleteVm() the
//      HTTP handlers use — no API hop), waits for the clone to boot, then reports
//      the outcome on the separate, durable job-result call.
//
// The single check-in replaces the old per-tick reconcile + claim pair, halving
// the steady-state serverless call volume; cadence is adaptive (fast while busy,
// backing off when idle) to keep an idle cluster cheap.
//
// The webapp owns the DB + decisions; the agent owns ALL PowerShell. The worker
// holds only the internal secret — never DB credentials.

type worker struct {
	a              *agent
	webURL         string // control-plane base URL, e.g. https://app.example.com
	internalSecret string // x-internal-secret for the /api/internal/vdi/* routes
	workspace      string
	dbIdentifier   string
	minInterval    time.Duration
	maxInterval    time.Duration
	client         *http.Client
	// Buffered(1) doorbell: the Service Bus listener pokes this so the run loop
	// stops waiting and does an immediate, reconcile-forced check-in. Coalesced —
	// a burst of enqueues collapses to a single drain. nil-safe (never blocks).
	wake chan struct{}
	// Self-derived stable cluster identity — the multi-cluster routing key. Set
	// ONCE in main before the goroutines start (so run + the wake listener agree).
	// The control plane scopes job claims + the wake queue to this.
	clusterID string
	// In-flight golden copies, keyed by replicaId. A replicate_golden copy runs on a
	// DETACHED goroutine (not a worker tick), so a visibility-timeout RE-CLAIM of the same
	// job must NOT start a second robocopy — this de-dupes it to a no-op while one runs.
	activeReplications sync.Map
}

// psClusterName is the tiny shape resolveClusterID reads from Get-Cluster.
type psClusterName struct {
	Name string `json:"name"`
}

// resolveClusterID computes this agent's stable cluster identity — the routing key
// that lets one workspace hold many clusters without agents stealing each other's
// jobs. Standalone host → its hostname (the host IS the cluster). Clustered → the
// failover cluster's name. Falls back to hostname if the lookup fails. Same value
// on every boot, so it's a durable key. On the agent (not the worker) so BOTH the
// worker and the isolated session prober can share one resolution.
func (a *agent) resolveClusterID(ctx context.Context) string {
	host, _ := os.Hostname()
	if !a.clusterEnabled {
		if host == "" {
			return "standalone"
		}
		return host
	}
	if a.clusterName != "" {
		return a.clusterName // off-node deploy: the cluster name was configured
	}
	res, err := psQuery[psClusterName](ctx, `[PSCustomObject]@{ name = (Get-Cluster).Name } | ConvertTo-Json -Compress`)
	if err != nil || res.Name == "" {
		logLine("warn", "resolveClusterID: Get-Cluster failed — falling back to hostname", map[string]any{"error": fmt.Sprintf("%v", err)})
		if host == "" {
			return "cluster"
		}
		return host
	}
	return res.Name
}

// newWorker builds the worker from env, or returns (nil,false) when disabled.
// Fail loud if enabled but misconfigured (no silent fallback on critical config).
func newWorker(a *agent) (*worker, bool) {
	enabled, _ := strconv.ParseBool(os.Getenv("AGENT_WORKER_ENABLED"))
	if !enabled {
		return nil, false
	}
	webURL := os.Getenv("AGENT_WEB_URL")
	secret := os.Getenv("AGENT_INTERNAL_SECRET")
	workspace := os.Getenv("AGENT_WORKSPACE")
	dbID := os.Getenv("AGENT_DB_IDENTIFIER")
	if webURL == "" || secret == "" || workspace == "" || dbID == "" {
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_WORKER_ENABLED=true requires " +
			"AGENT_WEB_URL, AGENT_INTERNAL_SECRET, AGENT_WORKSPACE, AGENT_DB_IDENTIFIER")
	}
	minInterval := time.Duration(WorkerIntervalSecs) * time.Second
	if v := os.Getenv("AGENT_WORKER_INTERVAL_SECS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			minInterval = time.Duration(n) * time.Second
		}
	}
	maxInterval := time.Duration(WorkerIdleBackoffMaxSecs) * time.Second
	if maxInterval < minInterval {
		maxInterval = minInterval // never back off below the active cadence
	}
	return &worker{
		a:              a,
		webURL:         strings.TrimRight(webURL, "/"),
		internalSecret: secret,
		workspace:      workspace,
		dbIdentifier:   dbID,
		minInterval:    minInterval,
		maxInterval:    maxInterval,
		client:         &http.Client{Timeout: 30 * time.Second},
		wake:           make(chan struct{}, 1),
	}, true
}

// run is the worker loop; blocks until ctx is cancelled (graceful shutdown).
// Adaptive cadence: stay at minInterval while there's work, exponentially back
// off toward maxInterval when idle — so an idle cluster isn't hammering the
// serverless control plane with heartbeats it doesn't need.
func (wk *worker) run(ctx context.Context) {
	logLine("info", fmt.Sprintf("worker started (web=%s workspace=%s cadence=%s..%s)", wk.webURL, wk.workspace, wk.minInterval, wk.maxInterval), nil)
	interval := wk.minInterval
	var ticks uint64
	forceReconcile := false
	for {
		// Throttle the (more expensive) reconcile pass to every Nth tick; every tick
		// still claims + drains jobs. A Service Bus wake forces a reconcile so a
		// scale-up / new job is picked up NOW, not on the next Nth tick.
		reconcile := forceReconcile || ticks%WorkerReconcileEveryNTicks == 0
		forceReconcile = false
		busy := wk.tick(ctx, reconcile)
		ticks++
		if ctx.Err() != nil {
			logLine("info", "worker stopped", nil)
			return
		}
		if busy {
			interval = wk.minInterval
		} else if interval < wk.maxInterval {
			interval *= 2
			if interval > wk.maxInterval {
				interval = wk.maxInterval
			}
		}
		select {
		case <-ctx.Done():
			logLine("info", "worker stopped", nil)
			return
		case <-time.After(interval):
			// normal adaptive-cadence tick
		case <-wk.wake:
			// Doorbell rung (SB message): drain immediately + force a reconcile, and
			// snap back to the fast cadence since a wake means there's activity.
			forceReconcile = true
			interval = wk.minInterval
		}
	}
}

// tick performs ONE coalesced check-in: it asks /web to (optionally) reconcile
// the tenant's pools and hand back a BATCH of due jobs, then executes them.
// Returns true if it did work, so the caller keeps the fast cadence.
func (wk *worker) tick(ctx context.Context, reconcile bool) bool {
	jobs, err := wk.checkin(ctx, reconcile)
	if err != nil {
		logLine("warn", "worker check-in failed", map[string]any{"error": err.Error()})
		return false
	}
	if len(jobs) == 0 {
		return false
	}
	// Execute the batch with BOUNDED concurrency so a slow clone (~90s) doesn't
	// head-of-line block the quicker jobs behind it. Concurrent clones are safe by
	// design — createDesktop uses per-VM unique registry-hive mount names.
	sem := make(chan struct{}, WorkerMaxConcurrent)
	var wg sync.WaitGroup
	for i := range jobs {
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(j *claimedJob) {
			defer wg.Done()
			defer func() { <-sem }()
			wk.execute(ctx, j)
		}(&jobs[i])
	}
	wg.Wait()
	return true
}

func (wk *worker) execute(ctx context.Context, job *claimedJob) {
	switch job.JobType {
	case "create_desktop":
		wk.executeCreate(ctx, job)
	case "delete_desktop", "delete_vm":
		// Same teardown engine: both remove a VM by GUID + reclaim its disks. The
		// only difference is on the control plane — delete_desktop soft-deletes the
		// managed row; delete_vm (raw Cluster-view delete) has no desktop row.
		wk.executeDelete(ctx, job)
	case "start_vm", "stop_vm", "force_stop_vm", "restart_vm":
		wk.executeVmAction(ctx, job)
	case "refresh_state":
		wk.executeRefreshState(ctx, job)
	case "reap_orphans":
		wk.executeReapOrphans(ctx, job)
	case "replicate_golden":
		wk.executeReplicateGolden(ctx, job)
	case "create_ad_user":
		wk.executeCreateAdUser(ctx, job)
	case "disable_ad_user":
		wk.executeDisableAdUser(ctx, job)
	case "create_ad_group":
		wk.executeCreateAdGroup(ctx, job)
	case "add_ad_group_member":
		wk.executeSetAdGroupMember(ctx, job, true)
	case "remove_ad_group_member":
		wk.executeSetAdGroupMember(ctx, job, false)
	default:
		// Report unsupported types as failed so they don't spin forever as 'running'.
		logLine("warn", "worker: unsupported job type", map[string]any{"job": job.JobID, "type": job.JobType})
		wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("unsupported job type %q", job.JobType))
	}
}

func (wk *worker) executeCreate(ctx context.Context, job *claimedJob) {
	if job.Spec == nil {
		wk.report(ctx, job.JobID, false, "", "", "create_desktop job missing clone spec")
		return
	}
	s := job.Spec
	req := CreateDesktopRequest{
		GoldenPath: s.GoldenPath,
		Name:       s.VmName,
		MemoryMB:   s.MemoryMB,
		CpuCount:   s.Cpu,
		Domain:     s.Domain,
		MachineOu:  s.MachineOu,
		VlanId:     s.VlanID,
	}
	if req.MemoryMB == 0 {
		req.MemoryMB = 4096
	}
	if req.CpuCount == 0 {
		req.CpuCount = 2
	}
	if err := validateCreateDesktop(req); err != nil {
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}

	logLine("info", "worker: cloning desktop", map[string]any{"job": job.JobID, "name": req.Name})
	vm, err := wk.a.createDesktop(ctx, req)
	if err != nil {
		logLine("error", "worker: clone failed", map[string]any{"job": job.JobID, "name": req.Name, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}

	// Wait for the desktop to boot + grab a DHCP IP before marking it available.
	// This is a READINESS GATE, not cosmetic: connect-by-GUID resolves the live IP
	// at connect time, so a desktop with no IP is unreachable. Marking it available
	// would let the broker lease a dead desktop.
	ip := wk.a.waitForIp(ctx, vm.Id, WorkerIpWaitAttempts, WorkerIpWaitIntervalSecs)
	if ctx.Err() != nil {
		// Shutting down mid-boot: leave the job claimed for the next run/reaper
		// rather than reporting a spurious outcome.
		return
	}
	if ip == "" {
		// Clone exists but never came up. Report failure so the broker never hands
		// it out. NOTE: the VM is left created — orphan cleanup is the next T0 task.
		logLine("error", "worker: clone got no IP in wait window — NOT marking available", map[string]any{"job": job.JobID, "name": req.Name, "id": vm.Id})
		wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("desktop %s cloned but obtained no IP within %ds", req.Name, WorkerIpWaitAttempts*WorkerIpWaitIntervalSecs))
		return
	}
	logLine("info", "worker: clone ready", map[string]any{"job": job.JobID, "name": req.Name, "id": vm.Id, "ip": ip})
	wk.report(ctx, job.JobID, true, vm.Id, ip, "")
}

// executeCreateAdUser mints a domain user + grants (group membership) for VDI logon.
// The admin SUPPLIES the initial password and the account is created "must change at next
// logon", so the control plane never gets a secret back — nothing is returned but the DN.
// Gated behind AGENT_AD_USERS_ENABLED — a disabled agent reports the job failed rather
// than silently dropping it (so it doesn't spin as 'running' forever).
func (wk *worker) executeCreateAdUser(ctx context.Context, job *claimedJob) {
	if !wk.a.adUsersEnabled {
		wk.report(ctx, job.JobID, false, "", "", "AD user provisioning is disabled on this agent (set AGENT_AD_USERS_ENABLED=true)")
		return
	}
	if job.AdUser == nil {
		wk.report(ctx, job.JobID, false, "", "", "create_ad_user job missing adUser spec")
		return
	}
	// NB: never log job.AdUser.Password — only the sam is safe to log.
	logLine("info", "worker: creating AD user", map[string]any{"job": job.JobID, "sam": job.AdUser.Sam})
	dn, err := wk.a.adCreateUser(ctx, *job.AdUser, job.AdUser.Password)
	if err != nil {
		logLine("error", "worker: AD user create failed", map[string]any{"job": job.JobID, "sam": job.AdUser.Sam, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	logLine("info", "worker: AD user created", map[string]any{"job": job.JobID, "sam": job.AdUser.Sam, "dn": dn})
	wk.reportAdUser(ctx, job.JobID, job.AdUser.Sam, dn)
}

// executeCreateAdGroup creates a per-pool AD security group. The admin then GPO-maps it
// (one-time) to the pool desktops' local "Remote Desktop Users". Reports the new group's
// DN so the control plane can stamp it on the pool (pools.grant_group_dn). Gated.
func (wk *worker) executeCreateAdGroup(ctx context.Context, job *claimedJob) {
	if !wk.a.adUsersEnabled {
		wk.report(ctx, job.JobID, false, "", "", "AD user provisioning is disabled on this agent (set AGENT_AD_USERS_ENABLED=true)")
		return
	}
	if job.AdGroup == nil {
		wk.report(ctx, job.JobID, false, "", "", "create_ad_group job missing adGroup spec")
		return
	}
	logLine("info", "worker: creating AD group", map[string]any{"job": job.JobID, "name": job.AdGroup.Name})
	dn, err := wk.a.adCreateGroup(ctx, *job.AdGroup)
	if err != nil {
		logLine("error", "worker: AD group create failed", map[string]any{"job": job.JobID, "name": job.AdGroup.Name, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	logLine("info", "worker: AD group created", map[string]any{"job": job.JobID, "name": job.AdGroup.Name, "dn": dn})
	wk.reportAdGroup(ctx, job.JobID, job.AdGroup.Name, dn)
}

// executeSetAdGroupMember adds (add=true) or removes (add=false) an existing user from a
// grant group — the (un)assign-to-pool operation for a user that already exists. Both are
// idempotent (already-a-member / not-a-member are treated as success). Gated.
func (wk *worker) executeSetAdGroupMember(ctx context.Context, job *claimedJob, add bool) {
	if !wk.a.adUsersEnabled {
		wk.report(ctx, job.JobID, false, "", "", "AD user provisioning is disabled on this agent (set AGENT_AD_USERS_ENABLED=true)")
		return
	}
	if job.AdMember == nil {
		wk.report(ctx, job.JobID, false, "", "", "group-member job missing adMember spec")
		return
	}
	verb := "removing from"
	if add {
		verb = "adding to"
	}
	logLine("info", "worker: "+verb+" AD group", map[string]any{"job": job.JobID, "sam": job.AdMember.Sam})
	if err := wk.a.adSetGroupMembership(ctx, job.AdMember.GroupDn, job.AdMember.Sam, add); err != nil {
		logLine("error", "worker: AD group membership change failed", map[string]any{"job": job.JobID, "sam": job.AdMember.Sam, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	wk.report(ctx, job.JobID, true, "", "", "")
}

// executeDisableAdUser soft-deletes a domain user (userAccountControl 514) — recoverable,
// never DeleteTree. Only AdUser.Sam is required.
func (wk *worker) executeDisableAdUser(ctx context.Context, job *claimedJob) {
	if !wk.a.adUsersEnabled {
		wk.report(ctx, job.JobID, false, "", "", "AD user provisioning is disabled on this agent (set AGENT_AD_USERS_ENABLED=true)")
		return
	}
	if job.AdUser == nil || strings.TrimSpace(job.AdUser.Sam) == "" {
		wk.report(ctx, job.JobID, false, "", "", "disable_ad_user job missing sam")
		return
	}
	logLine("info", "worker: disabling AD user", map[string]any{"job": job.JobID, "sam": job.AdUser.Sam})
	if err := wk.a.adDisableUser(ctx, job.AdUser.Sam); err != nil {
		logLine("error", "worker: AD user disable failed", map[string]any{"job": job.JobID, "sam": job.AdUser.Sam, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	wk.report(ctx, job.JobID, true, "", "", "")
}

// executeDelete is the recycle teardown half: hard-delete a desktop so the pool
// reconciler can replace it with a fresh clone. Driven by the OUTBOUND job queue so
// it works for DMZ-deployed agents that can't accept an inbound DELETE.
func (wk *worker) executeDelete(ctx context.Context, job *claimedJob) {
	if job.VmID == nil || *job.VmID == "" {
		wk.report(ctx, job.JobID, false, "", "", "delete_desktop job missing vmId")
		return
	}
	vmId := *job.VmID
	if err := validateGuid(vmId); err != nil {
		wk.report(ctx, job.JobID, false, "", "", "delete_desktop job has invalid vmId")
		return
	}

	logLine("info", "worker: recycling desktop (hard delete)", map[string]any{"job": job.JobID, "vmId": vmId})
	name, diskCount, err := wk.a.hardDeleteVm(ctx, vmId)
	if err != nil {
		logLine("error", "worker: delete failed", map[string]any{"job": job.JobID, "vmId": vmId, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	logLine("info", "worker: desktop deleted", map[string]any{"job": job.JobID, "vmId": vmId, "name": name, "disksRemoved": diskCount})
	wk.report(ctx, job.JobID, true, vmId, "", "")
}

// executeVmAction runs an interactive admin power command (start/stop/force-stop/
// restart) against an existing VM. The target GUID rides in the claimed job; these
// jobs are enqueued at HIGH priority so they never queue behind a slow clone.
func (wk *worker) executeVmAction(ctx context.Context, job *claimedJob) {
	if job.VmID == nil || *job.VmID == "" {
		wk.report(ctx, job.JobID, false, "", "", job.JobType+" job missing vmId")
		return
	}
	vmId := *job.VmID
	if err := validateGuid(vmId); err != nil {
		wk.report(ctx, job.JobID, false, "", "", job.JobType+" job has invalid vmId")
		return
	}
	action := map[string]string{
		"start_vm":      "start",
		"stop_vm":       "stop",
		"force_stop_vm": "force-stop",
		"restart_vm":    "restart",
	}[job.JobType]

	logLine("info", "worker: vm power action", map[string]any{"job": job.JobID, "vmId": vmId, "action": action})
	if err := wk.a.powerVm(ctx, vmId, action); err != nil {
		logLine("error", "worker: vm action failed", map[string]any{"job": job.JobID, "vmId": vmId, "action": action, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	// Power-state freshness: report the RESULTING state so /web stamps it NOW (no
	// snapshot wait). We report the IMMEDIATE settled state — stop → "Off", start →
	// "Starting" — rather than blocking ~90s waiting for boot (which would hold a
	// worker slot). That already kills the "started but shows Stopped" bug; the final
	// "Running" confirms on the next snapshot.
	powerState := ""
	if s, err := wk.a.powerStateOf(ctx, vmId); err == nil {
		powerState = s
	}
	wk.reportVmState(ctx, job.JobID, vmId, powerState)
}

// executeRefreshState reports the CURRENT state of a few specific VMs right after a job
// touched them (create/delete/power), so the control plane can patch them into the live
// cluster snapshot in seconds instead of waiting for the next full sweep. A GUID the agent
// can no longer find is simply omitted → the control plane drops it. Best-effort (the full
// sweep is the backstop); these jobs are hidden from the Activity tab.
func (wk *worker) executeRefreshState(ctx context.Context, job *claimedJob) {
	ids := make([]string, 0, len(job.VmIDs))
	for _, id := range job.VmIDs {
		if validateGuid(id) == nil {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		wk.reportRefresh(ctx, job.JobID, nil)
		return
	}
	vms, err := wk.a.gatherVmStates(ctx, ids)
	if err != nil {
		logLine("warn", "worker: refresh_state gather failed", map[string]any{"job": job.JobID, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	logLine("info", "worker: refresh_state reported", map[string]any{"job": job.JobID, "requested": len(ids), "found": len(vms)})
	wk.reportRefresh(ctx, job.JobID, vms)
}

// executeReapOrphans runs a host cleanup sweep: reclaim orphaned clone artifacts (VHDX
// dirs / VMs / cluster roles) under this pool's naming pattern that the control plane no
// longer owns — the debris a failed clone (e.g. New-VHD succeeded then a later step died)
// or a purge left behind. The keep-list + pattern + grace come from the job; the agent
// owns the PowerShell + enforces its own grace floor. Reports scanned/reaped/skipped/errors.
func (wk *worker) executeReapOrphans(ctx context.Context, job *claimedJob) {
	if job.Reap == nil {
		wk.report(ctx, job.JobID, false, "", "", "reap_orphans job missing reap spec")
		return
	}
	res, err := wk.a.reapOrphans(ctx, *job.Reap)
	if err != nil {
		logLine("error", "worker: reap sweep failed", map[string]any{"job": job.JobID, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	logLine("info", "worker: reap sweep done", map[string]any{
		"job": job.JobID, "scanned": res.Scanned, "reaped": res.Reaped, "skipped": res.Skipped, "errors": res.Errors,
	})
	wk.reportReap(ctx, job.JobID, res)
}

// executeReplicateGolden kicks off a golden VHDX copy. CRITICAL: the copy is multi-GB and
// long, so it runs on a DETACHED goroutine — NOT inside the worker tick, which would block
// wg.Wait() and stall the WHOLE agent (no check-ins, no clones) for the copy's duration.
// The goroutine reports the outcome itself when robocopy finishes; the job stays 'running'
// until then. A visibility-timeout re-claim mid-copy is de-duped to a no-op (activeReplications).
func (wk *worker) executeReplicateGolden(ctx context.Context, job *claimedJob) {
	if job.Replicate == nil || job.Replicate.ReplicaId == "" {
		wk.report(ctx, job.JobID, false, "", "", "replicate_golden job missing replicate spec")
		return
	}
	// Copy the values out — the detached goroutine OUTLIVES this tick, so it must not hold
	// the *claimedJob pointer (which aliases the tick's job slice).
	spec := *job.Replicate
	jobID := job.JobID

	if _, loaded := wk.activeReplications.LoadOrStore(spec.ReplicaId, true); loaded {
		logLine("info", "replicate: copy already in progress — ignoring duplicate claim", map[string]any{"job": jobID, "replicaId": spec.ReplicaId})
		return // leave the job 'running'; the in-flight goroutine reports the real outcome
	}

	go func() {
		defer wk.activeReplications.Delete(spec.ReplicaId)
		logLine("info", "replicate: starting golden copy", map[string]any{"job": jobID, "replicaId": spec.ReplicaId, "target": spec.TargetPath})
		if err := wk.a.replicateGolden(ctx, spec); err != nil {
			logLine("error", "replicate: golden copy failed", map[string]any{"job": jobID, "replicaId": spec.ReplicaId, "error": err.Error()})
			wk.report(ctx, jobID, false, "", "", err.Error())
			return
		}
		logLine("info", "replicate: golden copy complete", map[string]any{"job": jobID, "replicaId": spec.ReplicaId, "target": spec.TargetPath})
		wk.report(ctx, jobID, true, "", "", "")
	}()
}

// ── Control-plane calls (outbound HTTPS, x-internal-secret) ──

// checkin is the coalesced control-plane call: it folds the old per-tick
// reconcile + claim into ONE outbound request (cutting steady-state serverless
// call volume) and returns a batch of due jobs. `reconcile` asks /web to run the
// pool top-up this tick. Retries a transient blip a few times before giving up
// (the caller then just waits for the next tick).
func (wk *worker) checkin(ctx context.Context, reconcile bool) ([]claimedJob, error) {
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"clusterId":    wk.clusterID, // routing key: scopes job claims + reconcile to THIS cluster
		"reconcile":    reconcile,
		"maxJobs":      WorkerCheckinMaxJobs,
	}
	// Piggyback a read-only host snapshot so /web shows LIVE power state + health
	// (web-first admin, read half) — but ONLY on reconcile ticks. The gather is a slow
	// (~10s) cluster-wide Get-VM; paying it every check-in wastes time better spent
	// draining jobs. Best-effort: a gather failure never blocks the check-in for jobs.
	if reconcile {
		if snap, err := wk.a.gatherSnapshot(ctx); err != nil {
			logLine("warn", "worker: snapshot gather failed (checking in without it)", map[string]any{"error": err.Error()})
		} else {
			body["snapshot"] = snap
			// Fan the same snapshot to the metric topic for alerting (best-effort,
			// non-blocking). Reuses the gather — no extra PowerShell.
			metricShipper.shipSnapshot(wk.clusterID, snap)
		}
		// Piggyback a domain-wide cluster discovery so /web can show clusters that have
		// no agent yet ("not onboarded"). Read-only AD query, best-effort — a failure
		// (or an empty result) just omits the field and never blocks the check-in.
		if clusters := wk.a.discoverDomainClusters(ctx); len(clusters) > 0 {
			body["domainClusters"] = clusters
		}
	}
	var resp struct {
		Jobs []claimedJob `json:"jobs"`
		// Present ONLY when /web refused the snapshot as ground truth (partial gather,
		// zero VMs, a node down). Jobs still come back, so this would otherwise look
		// like a clean check-in — log it as the failure it is.
		Snapshot *struct {
			Accepted bool   `json:"accepted"`
			Reason   string `json:"reason"`
		} `json:"snapshot"`
	}
	var err error
	for attempt := 0; attempt <= WorkerClaimRetryAttempts; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(WorkerClaimRetryBackoffSecs*attempt) * time.Second):
			}
		}
		if err = wk.post(ctx, "/api/internal/vdi/checkin", body, &resp); err == nil {
			if resp.Snapshot != nil && !resp.Snapshot.Accepted {
				logLine("error", "worker: control plane REJECTED our snapshot as ground truth — inventory not updated, ghost prune skipped", map[string]any{
					"reason": resp.Snapshot.Reason,
				})
			}
			return resp.Jobs, nil
		}
		if !retryable(err) {
			return nil, err // permanent (4xx) — don't hammer, just wait for the next tick
		}
		logLine("warn", "worker: check-in failed, retrying", map[string]any{"attempt": attempt + 1, "error": err.Error()})
	}
	return nil, err
}

func (wk *worker) report(ctx context.Context, jobID string, success bool, vmID, ip, errMsg string) {
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"jobId":        jobID,
		"success":      success,
	}
	if success {
		d := map[string]any{"vmId": vmID}
		if ip != "" {
			d["ipAddress"] = ip
		}
		body["desktop"] = d
	}
	if errMsg != "" {
		body["error"] = errMsg
	}
	wk.postReport(ctx, jobID, success, vmID, body)
}

// reportVmState reports a power-action SUCCESS with the VM's resulting power state,
// so completeJob can stamp it onto the desktop immediately — the "power-state
// freshness" path that avoids waiting for the next snapshot to reflect start/stop.
func (wk *worker) reportVmState(ctx context.Context, jobID, vmID, powerState string) {
	d := map[string]any{"vmId": vmID}
	if powerState != "" {
		d["powerState"] = powerState
	}
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"jobId":        jobID,
		"success":      true,
		"desktop":      d,
	}
	wk.postReport(ctx, jobID, true, vmID, body)
}

// reportRefresh delivers a refresh_state result: the CURRENT state of the requested VMs
// (the subset that still exists). Rides the normal job-result channel with a `vms` field
// the control plane patches into the live snapshot.
func (wk *worker) reportRefresh(ctx context.Context, jobID string, vms []snapshotVm) {
	if vms == nil {
		vms = []snapshotVm{}
	}
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"jobId":        jobID,
		"success":      true,
		"vms":          vms,
	}
	wk.postReport(ctx, jobID, true, "", body)
}

// reportReap delivers a reap_orphans SUCCESS with the sweep's counts. Rides the durable
// job-result channel; the control plane just logs them (the freed host state shows up on
// the next reconcile snapshot).
func (wk *worker) reportReap(ctx context.Context, jobID string, res reapResult) {
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"jobId":        jobID,
		"success":      true,
		"reap": map[string]any{
			"scanned": res.Scanned,
			"reaped":  res.Reaped,
			"skipped": res.Skipped,
			"errors":  res.Errors,
		},
	}
	wk.postReport(ctx, jobID, true, "", body)
}

// reportAdUser delivers a create_ad_user SUCCESS with the new user's DN. No password is
// returned — the admin supplied it and the account is "must change at next logon", so no
// secret ever leaves the agent. Rides the durable job-result channel.
func (wk *worker) reportAdUser(ctx context.Context, jobID, sam, dn string) {
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"jobId":        jobID,
		"success":      true,
		"adUser": map[string]any{
			"sam": sam,
			"dn":  dn,
		},
	}
	wk.postReport(ctx, jobID, true, "", body)
}

// reportAdGroup delivers a create_ad_group SUCCESS with the new group's DN, which the
// control plane stamps onto the pool (grant_group_dn). Rides the durable job-result channel.
func (wk *worker) reportAdGroup(ctx context.Context, jobID, name, dn string) {
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"jobId":        jobID,
		"success":      true,
		"adGroup": map[string]any{
			"name": name,
			"dn":   dn,
		},
	}
	wk.postReport(ctx, jobID, true, "", body)
}

// postReport is the shared durable delivery of a job-result body. The control plane
// learns the outcome ONLY from this call — if it never lands, the job is stranded
// 'running' and the slot leaks. Retry with backoff; log LOUD on total failure.
func (wk *worker) postReport(ctx context.Context, jobID string, success bool, vmID string, body map[string]any) {
	var err error
	for attempt := 0; attempt <= WorkerReportRetryAttempts; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Duration(WorkerReportRetryBackoffSecs*attempt) * time.Second):
			}
		}
		if err = wk.post(ctx, "/api/internal/vdi/job-result", body, nil); err == nil {
			return
		}
		if !retryable(err) {
			logLine("error", "worker: job-result rejected (permanent) — not retrying", map[string]any{"job": jobID, "error": err.Error()})
			return
		}
		logLine("warn", "worker: job-result post failed, will retry", map[string]any{"job": jobID, "attempt": attempt + 1, "error": err.Error()})
	}
	logLine("error", "worker: job-result FAILED after retries — job may be stranded in control plane; manual reconcile needed", map[string]any{"job": jobID, "success": success, "vmId": vmID, "error": err.Error()})
}

func (wk *worker) post(ctx context.Context, path string, body any, out any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, wk.webURL+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-internal-secret", wk.internalSecret)

	resp, err := wk.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return &httpError{status: resp.StatusCode, path: path}
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

// httpError carries the HTTP status so callers can tell a PERMANENT failure (4xx —
// a retry sends the identical request → identical rejection) from a TRANSIENT one
// (5xx / 429 / transport). We never burn retries on a permanent failure.
type httpError struct {
	status int
	path   string
}

func (e *httpError) Error() string { return fmt.Sprintf("POST %s -> HTTP %d", e.path, e.status) }

// retryable reports whether err is worth another attempt: a transport/timeout
// error (no HTTP status) and 5xx/429 are transient; any other status (4xx) is not.
func retryable(err error) bool {
	var he *httpError
	if errors.As(err, &he) {
		return he.status >= 500 || he.status == 429
	}
	return err != nil
}

// claimedJob mirrors the control-plane ClaimedJob (jobs.ts). Domain/machineOu may
// arrive as JSON null → Go leaves them "" (workgroup / no OU), which is fine.
type claimedJob struct {
	JobID     string     `json:"jobId"`
	JobType   string     `json:"jobType"`
	PoolID    *string    `json:"poolId"`
	DesktopID *string    `json:"desktopId"`
	HostID    *string    `json:"hostId"`
	Spec      *cloneSpec `json:"spec"`
	// VmID is the Hyper-V VM GUID a delete_desktop job targets (nil for create jobs).
	VmID *string `json:"vmId"`
	// VmIDs is the set of GUIDs a refresh_state job must report CURRENT state for.
	VmIDs []string `json:"vmIds"`
	// AdUser carries a create_ad_user spec (nil otherwise). For disable_ad_user only
	// AdUser.Sam is used.
	AdUser *adUserSpec `json:"adUser"`
	// AdGroup carries a create_ad_group spec (nil otherwise).
	AdGroup *adGroupSpec `json:"adGroup"`
	// AdMember carries an add_/remove_ad_group_member spec (nil otherwise).
	AdMember *adMemberSpec `json:"adMember"`
	// Reap carries a reap_orphans host-cleanup spec (nil otherwise).
	Reap *reapSpec `json:"reap"`
	// Replicate carries a replicate_golden copy spec (nil otherwise).
	Replicate *replicateSpec `json:"replicate"`
}

// replicateSpec rides a replicate_golden job: copy a golden VHDX onto THIS (the target)
// cluster's storage. SourcePath is where to copy FROM (a UNC/share the target cluster can
// reach — a one-time read, not the boot parent). TargetPath is where it lands on the CSV
// (the future parent, always a local drive path). ReplicaId is echoed back via the job so
// the control plane flips that replica row 'ready'/'error'.
type replicateSpec struct {
	ReplicaId  string `json:"replicaId"`
	SourcePath string `json:"sourcePath"`
	TargetPath string `json:"targetPath"`
}

// reapSpec rides a reap_orphans job: reclaim host debris (clone dirs / VMs / cluster
// roles) that no live desktop owns. Pattern is the pool's naming_pattern (e.g.
// "ARK-{n:03}") — the agent only ever touches artifacts whose name matches it, scoped
// to its own vhdBasePath, so it can't reach another pool or the customer's infra.
// KeepNames is every name the control plane still owns (available + in-flight + being
// torn down); anything matching the pattern but NOT here, older than GraceMinutes, is
// debris. GraceMinutes protects a just-created clone (the agent floors it, see
// ReapMinGraceMinutes, so a buggy 0 can't reap an in-flight clone).
type reapSpec struct {
	Pattern      string   `json:"pattern"`
	KeepNames    []string `json:"keepNames"`
	GraceMinutes int      `json:"graceMinutes"`
}

// adUserSpec rides a create_ad_user job: the identity to mint in AD, the initial
// password, and the groups that grant desktop logon (each group is mapped to the pool
// desktops' local Remote Desktop Users by a GPO on the pool OU).
//
// Password: the admin SUPPLIES it and the account is created "must change at next logon"
// (MustChangePassword), so it's a single-use throwaway — the user replaces it on first
// sign-in and nothing secret is ever returned. It reaches the child PowerShell via an
// ENV VAR (never argv), and the control plane redacts it from the stored job payload on
// completion. Reject control chars upstream (validatePassword) so it can't corrupt env.
type adUserSpec struct {
	Sam                string   `json:"sam"`
	Upn                string   `json:"upn"`
	DisplayName        string   `json:"displayName"`
	UserOu             string   `json:"userOu"`
	Password           string   `json:"password"`
	MustChangePassword bool     `json:"mustChangePassword"`
	Groups             []string `json:"groups"`
}

// adGroupSpec rides a create_ad_group job: a per-pool AD SECURITY group the admin then
// GPO-maps (one-time) to the pool desktops' local "Remote Desktop Users". Name is the
// sAMAccountName + CN; Ou is the DN of the OU it's created in.
type adGroupSpec struct {
	Name string `json:"name"`
	Ou   string `json:"ou"`
}

// adMemberSpec rides add_ad_group_member / remove_ad_group_member: put an existing user
// (by sAMAccountName) into / out of a grant group (by DN). Used to (un)assign a user to a
// pool after creation — the create path already seeds initial groups inline.
type adMemberSpec struct {
	GroupDn string `json:"groupDn"`
	Sam     string `json:"sam"`
}

type cloneSpec struct {
	GoldenPath string `json:"goldenPath"`
	VmName     string `json:"vmName"`
	Domain     string `json:"domain"`
	MachineOu  string `json:"machineOu"`
	Cpu        int    `json:"cpu"`
	MemoryMB   int    `json:"memoryMb"`
	Generation int    `json:"generation"`
	VlanID     int    `json:"vlanId"`
}
