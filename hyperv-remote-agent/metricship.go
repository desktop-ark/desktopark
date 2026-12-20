package main

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"os"
	"strings"
	"time"
)

// ──────────────────────────── Cluster metric shipping ────────────────────────────
//
// Fans the host snapshot the agent ALREADY gathers (per-node CPU/mem/disk, CSV
// free space, VM state counts) to the ingest gateway's metric topic
// (POST /ingest/vm-metric → logs.vm-metric.v1) so alerting can run on it. No extra
// PowerShell: we reuse the reconcile-tick snapshot that's gathered for /web anyway.
//
// Same rules as the log shipper: best-effort, non-blocking (the POST runs in its
// own goroutine so it never stalls the check-in), silent on failure (metrics are
// observability, not correctness). Enabled when AGENT_INGEST_URL + _API_KEY are set
// — the SAME config as logs. The ingest key's logtypes must include `vm-metric`.

var metricShipper *metricShip

// metricEvent is one flat time-series sample — alerting/TSDB-friendly (metric +
// value + the cluster/scope/name tags to group by). Schema validation is off at the
// gateway, so this shape is ours to define; kept flat + low-cardinality on purpose.
type metricEvent struct {
	Ts      string  `json:"ts"`             // ISO-8601 UTC
	Cluster string  `json:"cluster"`        // cluster id (routing/group tag)
	Scope   string  `json:"scope"`          // node | volume | cluster
	Name    string  `json:"name,omitempty"` // node name / volume name (empty for cluster-level)
	Metric  string  `json:"metric"`         // cpu_percent | mem_used_percent | csv_free_gb | vm_running | ...
	Value   float64 `json:"value"`
	Unit    string  `json:"unit,omitempty"` // percent | gb | count
}

type metricShip struct {
	url        string
	apiKey     string
	metricType string // gateway log_type path segment (allowlisted) — default vm-metric
	client     *http.Client
}

func newMetricShipper() *metricShip {
	url := os.Getenv("AGENT_INGEST_URL")
	key := os.Getenv("AGENT_INGEST_API_KEY")
	if url == "" || key == "" {
		return nil // not configured → no metric shipping (same gate as logs)
	}
	mt := os.Getenv("AGENT_INGEST_METRIC_TYPE")
	if mt == "" {
		mt = "vm-metric"
	}
	return &metricShip{
		url:        strings.TrimRight(url, "/"),
		apiKey:     key,
		metricType: mt,
		client:     &http.Client{Timeout: 15 * time.Second},
	}
}

func round1(f float64) float64 { return math.Round(f*10) / 10 }

// shipSnapshot flattens a gathered host snapshot into metric samples and POSTs them
// (best-effort, in a goroutine). nil-safe on the receiver so callers don't guard.
func (m *metricShip) shipSnapshot(clusterID string, snap *hostSnapshot) {
	if m == nil || snap == nil {
		return
	}
	ts := time.Now().UTC().Format(time.RFC3339)
	ev := make([]metricEvent, 0, 32)
	add := func(scope, name, metric string, value float64, unit string) {
		ev = append(ev, metricEvent{Ts: ts, Cluster: clusterID, Scope: scope, Name: name, Metric: metric, Value: value, Unit: unit})
	}

	// Per-node health.
	for _, n := range snap.Nodes {
		if n.CpuPercent != nil {
			add("node", n.Name, "cpu_percent", *n.CpuPercent, "percent")
		}
		if n.TotalMemMB != nil && n.FreeMemMB != nil && *n.TotalMemMB > 0 {
			usedPct := float64(*n.TotalMemMB-*n.FreeMemMB) / float64(*n.TotalMemMB) * 100
			add("node", n.Name, "mem_used_percent", round1(usedPct), "percent")
		}
		if n.FreeDiskGB != nil {
			add("node", n.Name, "disk_free_gb", float64(*n.FreeDiskGB), "gb")
		}
	}

	// Per-volume (CSV / fixed) capacity — the thing that PausedCritical'd us.
	for _, v := range snap.Volumes {
		add("volume", v.Name, "free_gb", v.FreeGB, "gb")
		add("volume", v.Name, "pct_free", v.PctFree, "percent")
	}

	// Cluster-level VM rollups.
	var running, off, paused, other int
	for _, vm := range snap.Vms {
		switch {
		case strings.HasPrefix(vm.State, "Running"):
			running++
		case strings.Contains(vm.State, "Paused"):
			paused++
		case vm.State == "Off":
			off++
		default:
			other++
		}
	}
	add("cluster", "", "vm_total", float64(len(snap.Vms)), "count")
	add("cluster", "", "vm_running", float64(running), "count")
	add("cluster", "", "vm_off", float64(off), "count")
	add("cluster", "", "vm_paused", float64(paused), "count") // >0 = storage/health problem
	add("cluster", "", "vm_other", float64(other), "count")
	add("cluster", "", "node_count", float64(len(snap.Nodes)), "count")

	go m.post(ev)
}

// post sends one batch to /ingest/{metricType}. Best-effort + SILENT on failure
// (never logs — mirrors the log shipper; metrics must not affect the agent).
func (m *metricShip) post(events []metricEvent) {
	if len(events) == 0 {
		return
	}
	b, err := json.Marshal(events)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.url+"/ingest/"+m.metricType, bytes.NewReader(b))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-api-key", m.apiKey)
	resp, err := m.client.Do(req)
	if err != nil {
		return
	}
	resp.Body.Close()
}
