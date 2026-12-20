package main

import (
	"bytes"
	"encoding/json"
	"log"
	"os"
	"sort"
	"strings"
	"time"
)

// logLine writes a structured log line matching the dmz-relay format.
//
//	[HYPERV-AGENT] 2024-01-15T10:30:00Z [INFO] message {"key":"val"}
func logLine(level, msg string, extra map[string]any) {
	ts := time.Now().UTC().Format(time.RFC3339Nano)
	extraStr := ""
	if len(extra) > 0 {
		extraStr = " " + jsonMap(extra)
	}
	log.Printf("[HYPERV-AGENT] %s [%s] %s%s", ts, strings.ToUpper(level), msg, extraStr)

	// Mirror to the central ingest gateway (best-effort, non-blocking, never recurses).
	if shipper != nil {
		full := msg + extraStr // fold the structured extra into the message line
		if len(full) > 8192 {
			full = full[:8192]
		}
		shipper.enqueue(logEvent{
			Timestamp: ts,
			Hostname:  shipper.hostname,
			Unit:      shipper.unit,
			Priority:  levelToPriority(level),
			Message:   full,
		})
	}
}

// jsonMap produces deterministic JSON with sorted keys for stable logging.
func jsonMap(m map[string]any) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, k := range keys {
		if i > 0 {
			buf.WriteByte(',')
		}
		kb, _ := json.Marshal(k)
		buf.Write(kb)
		buf.WriteByte(':')
		vb, _ := json.Marshal(m[k])
		buf.Write(vb)
	}
	buf.WriteByte('}')
	return buf.String()
}

// envOr returns the environment variable value or a fallback.
func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
