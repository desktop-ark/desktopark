package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ──────────────────────────── Pool worker (control-plane consumer) ────────────────────────────
//
// Mirrors hyperv-remote-agent/worker.go: an in-process goroutine (same binary as the HTTP
// server) that, on a timer, does ONE coalesced OUTBOUND check-in to /web — shipping the
// Proxmox host-health snapshot on reconcile ticks and draining any action jobs (clone /
// delete / power) via the SAME createDesktop()/deleteVM() the HTTP handlers use. Outbound
// only, so it works from behind NAT/DMZ. The control plane owns the DB + decisions; the
// agent owns the Proxmox API token.

const providerName = "proxmox" // stamped on every check-in → /web sets the provider column

type worker struct {
	a              *agent
	webURL         string
	internalSecret string
	workspace      string
	dbIdentifier   string
	minInterval    time.Duration
	maxInterval    time.Duration
	client         *http.Client
	wake           chan struct{} // buffered(1) doorbell rung by the SB listener
	clusterID      string        // routing key: scopes claims + names the wake queue
	sem            chan struct{} // persistent execution slots (WorkerMaxConcurrent), shared by ALL ticks
	mu             sync.Mutex    // guards inflight
	// inflight is the jobIDs claimed on THIS agent and not yet finished. It is the
	// duplicate-execution shield: once the loop no longer blocks on a running batch,
	// the agent can check in DURING a long clone — and a job past the control plane's
	// visibility timeout would be re-offered to us mid-run. Registered at CLAIM time
	// (before dispatch), removed only after execute returns.
	inflight map[string]struct{}
}

// startBackgroundWorkers launches the worker + optional SB wake listener. No-op unless
// AGENT_WORKER_ENABLED=true (then the rest of the worker env is required — fail loud).
func startBackgroundWorkers(ctx context.Context, a *agent) {
	wk, workerOK := newWorker(a)
	sp, proberOK := newSessionProber(a)
	if !workerOK && !proberOK {
		logLine("info", "pool worker + session prober DISABLED (AGENT_WORKER_ENABLED / AGENT_SESSION_PROBE_ENABLED unset) — direct HTTP API only", nil)
		return
	}
	// Resolve the cluster identity ONCE — worker, wake listener, and prober share the routing key.
	clusterID := a.resolveClusterID(ctx)
	logLine("info", "worker cluster identity", map[string]any{"clusterID": clusterID})
	if workerOK {
		wk.clusterID = clusterID
		go wk.run(ctx)
		go wk.runWakeListener(ctx)
	}
	if proberOK {
		sp.clusterID = clusterID
		logLine("info", "session prober enabled", map[string]any{"clusterID": clusterID})
		go sp.run(ctx)
	}
}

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
		log.Fatal("[PROXMOX-AGENT] FATAL: AGENT_WORKER_ENABLED=true requires AGENT_WEB_URL, AGENT_INTERNAL_SECRET, AGENT_WORKSPACE, AGENT_DB_IDENTIFIER")
	}
	minInterval := time.Duration(WorkerIntervalSecs) * time.Second
	if v := os.Getenv("AGENT_WORKER_INTERVAL_SECS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			minInterval = time.Duration(n) * time.Second
		}
	}
	maxInterval := time.Duration(WorkerIdleBackoffMaxSecs) * time.Second
	if maxInterval < minInterval {
		maxInterval = minInterval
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
		sem:            make(chan struct{}, WorkerMaxConcurrent),
		inflight:       make(map[string]struct{}),
	}, true
}

// resolveClusterID is the stable routing key. Env override → Proxmox cluster name (from
// /cluster/status) → the default node (standalone, no cluster).
func (a *agent) resolveClusterID(ctx context.Context) string {
	if id := strings.TrimSpace(os.Getenv("AGENT_CLUSTER_ID")); id != "" {
		return id
	}
	name, err := a.px.clusterName(ctx)
	if err != nil {
		logLine("warn", "resolveClusterID: /cluster/status failed — using PROXMOX_NODE as cluster id", map[string]any{"error": err.Error()})
		return a.defaultNode
	}
	if name == "" {
		return a.defaultNode
	}
	return name
}

