package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
// Ported from proxmox-agent/worker.go: on a timer, ONE coalesced OUTBOUND check-in to /web —
// shipping the inventory snapshot on reconcile ticks and claiming action jobs (provision /
// delete / power / refresh), executed on persistent slots (jobs.go). Outbound only, so it
// works from behind NAT/DMZ. The control plane owns the DB + decisions; the agent owns the
// appliance account.

const providerName = "morpheus" // stamped on every check-in → /web sets the provider column

type worker struct {
	c              *vmeClient
	webURL         string
	internalSecret string // the cluster's agent machine key (AGENT_INTERNAL_SECRET)
	workspace      string
	dbIdentifier   string
	clusterID      string // routing key: scopes claims + names the wake queue
	minInterval    time.Duration
	maxInterval    time.Duration
	client         *http.Client
	wake           chan struct{} // buffered(1) doorbell rung by the SB listener
	sem            chan struct{} // persistent execution slots (WorkerMaxConcurrent), shared by ALL ticks
	mu             sync.Mutex    // guards inflight
	// inflight: jobs claimed on THIS agent and not yet finished — the duplicate-execution
	// shield (a long provision can outlive the control plane's visibility timeout and be
	// re-offered mid-run). Registered at claim time, removed after execute returns.
	inflight map[string]struct{}
}

// newWorker reads the worker env. Running the worker is this binary's default mode, so every
// value is required — FAIL LOUD, no defaults for identity or credentials.
func newWorker(c *vmeClient) *worker {
	webURL := strings.TrimSpace(os.Getenv("AGENT_WEB_URL"))
	secret := os.Getenv("AGENT_INTERNAL_SECRET")
	workspace := strings.TrimSpace(os.Getenv("AGENT_WORKSPACE"))
	dbID := strings.TrimSpace(os.Getenv("AGENT_DB_IDENTIFIER"))
	clusterID := strings.TrimSpace(os.Getenv("AGENT_CLUSTER_ID"))
	if webURL == "" || secret == "" || workspace == "" || dbID == "" || clusterID == "" {
		log.Fatal("[MORPHEUS-AGENT] FATAL: the worker requires AGENT_WEB_URL, AGENT_INTERNAL_SECRET, AGENT_WORKSPACE, AGENT_DB_IDENTIFIER and AGENT_CLUSTER_ID (copy the env block shown when you mint the agent key)")
	}
	if !strings.HasPrefix(webURL, "https://") && !strings.HasPrefix(webURL, "http://localhost") && !strings.HasPrefix(webURL, "http://127.0.0.1") {
		// The machine key rides every call — cleartext only for a local control plane.
		log.Fatalf("[MORPHEUS-AGENT] FATAL: AGENT_WEB_URL must be https:// (got %q)", webURL)
	}
	minInterval := time.Duration(WorkerIntervalSecs) * time.Second
	if v := os.Getenv("AGENT_WORKER_INTERVAL_SECS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			log.Fatalf("[MORPHEUS-AGENT] FATAL: AGENT_WORKER_INTERVAL_SECS must be a positive integer (got %q)", v)
		}
		minInterval = time.Duration(n) * time.Second
	}
	maxInterval := time.Duration(WorkerIdleBackoffMaxSecs) * time.Second
	if maxInterval < minInterval {
		maxInterval = minInterval
	}
	return &worker{
		c:              c,
		webURL:         strings.TrimRight(webURL, "/"),
		internalSecret: secret,
		workspace:      workspace,
		dbIdentifier:   dbID,
		clusterID:      clusterID,
		minInterval:    minInterval,
		maxInterval:    maxInterval,
		client:         &http.Client{Timeout: ControlPlaneTimeout},
		wake:           make(chan struct{}, 1),
		sem:            make(chan struct{}, WorkerMaxConcurrent),
		inflight:       make(map[string]struct{}),
	}
}

