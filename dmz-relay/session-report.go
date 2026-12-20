// ============================================================================
// Session-event reporting (layer 2) — the relay is the AUTHORITATIVE source for
// connect/disconnect. On each pump open/close we POST to the control plane's
// /api/internal/vdi/tunnel-event, keyed by the token jti. The "close" event is
// what clears zombie sessions that a client never released (crash / closed lid /
// dropped beacon); without it a dead session holds a concurrency slot until the
// inactivity timeout.
// ============================================================================

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

// tunnelEventBody is the payload for POST /api/internal/vdi/tunnel-event.
type tunnelEventBody struct {
	Jti       string `json:"jti"`
	Event     string `json:"event"` // "open" | "close"
	BytesUp   int64  `json:"bytesUp"`
	BytesDown int64  `json:"bytesDown"`
}

// reportTunnelEvent posts a single session open/close event to the control plane.
//
// Fire-and-forget: callers invoke this in a goroutine. It uses its OWN background
// context (the request context is already dead once the pump closes) with a short
// timeout, and is strictly best-effort — a failure only means slower cleanup via
// the expiry backstop, so we log and move on and never block tunnel teardown.
func (r *relay) reportTunnelEvent(jti, event string, bytesUp, bytesDown int64) {
	if r.cfg.WebBaseURL == "" {
		return // reporting disabled — logged loud at startup
	}
	if jti == "" {
		return
	}

	payload, err := json.Marshal(tunnelEventBody{
		Jti:       jti,
		Event:     event,
		BytesUp:   bytesUp,
		BytesDown: bytesDown,
	})
	if err != nil {
		logLine("warn", fmt.Sprintf("session-event marshal failed [%s]: %s", shortID(jti), err), nil)
		return
	}

	url := strings.TrimRight(r.cfg.WebBaseURL, "/") + "/api/internal/vdi/tunnel-event"

	ctx, cancel := context.WithTimeout(context.Background(), r.cfg.WebTimeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		logLine("warn", fmt.Sprintf("session-event request build failed [%s]: %s", shortID(jti), err), nil)
		return
	}
	httpReq.Header.Set("Content-Type", "application/json")
	// VDI_INTERNAL_SECRET (legacy) or this relay's RELAY_MACHINE_KEY (eddsa).
	httpReq.Header.Set("x-internal-secret", r.cfg.CallbackKey)

	resp, err := r.webClient.Do(httpReq)
	if err != nil {
		logLine("warn", fmt.Sprintf("session-event %s post failed [%s]: %s", event, shortID(jti), err), nil)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		logLine("warn", fmt.Sprintf("session-event %s got status %d [%s]", event, resp.StatusCode, shortID(jti)), nil)
	}
}