// run is the worker loop; blocks until ctx is cancelled. Adaptive cadence: fast while
// busy, backing off toward maxInterval when idle. A wake forces an immediate reconcile.
func (wk *worker) run(ctx context.Context) {
	logLine("info", fmt.Sprintf("worker started (web=%s workspace=%s cadence=%s..%s)", wk.webURL, wk.workspace, wk.minInterval, wk.maxInterval), nil)
	interval := wk.minInterval
	var ticks uint64
	forceReconcile := false
	for {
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
		case <-time.After(jitter(interval)):
		case <-wk.wake:
			forceReconcile = true
			interval = wk.minInterval
		}
	}
}

// jitter spreads a sleep by ±WorkerIntervalJitterPct around d so the check-in
// cadence is NOT a fixed metronome — regular, identical intervals are exactly what
// IPS/DPI "beaconing" heuristics key on. The backoff STATE (interval) stays clean
// and deterministic; only the actual wait wobbles, and the average stays at d.
func jitter(d time.Duration) time.Duration {
	if d <= 0 || WorkerIntervalJitterPct <= 0 {
		return d
	}
	span := int64(d) * int64(WorkerIntervalJitterPct) / 100 // half-width of the window
	if span <= 0 {
		return d
	}
	return time.Duration(int64(d) + rand.Int63n(2*span+1) - span) // uniform in [d-span, d+span]
}

// tick performs ONE coalesced check-in (ships the snapshot on reconcile ticks) and
// DISPATCHES any returned jobs — it never waits for them. Jobs execute on the worker's
// PERSISTENT slots (wk.sem), so one slow clone can no longer block the loop: later
// ticks keep claiming, and a delete clicked mid-clone runs within a tick instead of
// behind the whole batch (the old wg.Wait() head-of-line stall).
//
// Claims are capped to the FREE slots so a job is never claimed just to sit parked
// locally in 'running' — parked jobs would burn their visibility window and re-order
// the queue's priority. Returns true while anything was claimed or is still in flight
// (keeps the fast cadence until the work actually drains).
func (wk *worker) tick(ctx context.Context, reconcile bool) bool {
	free := WorkerMaxConcurrent - wk.inflightCount()
	if free < 0 {
		free = 0
	}
	if free == 0 && !reconcile {
		// Saturated and no snapshot due: a check-in could only hand us jobs we can't
		// start. Skip it — results flow from the job goroutines, the next tick claims.
		return true
	}
	maxJobs := free
	if maxJobs > WorkerCheckinMaxJobs {
		maxJobs = WorkerCheckinMaxJobs
	}
	jobs, err := wk.checkin(ctx, reconcile, maxJobs)
	if err != nil {
		logLine("warn", "worker check-in failed", map[string]any{"error": err.Error()})
		return wk.inflightCount() > 0
	}
	for i := range jobs {
		job := &jobs[i]
		// Register at CLAIM time, before dispatch. If the control plane re-offers a job
		// this agent is still running (the visibility-timeout reclaim exists for CRASHED
		// agents, but past the window it would also re-offer a live >40-min job), skip
		// it — the first execution owns it. This is what makes the unblocked loop unable
		// to duplicate its own clones or race its own deletes.
		if !wk.inflightAdd(job.JobID) {
			logLine("warn", "worker: job re-claimed while still in flight on this agent — skipping duplicate execution", map[string]any{"job": job.JobID, "type": job.JobType})
			continue
		}
		go func(j *claimedJob) {
			defer wk.inflightDone(j.JobID)
			select {
			case wk.sem <- struct{}{}: // effectively immediate: claims are capped to free slots
			case <-ctx.Done():
				return
			}
			defer func() { <-wk.sem }()
			wk.execute(ctx, j)
		}(job)
	}
	return len(jobs) > 0 || wk.inflightCount() > 0
}

// inflightAdd registers a claimed job; false = already tracked (a re-claim of a job
// this agent is still executing — the caller must skip it, never run it twice).
func (wk *worker) inflightAdd(jobID string) bool {
	wk.mu.Lock()
	defer wk.mu.Unlock()
	if _, ok := wk.inflight[jobID]; ok {
		return false
	}
	wk.inflight[jobID] = struct{}{}
	return true
}