// run is the worker loop; blocks until ctx is cancelled. Adaptive cadence: fast while busy,
// backing off toward maxInterval when idle. A wake forces an immediate reconcile.
func (wk *worker) run(ctx context.Context) {
	logLine("info", fmt.Sprintf("worker started (web=%s workspace=%s cluster=%s cadence=%s..%s)", wk.webURL, wk.workspace, wk.clusterID, wk.minInterval, wk.maxInterval), nil)
	go wk.runWakeListener(ctx)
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

// jitter spreads a sleep by ±WorkerIntervalJitterPct around d so the check-in cadence is not
// a fixed metronome (regular intervals are what IPS/DPI "beaconing" heuristics key on).
func jitter(d time.Duration) time.Duration {
	if d <= 0 || WorkerIntervalJitterPct <= 0 {
		return d
	}
	span := int64(d) * int64(WorkerIntervalJitterPct) / 100
	if span <= 0 {
		return d
	}
	return time.Duration(int64(d) + rand.Int63n(2*span+1) - span)
}

// tick performs ONE coalesced check-in and DISPATCHES the returned jobs without waiting for
// them. Claims are capped to the free slots so a job is never claimed just to sit parked.
// Returns true while anything was claimed or is still in flight.
func (wk *worker) tick(ctx context.Context, reconcile bool) bool {
	free := WorkerMaxConcurrent - wk.inflightCount()
	if free < 0 {
		free = 0
	}
	if free == 0 && !reconcile {
		return true // saturated and no snapshot due: a check-in could only hand us jobs we can't start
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
		if !wk.inflightAdd(job.JobID) {
			logLine("warn", "worker: job re-claimed while still in flight on this agent — skipping duplicate execution", map[string]any{"job": job.JobID, "type": job.JobType})
			continue
		}
		go func(j *claimedJob) {
			defer wk.inflightDone(j.JobID)
			select {
			case wk.sem <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-wk.sem }()
			wk.execute(ctx, j)
		}(job)
	}
	return len(jobs) > 0 || wk.inflightCount() > 0
}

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

// ── Control-plane calls (outbound HTTPS, x-internal-secret = the agent machine key) ──

// claimedJob mirrors the control-plane job contract. VmID is the Morpheus instance id as a
// string (the web/report contract) for delete/power jobs.
type claimedJob struct {
	JobID     string                `json:"jobId"`
	JobType   string                `json:"jobType"`
	PoolID    *string               `json:"poolId"`
	DesktopID *string               `json:"desktopId"`
	Spec      *CreateDesktopRequest `json:"spec"`
	VmID      *string               `json:"vmId"`
	// VmName is the name the control plane BELIEVES VmID has. A destroy verifies it against
	// the live instance first; mismatch = refuse and report failure.
	VmName *string  `json:"vmName"`
	VmIDs  []string `json:"vmIds"` // refresh_state: report CURRENT state for these ids
}

// checkin folds reconcile + claim into ONE call and returns a batch of due jobs. On reconcile
// ticks it piggybacks the inventory snapshot + the provider tag.
func (wk *worker) checkin(ctx context.Context, reconcile bool, maxJobs int) ([]claimedJob, error) {
	body := map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"clusterId":    wk.clusterID,
		"provider":     providerName,
		"reconcile":    reconcile,
		"maxJobs":      maxJobs,
	}
	if reconcile {
		if snap, err := wk.c.gatherSnapshot(ctx); err != nil {
			logLine("warn", "worker: snapshot gather failed (checking in without it)", map[string]any{"error": err.Error()})
		} else {
			body["snapshot"] = snap
		}
	}
	// Jobs decode one at a time: a single malformed job is reported failed on its own
	// instead of failing the whole batch's decode (which would stall every job behind it).
	var resp struct {
		Jobs      []json.RawMessage  `json:"jobs"`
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
			return wk.decodeJobs(ctx, resp.Jobs), nil
		}
		if !retryable(err) {
			return nil, err
		}
		logLine("warn", "worker: check-in failed, retrying", map[string]any{"attempt": attempt + 1, "error": err.Error()})
	}
	return nil, err
}

func (wk *worker) decodeJobs(ctx context.Context, raw []json.RawMessage) []claimedJob {
	jobs := make([]claimedJob, 0, len(raw))
	for _, r := range raw {
		var j claimedJob
		if err := json.Unmarshal(r, &j); err != nil {
			var id struct {
				JobID string `json:"jobId"`
			}
			_ = json.Unmarshal(r, &id)
			logLine("error", "worker: malformed job in check-in response", map[string]any{"job": id.JobID, "error": err.Error()})
			if id.JobID != "" {
				wk.report(ctx, id.JobID, false, "", "", "agent could not parse the job: "+err.Error())
			}
			continue
		}
		jobs = append(jobs, j)
	}
	logLine("info", "check-in jobs claimed", map[string]any{"jobs": len(jobs)})
	return jobs
}

// poolProvisionRow is /web's per-pool provisioning decision for this tick.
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

// logProvisionDecisions prints ONE line per pool explaining why it is (or is not) creating —
// the answer to "I bumped the target and nothing happened", right here in the agent log.
func logProvisionDecisions(rows []poolProvisionRow) {
	for _, r := range rows {
		level := "info"
		switch r.Reason {
		case "disabled", "at_capacity", "low_storage", "low_memory", "not_found":
			level = "warn"
		}
		logLine(level, "reconcile: "+r.Message, map[string]any{
			"pool": r.Name, "reason": r.Reason, "created": r.Created,
			"ready": r.Ready, "inflight": r.Inflight, "total": r.Total, "target": r.Target,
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

// reportRefresh delivers a refresh_state result: the CURRENT state of the requested
// instances (the subset that still exists), patched straight into the live snapshot.
func (wk *worker) reportRefresh(ctx context.Context, jobID string, vms []snapshotVm) {
	wk.postReport(ctx, jobID, map[string]any{
		"dbIdentifier": wk.dbIdentifier,
		"workspace":    wk.workspace,
		"jobId":        jobID,
		"success":      true,
		"vms":          vms,
	})
}

// postReport is the durable delivery of a job-result: /web learns the outcome ONLY from
// this. Retry with backoff; log LOUD on permanent rejection or exhaustion.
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

// post is the one control-plane HTTP call. Logged as [API CALL] with path, status and
// duration; the machine key is never logged.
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
	start := time.Now()
	resp, err := wk.client.Do(req)
	if err != nil {
		apiLog("error", "POST "+path, map[string]any{"ms": time.Since(start).Milliseconds(), "error": err.Error()})
		return err
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, MaxControlPlaneResponseBytes+1))
	apiLog(levelFor(resp.StatusCode), "POST "+path, map[string]any{"status": resp.StatusCode, "ms": time.Since(start).Milliseconds(), "bytes": len(raw)})
	if resp.StatusCode >= 300 {
		return &httpError{status: resp.StatusCode, path: path}
	}
	if readErr != nil {
		return readErr
	}
	if len(raw) > MaxControlPlaneResponseBytes {
		return fmt.Errorf("POST %s: response exceeds MaxControlPlaneResponseBytes", path)
	}
	if out != nil {
		return json.Unmarshal(raw, out)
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
