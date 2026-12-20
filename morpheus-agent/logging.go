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

// logLine writes a structured, greppable log line to stderr (stdout stays clean for the
// --discover listing). Errors are logged in full here, server side, never sent anywhere else.
//
//	[MORPHEUS-AGENT] 2026-10-24T10:30:00Z [INFO] message {"key":"val"}
func logLine(level, msg string, extra map[string]any) {
	log.Printf("[MORPHEUS-AGENT] %s [%s] %s%s", nowStamp(), strings.ToUpper(level), msg, extraSuffix(extra))
}

// apiLog marks every outbound appliance call (project rule: "[API CALL]" first, then the
// timestamp). Never pass a token, password or request body in extra.
//
//	[API CALL] 2026-10-24T10:30:00Z [MORPHEUS-AGENT] [INFO] GET /api/zones {"ms":42,"status":200}
func apiLog(level, msg string, extra map[string]any) {
	log.Printf("[API CALL] %s [MORPHEUS-AGENT] [%s] %s%s", nowStamp(), strings.ToUpper(level), msg, extraSuffix(extra))
}

func nowStamp() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func extraSuffix(extra map[string]any) string {
	if len(extra) == 0 {
		return ""
	}
	return " " + jsonMap(extra)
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

// envOr returns the environment variable value or a fallback. Only for NON-critical knobs —
// anything security- or correctness-critical must fail loud when unset instead.
func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