func (wk *worker) inflightDone(jobID string) {
	wk.mu.Lock()
	delete(wk.inflight, jobID)
	wk.mu.Unlock()
}

func (wk *worker) inflightCount() int {
	wk.mu.Lock()
	defer wk.mu.Unlock()
	return len(wk.inflight)
}

func (wk *worker) execute(ctx context.Context, job *claimedJob) {
	switch job.JobType {
	case "create_desktop":
		wk.executeCreate(ctx, job)
	case "delete_desktop", "delete_vm":
		wk.executeDelete(ctx, job)
	case "start_vm":
		wk.executeVmAction(ctx, job, "start")
	case "stop_vm", "force_stop_vm":
		wk.executeVmAction(ctx, job, "stop")
	case "refresh_state":
		wk.executeRefreshState(ctx, job)
	default:
		logLine("warn", "worker: unsupported job type", map[string]any{"job": job.JobID, "type": job.JobType})
		wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("unsupported job type %q", job.JobType))
	}
}

// startClonesEnabled reports whether freshly-cloned pool desktops should be powered on when
// domain-join is NOT configured. Default OFF (unset = false) so a target bump can't silently
// boot a swarm of clones that all share the golden's hostname/SID. Set AGENT_START_CLONES=true
// for testing / single clones.
func startClonesEnabled() bool {
	b, _ := strconv.ParseBool(os.Getenv("AGENT_START_CLONES"))
	return b
}

