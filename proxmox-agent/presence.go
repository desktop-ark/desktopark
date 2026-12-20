package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ──────────────────────────── Session presence prober (READ-ONLY) ────────────────────────────
//
// The Proxmox analogue of hyperv-remote-agent/presence.go — but ACTUALLY ENABLED, because QGA
// runs in-guest as SYSTEM (no guest credential, the exact thing that kept Hyper-V's dormant).
//
// A self-contained loop that keeps the control plane's "who's actually signed in" data fresh:
// pull the stalest desktops from /session-probes, quser each via QGA, report on /session-results.
// DELIBERATELY isolated from the worker/job queue — it starts NO jobs and NEVER triggers
// recycle/lease/reconcile/power. Pure observability: the GROUND-TRUTH feed the broker's
// optimistic assign/recycle gets reconciled against (that reclaim lives server-side, separately).
//
// Gated by AGENT_SESSION_PROBE_ENABLED. OS usernames end-to-end (no AD email).

type sessionProber struct {
	a              *agent
	webURL         string
	internalSecret string
	workspace      string
	dbIdentifier   string
	clusterID      string // routing key; set in startBackgroundWorkers before run()
	interval       time.Duration
	batchMax       int
	client         *http.Client
}

// newSessionProber builds the prober from env, or (nil,false) when disabled. Fail loud if
// enabled but misconfigured (no silent fallback on critical config).
func newSessionProber(a *agent) (*sessionProber, bool) {
	enabled, _ := strconv.ParseBool(os.Getenv("AGENT_SESSION_PROBE_ENABLED"))
	if !enabled {
		return nil, false
	}
	webURL := os.Getenv("AGENT_WEB_URL")
	secret := os.Getenv("AGENT_INTERNAL_SECRET")
	workspace := os.Getenv("AGENT_WORKSPACE")
	dbID := os.Getenv("AGENT_DB_IDENTIFIER")
	if webURL == "" || secret == "" || workspace == "" || dbID == "" {
		log.Fatal("[PROXMOX-AGENT] FATAL: AGENT_SESSION_PROBE_ENABLED=true requires " +
			"AGENT_WEB_URL, AGENT_INTERNAL_SECRET, AGENT_WORKSPACE, AGENT_DB_IDENTIFIER")
	}
	interval := time.Duration(SessionProbeIntervalSecs) * time.Second
	if v := os.Getenv("AGENT_SESSION_PROBE_INTERVAL_SECS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			interval = time.Duration(n) * time.Second
		}
	}
	return &sessionProber{
		a:              a,
		webURL:         strings.TrimRight(webURL, "/"),
		internalSecret: secret,
		workspace:      workspace,
		dbIdentifier:   dbID,
		interval:       interval,
		batchMax:       SessionProbeBatchMax,
		client:         &http.Client{Timeout: 30 * time.Second},
	}, true
}

// run is the prober loop; blocks until ctx is cancelled. Steady cadence — presence should
// refresh predictably, not back off.
func (sp *sessionProber) run(ctx context.Context) {
	logLine("info", fmt.Sprintf("session prober started (web=%s cadence=%s batch=%d)", sp.webURL, sp.interval, sp.batchMax), nil)
	for {
		sp.tick(ctx)
		if ctx.Err() != nil {
			logLine("info", "session prober stopped", nil)
			return
		}
		select {
		case <-ctx.Done():
			logLine("info", "session prober stopped", nil)
			return
		case <-time.After(sp.interval):
		}
	}
}

// tick does one rolling refresh: fetch the stalest batch, quser each, report. Best-effort at
// every step — a blip just waits for the next tick (nothing depends on it).
func (sp *sessionProber) tick(ctx context.Context) {
	targets, err := sp.fetchStale(ctx)
	if err != nil {
		logLine("warn", "session prober: fetch stale failed", map[string]any{"error": err.Error()})
		return
	}
	if len(targets) == 0 {
		return
	}
	results := sp.probe(ctx, targets)
	if len(results) == 0 {
		return
	}
	if err := sp.report(ctx, results); err != nil {
		logLine("warn", "session prober: report failed", map[string]any{"error": err.Error(), "count": len(results)})
		return
	}
	logLine("info", "session prober: batch reported", map[string]any{"probed": len(results)})
}

type probeTarget struct {
	VmId      string `json:"vmId"`
	DesktopId string `json:"desktopId"`
}

func (sp *sessionProber) fetchStale(ctx context.Context) ([]probeTarget, error) {
	body := map[string]any{
		"dbIdentifier": sp.dbIdentifier,
		"workspace":    sp.workspace,
		"clusterId":    sp.clusterID,
		"max":          sp.batchMax,
	}
	var resp struct {
		Targets []probeTarget `json:"targets"`
	}
	if err := sp.post(ctx, "/api/internal/vdi/session-probes", body, &resp); err != nil {
		return nil, err
	}
	return resp.Targets, nil
}

type sessionResult struct {
	VmId  string  `json:"vmId"`
	User  *string `json:"user"`  // nil = nobody signed in / probe found no session
	State string  `json:"state"` // Active | Disc | none | unknown
	// How long the session has been idle, in minutes. For a DISCONNECTED ('Disc') session
	// this is effectively time-since-disconnect, which is the number the recycle decision
	// actually needs — quser has been reporting it all along and we were dropping it on the
	// floor. nil = unknown/not applicable (no session, or an unparseable idle field); a nil
	// here must never be read as 0, or "idle unknown" would look like "just now active".
	IdleMinutes *int `json:"idleMinutes"`
}

