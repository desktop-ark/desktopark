// ============================================================================
// WASM-bridge endpoint (/bridge)
//
// Fronts the local bridge-service container (per-session FreeRDP -> RemoteFX
// tiles -> in-browser WASM decode). This used to be a BARE reverse proxy —
// every other endpoint verified its token here, but /bridge forwarded straight
// through and delegated ALL authorization to bridge-service, whose own check
// fell open to a hardcoded env target. Publicly reachable via nginx, that meant
// an unauthenticated RDP session.
//
// Now a session upgrade runs the same gauntlet as /guac before proxying: JWE
// verify -> host allowlist -> port allowlist -> single-use nonce -> concurrency
// slot. The token is forwarded unchanged and bridge-service re-verifies it
// independently (it shares the host netns, so it cannot rely on us) — but the
// nonce is claimed HERE only, since it is single-use.
//
// Two request kinds arrive on this path and they are NOT treated alike:
//
//	GET /bridge/viewer.html      viewer app + wasm decoder. Public static assets,
//	GET /bridge/rdp-decoder.js   no secrets. Proxied WITHOUT touching the nonce —
//	                             consuming it here would leave nothing for the
//	                             session socket the page then opens.
//	WS  /bridge/?token=<JWE>     the actual session. Full gauntlet.
// ============================================================================

package main

import (
	"fmt"
	"net/http"
	"net/http/httputil"
	"strings"
)

// isWebSocketUpgrade reports whether this request is a WebSocket handshake
// rather than a plain asset fetch. Both headers are checked case-insensitively;
// Connection is a comma-joined list, so it's matched by substring.
func isWebSocketUpgrade(req *http.Request) bool {
	return strings.EqualFold(req.Header.Get("Upgrade"), "websocket") &&
		strings.Contains(strings.ToLower(req.Header.Get("Connection")), "upgrade")
}

// tokenSubprotocolPrefix marks the Sec-WebSocket-Protocol entry that carries the
// session token. A browser WebSocket cannot set arbitrary headers, so this is the
// only way to keep the token out of the URL — where it would land in request
// lines, proxy logs and browser history.
const tokenSubprotocolPrefix = "desktopark.token."

// bridgeSessionToken pulls the session token from the WebSocket subprotocol
// header, falling back to ?token= for peers that have not moved yet. Both are
// verified identically; the header form is simply less exposed in transit.
//
// Sec-WebSocket-Protocol is a comma-separated list, and a client may offer other
// entries alongside ours, so every entry is checked for the prefix.
func bridgeSessionToken(req *http.Request) string {
	for _, header := range req.Header.Values("Sec-WebSocket-Protocol") {
		for _, entry := range strings.Split(header, ",") {
			entry = strings.TrimSpace(entry)
			if tok := strings.TrimPrefix(entry, tokenSubprotocolPrefix); tok != entry && tok != "" {
				return tok
			}
		}
	}
	return req.URL.Query().Get("token")
}

// stripBridgePrefix rewrites the public path to what bridge-service serves:
// /bridge -> /, /bridge/ -> /, /bridge/viewer.html -> /viewer.html.
func stripBridgePrefix(req *http.Request) {
	p := strings.TrimPrefix(req.URL.Path, "/bridge")
	if p == "" {
		p = "/"
	}
	req.URL.Path = p
	req.URL.RawPath = "" // recomputed from Path; a stale value would win
}