func (wk *worker) executeCreate(ctx context.Context, job *claimedJob) {
	if job.Spec == nil {
		wk.report(ctx, job.JobID, false, "", "", "create_desktop job missing clone spec")
		return
	}
	// Boot policy: domain-join ALWAYS forces a boot (the guest agent must be up for the
	// in-guest rename+join). Otherwise it's opt-in via AGENT_START_CLONES — default OFF so a
	// target bump can't silently power on a swarm of clones that all share the golden's
	// hostname/SID (a name-collision storm on the network). Set it true for testing/single
	// clones; for real multi-clone pools use domain-join so each gets a UNIQUE name.
	jc, joinEnabled := loadJoinConfig()
	job.Spec.Start = joinEnabled || startClonesEnabled()
	logLine("info", "worker: cloning desktop", map[string]any{"job": job.JobID, "template": job.Spec.TemplateId, "name": job.Spec.Name, "join": joinEnabled})
	res, err := wk.a.createDesktop(ctx, *job.Spec)
	if err != nil {
		logLine("error", "worker: clone failed", map[string]any{"job": job.JobID, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	// Specialize in-guest (rename + domain-join + clear WSUS IDs), then it reboots itself.
	if joinEnabled {
		if err := wk.a.specializeDesktop(ctx, res.Node, res.Id, res.Name, jc); err != nil {
			// The clone SUCCEEDED but couldn't be specialized (bad join creds, DNS, etc.). If we
			// leave it, the reconciler's retry allocates a NEW vmid + re-clones under the SAME
			// name → duplicate orphans pile up. Destroy this clone first so each attempt starts
			// clean (best-effort — a failed cleanup is logged loud, not swallowed).
			logLine("error", "worker: specialize failed — destroying the clone so a retry doesn't orphan a duplicate", map[string]any{"job": job.JobID, "id": res.Id, "error": err.Error()})
			if derr := wk.a.deleteVM(ctx, res.Id); derr != nil {
				logLine("error", "worker: cleanup after specialize failure FAILED — VM orphaned, remove it manually", map[string]any{"job": job.JobID, "id": res.Id, "error": derr.Error()})
			}
			wk.report(ctx, job.JobID, false, "", "", "specialize: "+err.Error())
			return
		}
	}
	// NOTE: an IP-readiness gate (wait for the guest to get an IP before marking available)
	// is still deferred — best-effort for now; we report the new VMID on success.
	logLine("info", "worker: clone done", map[string]any{"job": job.JobID, "id": res.Id, "specialized": joinEnabled})
	wk.report(ctx, job.JobID, true, strconv.Itoa(res.Id), "", "")
}

func (wk *worker) executeDelete(ctx context.Context, job *claimedJob) {
	vmid, ok := wk.jobVmid(ctx, job)
	if !ok {
		return
	}
	// LAST GATE before an irreversible destroy: the VM's live name must match the name the
	// control plane expects for this id. A VMID is the hypervisor's to reuse — ours gets
	// recycled onto a different guest the moment it is freed — so acting on the id alone
	// can destroy something that was never ours. Fails CLOSED: any doubt, delete nothing.
	if !wk.verifyVmName(ctx, job, vmid) {
		return
	}
	logLine("info", "worker: deleting desktop", map[string]any{"job": job.JobID, "vmid": vmid})
	if err := wk.a.deleteVM(ctx, vmid); err != nil {
		logLine("error", "worker: delete failed", map[string]any{"job": job.JobID, "vmid": vmid, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	wk.report(ctx, job.JobID, true, *job.VmID, "", "")
}

func (wk *worker) executeVmAction(ctx context.Context, job *claimedJob, action string) {
	vmid, ok := wk.jobVmid(ctx, job)
	if !ok {
		return
	}
	vm, err := wk.a.px.resolveNode(ctx, vmid)
	if err != nil {
		wk.report(ctx, job.JobID, false, "", "", "vm not found")
		return
	}
	// Same stale-VMID hazard as the destroy path, and the check is free here because we
	// already had to resolve the VM. A power action is reversible where a delete is not, so
	// this only refuses when the control plane actually TOLD us a name and it disagrees —
	// rebooting a stranger's VM on a recycled id is still an outage worth refusing.
	if job.VmName != nil && strings.TrimSpace(*job.VmName) != "" {
		if expected := strings.TrimSpace(*job.VmName); !strings.EqualFold(vm.Name, expected) {
			logLine("error", "worker: REFUSING power action — VMID belongs to a DIFFERENT VM than the control plane expects (stale vm_id)", map[string]any{"job": job.JobID, "vmid": vmid, "action": action, "expected": expected, "actual": vm.Name})
			wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("refused: vmid %d is named %q, expected %q — stale vm_id, refusing to act on an unrelated VM", vmid, vm.Name, expected))
			return
		}
	}
	logLine("info", "worker: vm power action", map[string]any{"job": job.JobID, "vmid": vmid, "action": action})
	if err := wk.a.px.powerTask(ctx, vm.Node, vmid, action); err != nil {
		logLine("error", "worker: vm action failed", map[string]any{"job": job.JobID, "vmid": vmid, "action": action, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", err.Error())
		return
	}
	wk.report(ctx, job.JobID, true, *job.VmID, "", "")
}

// jobVmid parses + range-validates the VMID a delete/power job targets, reporting the job
// failed (and returning ok=false) on a missing/bad id so it never spins as 'running'.
func (wk *worker) jobVmid(ctx context.Context, job *claimedJob) (int, bool) {
	if job.VmID == nil || strings.TrimSpace(*job.VmID) == "" {
		wk.report(ctx, job.JobID, false, "", "", job.JobType+" job missing vmId")
		return 0, false
	}
	vmid, err := strconv.Atoi(strings.TrimSpace(*job.VmID))
	if err != nil {
		wk.report(ctx, job.JobID, false, "", "", job.JobType+" job has non-integer vmId")
		return 0, false
	}
	if err := validateVmid(vmid); err != nil {
		wk.report(ctx, job.JobID, false, "", "", job.JobType+" job vmId out of range")
		return 0, false
	}
	return vmid, true
}

// verifyVmName confirms the VM at `vmid` still carries the name the job expects, and reports
// the job FAILED (returning false) if it does not. Called only on the destroy path.
//
// A missing expected name is itself a refusal: an unverifiable destroy is exactly the case
// this exists to stop, so an older control plane that sends no vmName gets an error telling
// it to upgrade rather than a best-effort delete.
func (wk *worker) verifyVmName(ctx context.Context, job *claimedJob, vmid int) bool {
	if job.VmName == nil || strings.TrimSpace(*job.VmName) == "" {
		logLine("error", "worker: REFUSING destroy — job carries no expected vmName to verify against", map[string]any{"job": job.JobID, "vmid": vmid})
		wk.report(ctx, job.JobID, false, "", "", "refused: destroy job carries no expected vmName (cannot verify the target)")
		return false
	}
	expected := strings.TrimSpace(*job.VmName)
	// resolveNode is the same cluster-wide lookup delete/power already use, and it carries
	// the VM's live Name — so verifying costs nothing extra.
	vm, err := wk.a.px.resolveNode(ctx, vmid)
	if errors.Is(err, errVMNotFound) {
		// Already gone. A delete is idempotent: the desired end state is reached, so this is
		// a SUCCESS, and reporting it lets the control plane retire the row instead of
		// retrying forever against a VM that no longer exists.
		logLine("info", "worker: destroy target already absent — nothing to delete", map[string]any{"job": job.JobID, "vmid": vmid, "expected": expected})
		wk.report(ctx, job.JobID, true, strconv.Itoa(vmid), "", "")
		return false
	}
	if err != nil {
		// Cannot read it → cannot verify it → do not destroy it.
		logLine("error", "worker: REFUSING destroy — could not read the VM's current name", map[string]any{"job": job.JobID, "vmid": vmid, "expected": expected, "error": err.Error()})
		wk.report(ctx, job.JobID, false, "", "", "refused: could not verify the target VM's name: "+err.Error())
		return false
	}
	if !strings.EqualFold(vm.Name, expected) {
		// The loud one. This is a stale vm_id pointing at somebody else's VM, and without
		// this gate we would have destroyed it.
		logLine("error", "worker: REFUSING destroy — VMID belongs to a DIFFERENT VM than the control plane expects (stale vm_id; the id was recycled)", map[string]any{"job": job.JobID, "vmid": vmid, "expected": expected, "actual": vm.Name})
		wk.report(ctx, job.JobID, false, "", "", fmt.Sprintf("refused: vmid %d is named %q, expected %q — stale vm_id, refusing to destroy an unrelated VM", vmid, vm.Name, expected))
		return false
	}
	return true
}

// executeRefreshState reports the CURRENT state of a few specific VMs right after a job
// touched them (create/delete/power), so the control plane can patch them into the live
// snapshot in seconds instead of waiting for the next full sweep. A VMID the agent can no
// longer find is simply omitted → the control plane drops it. Best-effort (the full sweep
// backstops); these jobs are hidden from the Activity tab.
func (wk *worker) executeRefreshState(ctx context.Context, job *claimedJob) {
	ids := make([]string, 0, len(job.VmIDs))
	for _, id := range job.VmIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, err := strconv.Atoi(id); err != nil {
			continue // Proxmox VMIDs are integers — skip anything malformed
		}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		wk.report(ctx, job.JobID, false, "", "", "refresh_state job missing valid vmIds")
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

// ── Control-plane calls (outbound HTTPS, x-internal-secret) ──

// checkin folds reconcile + claim into ONE call and returns a batch of due jobs. On
// reconcile ticks it piggybacks the Proxmox host-health snapshot + the provider tag.
// maxJobs is the FREE execution slots (0 = snapshot-only check-in; a pre-upgrade /web
// clamps 0 up to 1 — the one parked job that allows is bounded and dedup-shielded).
func (wk *worker) checkin(ctx context.Context, reconcile bool, maxJobs int) ([]claimedJob, error) {
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"clusterId":    wk.clusterID,
		"provider":     providerName, // /web stamps the provider column from this
		"reconcile":    reconcile,
		"maxJobs":      maxJobs,
	}
	if reconcile {
		if snap, err := wk.a.gatherSnapshot(ctx); err != nil {
			logLine("warn", "worker: snapshot gather failed (checking in without it)", map[string]any{"error": err.Error()})
		} else {
			body["snapshot"] = snap
		}
	}
	var resp struct {
		Jobs      []claimedJob       `json:"jobs"`
		Reconcile []poolProvisionRow `json:"reconcile"`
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
			logProvisionDecisions(resp.Reconcile)
			return resp.Jobs, nil
		}
		if !retryable(err) {
			return nil, err
		}
		logLine("warn", "worker: check-in failed, retrying", map[string]any{"attempt": attempt + 1, "error": err.Error()})
	}
	return nil, err
}

// poolProvisionRow is /web's per-pool provisioning decision for this tick (the check-in
// response's `reconcile` array). Counts + a reason, no secrets.
type poolProvisionRow struct {
	PoolId   string `json:"poolId"`
	Name     string `json:"name"`
	Reason   string `json:"reason"`
	Created  int    `json:"created"`
	Ready    int    `json:"ready"`
	Inflight int    `json:"inflight"`
	Total    int    `json:"total"`
	Target   int    `json:"target"`
	Message  string `json:"message"`
}

// logProvisionDecisions prints ONE line per pool explaining why it is (or is not)
// cloning. This is the answer to "I bumped the target and nothing happened": the reason
// now sits in THIS log next to "snapshot gathered", instead of only in the /web logs.
// A pool that WANTED to create but couldn't logs at WARN so it stands out on a tail.
func logProvisionDecisions(rows []poolProvisionRow) {
	for _, r := range rows {
		level := "info"
		switch r.Reason {
		case "disabled", "at_capacity", "low_storage", "low_memory", "not_found":
			level = "warn" // needs an admin decision — never bury it at info
		}
		logLine(level, "reconcile: "+r.Message, map[string]any{
			"pool": r.Name, "reason": r.Reason, "created": r.Created,
			"ready": r.Ready, "inflight": r.Inflight, "total": r.Total,
			"target": r.Target,
		})
	}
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
	wk.postReport(ctx, jobID, body)
}

// reportRefresh delivers a refresh_state result: the CURRENT state of the requested VMs (the
// subset that still exists). Rides the normal job-result channel with a `vms` field the
// control plane patches straight into the live snapshot (hyperv_cluster_state.vms).
func (wk *worker) reportRefresh(ctx context.Context, jobID string, vms []snapshotVm) {
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"jobId":        jobID,
		"success":      true,
		"vms":          vms,
	}
	wk.postReport(ctx, jobID, body)
}

// postReport is the durable delivery of a job-result: /web learns the outcome ONLY from
// this, so a total failure strands the job 'running'. Retry with backoff; log LOUD on
// permanent rejection or exhaustion.
func (wk *worker) postReport(ctx context.Context, jobID string, body map[string]any) {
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
	detail := ""
	if err != nil {
		detail = err.Error()
	}
	logLine("error", "worker: job-result FAILED after retries — job may be stranded; manual reconcile needed", map[string]any{"job": jobID, "error": detail})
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

// httpError carries the HTTP status so callers can tell a PERMANENT failure (4xx) from a
// TRANSIENT one (5xx / 429 / transport) and never burn retries on a permanent one.
type httpError struct {
	status int
	path   string
}

func (e *httpError) Error() string { return fmt.Sprintf("POST %s -> HTTP %d", e.path, e.status) }

func retryable(err error) bool {
	var he *httpError
	if errors.As(err, &he) {
		return he.status >= 500 || he.status == 429
	}
	return err != nil
}

// claimedJob mirrors the control-plane job contract. For Proxmox, Spec is a clone request
// (templateId + options) and VmID is the target VMID (as a string, matching the web/report
// contract) for delete/power jobs.
type claimedJob struct {
	JobID     string                `json:"jobId"`
	JobType   string                `json:"jobType"`
	PoolID    *string               `json:"poolId"`
	DesktopID *string               `json:"desktopId"`
	Spec      *CreateDesktopRequest `json:"spec"`
	VmID      *string               `json:"vmId"`
	// VmName is the name the control plane BELIEVES VmID has. A destroy verifies it against
	// the live VM first: Proxmox recycles VMIDs onto new guests, so a stale id in the DB can
	// address a VM that was never ours. Mismatch = refuse and report failure.
	VmName    *string               `json:"vmName"`
	VmIDs     []string              `json:"vmIds"` // refresh_state: report CURRENT state for these VMIDs
}

// clusterName returns the Proxmox cluster (datacenter) name from /cluster/status, or ""
// for a standalone node with no cluster configured.
func (c *pxClient) clusterName(ctx context.Context) (string, error) {
	var env struct {
		Data []struct {
			Type string `json:"type"`
			Name string `json:"name"`
		} `json:"data"`
	}
	if err := c.do(ctx, http.MethodGet, "/cluster/status", nil, &env); err != nil {
		return "", err
	}
	for _, it := range env.Data {
		if it.Type == "cluster" {
			return it.Name, nil
		}
	}
	return "", nil
}