// probe quser's each target via QGA with bounded concurrency. ONE cluster-resources fetch builds
// a vmid→node map so we don't resolveNode per VM. A failed probe (Off VM, QGA not answering, VM
// gone) still yields a result ('unknown', no user) so the desktop rotates out — never retried,
// never an action.
func (sp *sessionProber) probe(ctx context.Context, targets []probeTarget) []sessionResult {
	nodeByVmid, err := sp.a.vmidNodeMap(ctx)
	if err != nil {
		logLine("warn", "session prober: node map failed — skipping this cycle", map[string]any{"error": err.Error()})
		return nil
	}
	sem := make(chan struct{}, SessionProbeConcurrency)
	var wg sync.WaitGroup
	var mu sync.Mutex
	results := make([]sessionResult, 0, len(targets))
	for _, t := range targets {
		if ctx.Err() != nil {
			break
		}
		vmid, err := strconv.Atoi(strings.TrimSpace(t.VmId))
		if err != nil {
			continue
		}
		node := nodeByVmid[vmid]
		wg.Add(1)
		sem <- struct{}{}
		go func(vmIdStr string, vmid int, node string) {
			defer wg.Done()
			defer func() { <-sem }()
			res := sessionResult{VmId: vmIdStr}
			if node == "" {
				res.State = "unknown" // VM not in the current cluster snapshot
			} else if sessions, err := sp.a.listGuestSessions(ctx, node, vmid); err != nil {
				res.State = "unknown" // Off / QGA not answering
			} else {
				res.User, res.State, res.IdleMinutes = pickPrimarySession(sessions)
			}
			mu.Lock()
			results = append(results, res)
			mu.Unlock()
		}(t.VmId, vmid, node)
	}
	wg.Wait()
	return results
}

// pickPrimarySession reduces a guest's sessions to one presence answer: prefer an ACTIVE session
// (someone really at the desktop), else the first (disconnected) one, else nobody. The username
// is the OS username as reported by quser, and the idle time comes back with it — for a 'Disc'
// session that is how long the user has been gone, which is the whole basis of the recycle
// decision upstream.
func pickPrimarySession(sessions []SessionInfo) (*string, string, *int) {
	if len(sessions) == 0 {
		return nil, "none", nil
	}
	chosen := sessions[0]
	for _, s := range sessions {
		if strings.EqualFold(s.State, "Active") {
			chosen = s
			break
		}
	}
	idle := parseQuserIdleMinutes(chosen.IdleTime)
	u := strings.TrimSpace(chosen.Username)
	if u == "" {
		return nil, chosen.State, idle
	}
	return &u, chosen.State, idle
}

// parseQuserIdleMinutes turns quser's IDLE TIME column into minutes. quser emits four shapes,
// and this handles all of them because getting it wrong in the wrong direction recycles a live
// desktop:
//
//	"." or "none"  → 0    (at the console / actively using it)
//	"7"            → 7    (minutes)
//	"1:23"         → 83   (hours:minutes)
//	"2+03:15"      → 3075 (days+hours:minutes)
//
// Returns nil for anything it does not recognise — deliberately NOT 0. A malformed idle field
// means "we don't know how long they've been gone", and the caller must treat that as "not
// eligible for recycle" rather than "idle for zero minutes", which would read as freshly active
// and is the safe direction to be wrong in.
func parseQuserIdleMinutes(raw string) *int {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil
	}
	if s == "." || strings.EqualFold(s, "none") {
		zero := 0
		return &zero
	}
	days := 0
	if i := strings.Index(s, "+"); i >= 0 {
		d, err := strconv.Atoi(strings.TrimSpace(s[:i]))
		if err != nil {
			return nil
		}
		days = d
		s = strings.TrimSpace(s[i+1:])
	}
	var mins int
	if i := strings.Index(s, ":"); i >= 0 {
		h, err := strconv.Atoi(strings.TrimSpace(s[:i]))
		if err != nil {
			return nil
		}
		m, err := strconv.Atoi(strings.TrimSpace(s[i+1:]))
		if err != nil {
			return nil
		}
		mins = h*60 + m
	} else {
		m, err := strconv.Atoi(s)
		if err != nil {
			return nil
		}
		mins = m
	}
	total := days*24*60 + mins
	if total < 0 {
		return nil
	}
	return &total
}

func (sp *sessionProber) report(ctx context.Context, results []sessionResult) error {
	body := map[string]any{
		"dbIdentifier": sp.dbIdentifier,
		"workspace":    sp.workspace,
		"clusterId":    sp.clusterID, // scope the write to THIS cluster (Proxmox vmIds are cluster-local)
		"results":      results,
	}
	return sp.post(ctx, "/api/internal/vdi/session-results", body, nil)
}

// post is a small self-contained outbound helper (the prober stays independent of the worker's
// post/retry machinery). Best-effort: on any error the caller just waits for the next tick.
func (sp *sessionProber) post(ctx context.Context, path string, body any, out any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sp.webURL+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-internal-secret", sp.internalSecret)
	resp, err := sp.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("POST %s -> HTTP %d", path, resp.StatusCode)
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}
