package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"time"
)

// ──────────────────────────── Central log shipping ────────────────────────────
//
// Mirrors every logLine() to the ingest gateway (POST /ingest/logs.app.v1) so all
// nodes' agent logs land in ONE place instead of being trapped in each host's
// agent.log — otherwise multi-node ops is flying blind.
//
// Hard rules:
//   - NON-BLOCKING: a bounded channel drops the oldest-unsent line on overflow, so
//     logging can never stall the agent's hot paths (clone/check-in).
//   - NEVER logs via logLine() (that would recurse infinitely) — failures are silent;
//     the local agent.log is still the durable copy.
//   - Best-effort delivery: a dropped batch is acceptable, the file is the source of truth.
//
// Enabled only when AGENT_INGEST_URL + AGENT_INGEST_API_KEY are both set (install
// with --ingest-url / --ingest-api-key); absent → shipper is nil and logging is local-only.

var shipper *logShipper

// logEvent matches the gateway's vm-logs (syslog-shaped) format: ISO-8601 timestamp
// + origin hostname + a LOW-cardinality unit label + syslog priority + the message.
type logEvent struct {
	Timestamp        string `json:"timestamp"`                   // ISO-8601 UTC
	Hostname         string `json:"hostname"`                    // origin node
	Unit             string `json:"unit"`                        // stable app name (filter label, keep cardinality low)
	SyslogIdentifier string `json:"syslog_identifier,omitempty"` // optional subcomponent; defaults to unit
	Priority         string `json:"priority"`                    // syslog 0–7 as string (3=err,4=warn,6=info,7=debug)
	Message          string `json:"message"`
}

type logShipper struct {
	url     string // gateway base, e.g. https://ingest.example.com
	apiKey  string
	logType  string // gateway log_type path segment — MUST be allowlisted (LOG_TYPE_TOPICS)
	hostname string // this node — the per-line origin
	unit     string // stable app label (constant across nodes; keep cardinality low)
	ch       chan logEvent
	client   *http.Client
}

func newLogShipper() *logShipper {
	url := os.Getenv("AGENT_INGEST_URL")
	key := os.Getenv("AGENT_INGEST_API_KEY")
	if url == "" || key == "" {
		return nil // not configured → local-only logging
	}
	// log_type must be a key in the gateway's LOG_TYPE_TOPICS allowlist (an unknown
	// type is rejected 400). Default to the host-logs bucket; override via env.
	logType := os.Getenv("AGENT_INGEST_LOG_TYPE")
	if logType == "" {
		logType = "vm-logs"
	}
	host, _ := os.Hostname()
	return &logShipper{
		url:      strings.TrimRight(url, "/"),
		apiKey:   key,
		logType:  logType,
		hostname: host,
		unit:     "hyperv-remote-agent",
		ch:       make(chan logEvent, LogShipBufferSize),
		client:   &http.Client{Timeout: 15 * time.Second},
	}
}

// enqueue NEVER blocks: a full buffer drops the line rather than stalling the caller.
func (s *logShipper) enqueue(e logEvent) {
	select {
	case s.ch <- e:
	default: // buffer full — drop (logging must not block the agent)
	}
}

// run batches buffered events and flushes on a timer or when a batch fills.
func (s *logShipper) run(ctx context.Context) {
	batch := make([]logEvent, 0, LogShipBatchMax)
	ticker := time.NewTicker(time.Duration(LogShipFlushSecs) * time.Second)
	defer ticker.Stop()
	flush := func() {
		if len(batch) == 0 {
			return
		}
		s.post(ctx, batch)
		batch = batch[:0]
	}
	for {
		select {
		case <-ctx.Done():
			flush()
			return
		case e := <-s.ch:
			batch = append(batch, e)
			if len(batch) >= LogShipBatchMax {
				flush()
			}
		case <-ticker.C:
			flush()
		}
	}
}

// post sends one batch as a JSON array to /ingest/logs.app.v1. Best-effort and
// SILENT on failure (no logLine — that would recurse).
func (s *logShipper) post(ctx context.Context, batch []logEvent) {
	b, err := json.Marshal(batch)
	if err != nil {
		return
	}
	reqCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, s.url+"/ingest/"+s.logType, bytes.NewReader(b))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-api-key", s.apiKey)
	resp, err := s.client.Do(req)
	if err != nil {
		return
	}
	resp.Body.Close()
}

// levelToPriority maps the agent's level to a syslog priority string (0–7).
func levelToPriority(level string) string {
	switch strings.ToLower(level) {
	case "fatal":
		return "2" // crit
	case "error":
		return "3" // err
	case "warn", "warning":
		return "4" // warning
	case "debug":
		return "7" // debug
	default:
		return "6" // info
	}
}
