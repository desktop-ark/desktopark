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

// ╔══════════════════════════════════════════════════════════════════════════════════════╗
// ║ DISABLED / DORMANT (2026-07). This file compiles but is intentionally NOT wired in —   ║
// ║ see startBackgroundWorkers (main.go) and the -session-probe flag (service_windows.go), ║
// ║ both commented out.                                                                    ║
// ║                                                                                        ║
// ║ WHY WE DIDN'T USE IT: it reads who's logged in with `quser` over PowerShell Direct,    ║
// ║ which requires a GUEST credential — either a dedicated local-admin SERVICE ACCOUNT on   ║
// ║ the desktops, or a KVP publisher pushed by GPO. We chose not to take on that guest-side ║
// ║ footprint (new service user / GPO change). The direction instead is an OS-level kick-   ║
// ║ safeguard (make RDP refuse-to-take-over an occupied desktop at connect time), which     ║
// ║ needs no guest cred and no GPO. Preserved intact for a possible future revisit —        ║
// ║ re-enable by restoring the blocks in main.go + service_windows.go.                      ║
// ╚══════════════════════════════════════════════════════════════════════════════════════╝
//
// ──────────────────────────── Session presence prober (READ-ONLY) ────────────────────────────
//
// A self-contained loop that keeps the control plane's "who's actually logged in" data fresh.
// DELIBERATELY isolated from the worker/job queue: it pulls the stalest desktops from a
// dedicated endpoint, runs quser (PowerShell Direct) against each, and reports who's signed
// in on a second endpoint. It reuses listGuestSessions (sessions.go) and NOTHING else — it
// starts no jobs, and NEVER triggers recycle / lease / reconcile / power. Pure observability.
//
// Rolling refresh: the control plane hands back whichever desktops were checked longest ago
// (session_checked_at ASC), so every desktop cycles through eventually. Freshness at any
// instant is bounded by full-cycle time (fleet size / probe rate) — fine for a dashboard.
//
// Gated by AGENT_SESSION_PROBE_ENABLED. Shares the same web config as the worker, but runs on
// its OWN goroutine + OWN endpoints so the two can never entangle.

type sessionProber struct {
	a              *agent
	webURL         string
	internalSecret string
	workspace      string
	dbIdentifier   string
	clusterID      string // set once in main, before run() (matches the worker's routing key)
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
		log.Fatal("[HYPERV-AGENT] FATAL: AGENT_SESSION_PROBE_ENABLED=true requires " +
			"AGENT_WEB_URL, AGENT_INTERNAL_SECRET, AGENT_WORKSPACE, AGENT_DB_IDENTIFIER")
	}
	return &sessionProber{
		a:              a,
		webURL:         strings.TrimRight(webURL, "/"),
		internalSecret: secret,
		workspace:      workspace,
		dbIdentifier:   dbID,
		interval:       time.Duration(SessionProbeIntervalSecs) * time.Second,
		batchMax:       SessionProbeBatchMax,
		client:         &http.Client{Timeout: 30 * time.Second},
	}, true
}

// run is the prober loop; blocks until ctx is cancelled. No adaptive cadence — a steady,
// modest tick, since presence should refresh predictably rather than back off when idle.
func (sp *sessionProber) run(ctx context.Context) {
	if !sp.a.guestCredsConfigured {
		// quser needs the guest admin cred (PowerShell Direct). Without it the prober can do
		// nothing — say so loudly rather than spin uselessly.
		logLine("warn", "session prober DISABLED — guest credentials not configured (set AGENT_GUEST_ADMIN_USER/PASS)", nil)
		return
	}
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

// tick does one rolling refresh: fetch the stalest batch, quser each, report the results.
// Best-effort at every step — a blip just waits for the next tick (nothing depends on it).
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
	logLine("debug", "session prober: batch reported", map[string]any{"probed": len(results)})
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
	State string  `json:"state"` // Active | Disc | none | unknown | ...
}

// probe runs quser against each target with bounded concurrency (each is a per-VM PS-Direct
// call). A failed probe (Off VM, no Integration Services, guest not ready) still yields a
// result ('unknown', no user) so the desktop rotates out — it is NEVER retried and NEVER
// treated as an action.
func (sp *sessionProber) probe(ctx context.Context, targets []probeTarget) []sessionResult {
	sem := make(chan struct{}, SessionProbeConcurrency)
	var wg sync.WaitGroup
	var mu sync.Mutex
	results := make([]sessionResult, 0, len(targets))
	for _, t := range targets {
		if ctx.Err() != nil {
			break
		}
		if validateGuid(t.VmId) != nil {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(vmId string) {
			defer wg.Done()
			defer func() { <-sem }()
			res := sessionResult{VmId: vmId}
			sessions, err := sp.a.listGuestSessions(ctx, vmId)
			if err != nil {
				res.State = "unknown"
			} else {
				res.User, res.State = pickPrimarySession(sessions)
			}
			mu.Lock()
			results = append(results, res)
			mu.Unlock()
		}(t.VmId)
	}
	wg.Wait()
	return results
}

// pickPrimarySession reduces a guest's session list to one presence answer: prefer an ACTIVE
// session (someone really at the desktop), else the first (disconnected) one, else nobody.
func pickPrimarySession(sessions []SessionInfo) (*string, string) {
	if len(sessions) == 0 {
		return nil, "none"
	}
	chosen := sessions[0]
	for _, s := range sessions {
		if strings.EqualFold(s.State, "Active") {
			chosen = s
			break
		}
	}
	u := strings.TrimSpace(chosen.Username)
	if u == "" {
		return nil, chosen.State
	}
	return &u, chosen.State
}

func (sp *sessionProber) report(ctx context.Context, results []sessionResult) error {
	body := map[string]any{
		"dbIdentifier": sp.dbIdentifier,
		"workspace":    sp.workspace,
		"clusterId":    sp.clusterID,
		"results":      results,
	}
	return sp.post(ctx, "/api/internal/vdi/session-results", body, nil)
}

// post is a small self-contained outbound helper (the prober stays independent of the
// worker's post/retry machinery). Best-effort: on any error the caller just waits for the
// next tick, so no retry/backoff is needed here.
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