// handleBridgeTunnel authorizes a WASM-bridge session, then hands the request to
// the bridge-service reverse proxy. proxy.ServeHTTP blocks for the life of the
// upgraded connection, so the concurrency slot covers the whole session.
func (r *relay) handleBridgeTunnel(proxy *httputil.ReverseProxy) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		peerIP := extractPeerIP(req)

		// Static viewer assets: no token, no nonce, no slot — but read-only, so a
		// non-GET can't reach bridge-service without authorizing a session first.
		if !isWebSocketUpgrade(req) {
			if req.Method != http.MethodGet && req.Method != http.MethodHead {
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			stripBridgePrefix(req)
			proxy.ServeHTTP(w, req)
			return
		}

		// Session upgrades need the JWE key, which eddsa relays don't hold.
		// Static assets above stay served — they're public and secret-free.
		if r.refuseInEdDSAMode(w, req, "bridge") {
			return
		}

		token := bridgeSessionToken(req)
		if token == "" {
			logLine("warn", "rejected: no token", map[string]any{"peerIp": peerIP, "endpoint": "bridge"})
			http.Error(w, "token required", http.StatusBadRequest)
			return
		}

		// Same guac-format JWE as /guac — creds travel encrypted, and the browser
		// never sees them. A JWS (3-segment) is rejected by verifyGuacToken.
		claims, err := verifyGuacToken(token, r.cfg.EncKey)
		if err != nil {
			logLine("warn", fmt.Sprintf("rejected: jwe verify failed: %s", err), map[string]any{
				"peerIp": peerIP, "endpoint": "bridge",
			})
			http.Error(w, "invalid token", http.StatusUnauthorized)
			return
		}

		// Hyper-V GUID targets are NOT supported on this endpoint. The relay would
		// have to resolve the live IP and hand it downstream out-of-band, which
		// would mean bridge-service trusting a header instead of the signed token.
		// It has never worked here (bridge-service drops a token with no host), so
		// this rejects loudly rather than leaving a silent failure.
		if claims.VmId != "" {
			logLine("warn", "rejected: vmId targets unsupported on /bridge", map[string]any{
				"peerIp": peerIP, "sub": claims.Sub, "endpoint": "bridge",
			})
			http.Error(w, "vmId targets are not supported on this endpoint", http.StatusBadRequest)
			return
		}

		// Range-check the destination. Unlike /guac and /rdp-tunnel we cannot PIN
		// it: the token is forwarded verbatim and bridge-service spawns FreeRDP
		// itself, so the address it dials is the one IT resolves. bridge-service
		// therefore repeats this check and pins on its own side (see
		// rdp-bridge/deploy/bridge-service.js). This call is the early reject.
		if _, err := r.guard.resolveTarget(req.Context(), claims.Host); err != nil {
			logLine("warn", fmt.Sprintf("rejected: host not allowed (%s): %s", claims.Host, err), map[string]any{
				"peerIp": peerIP, "sub": claims.Sub, "endpoint": "bridge",
			})
			http.Error(w, "host not allowed", http.StatusForbidden)
			return
		}
		if _, ok := r.cfg.AllowedPorts[claims.Port]; !ok {
			logLine("warn", fmt.Sprintf("rejected: port not allowed: %d", claims.Port), map[string]any{
				"peerIp": peerIP, "sub": claims.Sub, "endpoint": "bridge",
			})
			http.Error(w, "port not allowed", http.StatusForbidden)
			return
		}

		// Single-use: claimed HERE and nowhere else. bridge-service re-verifies the
		// signature/expiry but must NOT claim the same jti — it would always lose to
		// this one and every session would be rejected.
		if !r.nonces.claim(claims.Jti, claims.Exp) {
			logLine("warn", "rejected: nonce reused or missing", map[string]any{
				"peerIp": peerIP, "sub": claims.Sub, "jti": claims.Jti, "endpoint": "bridge",
			})
			http.Error(w, "token already used", http.StatusUnauthorized)
			return
		}

		if !r.tryAcquireSlot() {
			logLine("warn", fmt.Sprintf("rejected: at concurrency cap (%d)", r.cfg.MaxTunnels), map[string]any{
				"peerIp": peerIP, "sub": claims.Sub, "endpoint": "bridge",
			})
			http.Error(w, "server busy", http.StatusServiceUnavailable)
			return
		}
		defer r.releaseSlot()

		logLine("info", fmt.Sprintf("bridge session authorized -> %s:%d", claims.Host, claims.Port), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "desktopId": claims.DesktopID, "endpoint": "bridge",
		})

		// Session lifecycle, same as /guac and /rdp-tunnel. The mint call already
		// opened a session row keyed by this jti; without the close event it stays
		// open forever and the desktop reads as occupied (the web endpoint calls
		// these "zombie sessions"). Byte counters are 0 because the pump lives
		// inside httputil's hijacked copy, not here — the field is optional.
		go r.reportTunnelEvent(claims.Jti, "open", 0, 0)
		defer func() { go r.reportTunnelEvent(claims.Jti, "close", 0, 0) }()

		stripBridgePrefix(req)
		// Blocks until the upgraded connection closes, so the slot above covers the
		// whole session rather than just the handshake.
		proxy.ServeHTTP(w, req)
	}
}
