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

// logLine writes a structured, greppable log line. Errors are logged in full here
// (server side) but NEVER returned to the HTTP client — handlers reply with a
// generic message, matching the project's "no info leak to clients" rule.
//
//	[PROXMOX-AGENT] 2026-07-20T10:30:00Z [INFO] message {"key":"val"}
func logLine(level, msg string, extra map[string]any) {
	ts := time.Now().UTC().Format(time.RFC3339Nano)
	extraStr := ""
	if len(extra) > 0 {
		extraStr = " " + jsonMap(extra)
	}
	log.Printf("[PROXMOX-AGENT] %s [%s] %s%s", ts, strings.ToUpper(level), msg, extraStr)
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
