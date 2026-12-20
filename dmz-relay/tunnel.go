// ============================================================================
// Raw WebSocket <-> TCP tunnel (/rdp-tunnel)
//
// Wire-compatible with the old Node relay.js so the Tauri desktop client
// needs zero changes. Accepts a JWS token in ?token=... (HS256 in legacy key
// mode, EdDSA + aud=RELAY_ID in eddsa mode), verifies it, then pumps bytes
// between the WS and a TCP socket to host:port.
// ============================================================================

package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

func (r *relay) handleRawTunnel(w http.ResponseWriter, req *http.Request) {
	peerIP := extractPeerIP(req)
	token := req.URL.Query().Get("token")

	if token == "" {
		logLine("warn", "rejected: no token", map[string]any{"peerIp": peerIP, "endpoint": "raw"})
		http.Error(w, "token required", http.StatusBadRequest)
		return
	}

	claims, err := verifyRawToken(token, r.cfg)
	if err != nil {
		logLine("warn", fmt.Sprintf("rejected: jwt verify failed: %s", err), map[string]any{
			"peerIp":   peerIP,
			"endpoint": "raw",
		})
		http.Error(w, "invalid token", http.StatusUnauthorized)
		return
	}

	// Port is a claim, so it costs nothing to check before we spend anything.
	if _, ok := r.cfg.AllowedPorts[claims.Port]; !ok {
		logLine("warn", fmt.Sprintf("rejected: port not allowed: %d", claims.Port), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "endpoint": "raw",
		})
		http.Error(w, "port not allowed", http.StatusForbidden)
		return
	}

	// Single-use nonce — claimed BEFORE any resolution or power-on work.
	//
	// This used to sit after resolveVMHost, which meant a replayed (still
	// unexpired) token reached the internal agent every time: an ensure-running
	// call can block for PowerOnTimeout, and none of it was covered by the
	// concurrency cap below, so one captured token was an amplifier against the
	// agent for its whole 60s life. Spending the nonce first makes a replay cost
	// exactly one cheap rejection.
	//
	// Trade-off, deliberately taken: a token is now burnt even if resolution
	// fails, so a failed connect needs a fresh mint. The client mints per click,
	// and "single-use" meaning "single attempt" is the honest reading anyway.
	if !r.nonces.claim(claims.Jti, claims.Exp) {
		logLine("warn", "rejected: nonce reused or missing", map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "jti": claims.Jti, "endpoint": "raw",
		})
		http.Error(w, "token already used", http.StatusUnauthorized)
		return
	}

	// Concurrency cap — also ahead of the agent call, so power-on work is capped.
	if !r.tryAcquireSlot() {
		logLine("warn", fmt.Sprintf("rejected: at concurrency cap (%d)", r.cfg.MaxTunnels), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "endpoint": "raw",
		})
		http.Error(w, "server busy", http.StatusServiceUnavailable)
		return
	}
	// Reserve the slot. Release if anything below fails or when we're done.
	slotReleased := false
	release := func() {
		if !slotReleased {
			slotReleased = true
			r.releaseSlot()
		}
	}
	defer release()

	// Hyper-V desktops carry a stable VM GUID instead of a baked-in IP: the IP is
	// DHCP-assigned and drifts (and moves on live-migration). Resolve it to the
	// LIVE IP via the internal agent before validating + dialing. RAS/AWS tokens
	// carry Host directly and skip this entirely.
	if claims.VmId != "" {
		ip, ok := r.resolveVMHost(w, req, claims.VmId, claims.PowerOn, peerIP, claims.Sub, "raw")
		if !ok {
			return
		}
		claims.Host = ip
	}

	// Validate the destination against the relay's own allowlist — defense in
	// depth even though the mint endpoint already checked. For Hyper-V this runs
	// on the RESOLVED IP, so a bad agent response still can't dial off-net.
	// target is a pinned address: we dial IT, never claims.Host, so a name can't
	// be re-resolved to something else between here and the dial.
	target, err := r.guard.resolveTarget(req.Context(), claims.Host)
	if err != nil {
		logLine("warn", fmt.Sprintf("rejected: host not allowed (%s): %s", claims.Host, err), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "endpoint": "raw",
		})
		http.Error(w, "host not allowed", http.StatusForbidden)
		return
	}

	// Accept the WS upgrade. nginx terminates TLS; any origin check happens
	// there, we accept whatever nginx forwards.
	ws, err := websocket.Accept(w, req, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // origin checks handled at nginx
	})
	if err != nil {
		logLine("warn", fmt.Sprintf("ws upgrade failed: %s", err), map[string]any{
			"peerIp": peerIP, "endpoint": "raw",
		})
		return
	}
	// Raw byte pipe: chunk sizes come from the client's socket reads, not from a
	// protocol, so the library's 32 KiB default would kill the tunnel on any
	// large burst (camera keyframes). See maxWSMessageBytes.
	ws.SetReadLimit(maxWSMessageBytes)
	defer ws.CloseNow()

	dialCtx, dialCancel := context.WithTimeout(context.Background(), r.cfg.TCPConnectTimeout)
	defer dialCancel()

	dialer := net.Dialer{Timeout: r.cfg.TCPConnectTimeout}
	// target.String(), not claims.Host — dialing the name would re-resolve it.
	tcp, err := dialer.DialContext(dialCtx, "tcp", net.JoinHostPort(target.String(), strconv.Itoa(claims.Port)))
	if err != nil {
		logLine("warn", fmt.Sprintf("tcp connect failed [%s]: %s", shortID(claims.Jti), err), map[string]any{
			"sub": claims.Sub, "host": target.String(), "port": claims.Port, "endpoint": "raw",
		})
		ws.Close(websocket.StatusInternalError, "backend unreachable")
		return
	}
	defer tcp.Close()

	if tc, ok := tcp.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
		_ = tc.SetKeepAlive(true)
		_ = tc.SetKeepAlivePeriod(60 * time.Second)
	}

	tunnelID := shortID(claims.Jti)
	active := r.activeTunnels.Load()
	logLine("info", fmt.Sprintf("tunnel opened [%s] → %s:%d", tunnelID, target, claims.Port), map[string]any{
		"sub":           claims.Sub,
		"wsp":           claims.Wsp,
		"desktopId":     claims.DesktopID,
		"desktopName":   claims.DesktopName,
		"activeTunnels": active,
		"endpoint":      "raw",
	})

	// Layer 2: tell the control plane the pump actually opened (stamps opened_at).
	go r.reportTunnelEvent(claims.Jti, "open", 0, 0)

	startTs := time.Now()
	bytesUp, bytesDown := runRawPump(req.Context(), ws, tcp)
	dur := time.Since(startTs)

	logLine("info", fmt.Sprintf("tunnel closed [%s]", tunnelID), map[string]any{
		"sub":         claims.Sub,
		"wsp":         claims.Wsp,
		"desktopId":   claims.DesktopID,
		"host":        target.String(),
		"port":        claims.Port,
		"bytesUp":     bytesUp,
		"bytesDown":   bytesDown,
		"durSec":      int(dur.Seconds()),
		"endpoint":    "raw",
	})

	// Layer 2: authoritative disconnect — closes the session slot even if the
	// client never sent its own disconnect beacon.
	go r.reportTunnelEvent(claims.Jti, "close", bytesUp, bytesDown)
}

// runRawPump runs the bidirectional byte pump. Returns (bytesUp, bytesDown)
// where "up" is client → backend and "down" is backend → client. Exits when
// either side closes.
func runRawPump(parentCtx context.Context, ws *websocket.Conn, tcp net.Conn) (int64, int64) {
	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	var bytesUp, bytesDown atomic.Int64
	// DEBUG: capture each direction's exit cause. err1 is written only by the
	// WS->TCP goroutine, err2 only by TCP->WS; both are read after the done
	// channels close (happens-before), so there's no data race.
	var err1, err2 string

	// WS -> TCP
	done1 := make(chan struct{})
	go func() {
		defer close(done1)
		for {
			msgType, data, err := ws.Read(ctx)
			if err != nil {
				err1 = fmt.Sprintf("ws.Read: %v", err)
				return
			}
			// We only forward binary frames. RDP is all binary.
			if msgType != websocket.MessageBinary {
				continue
			}
			if _, werr := tcp.Write(data); werr != nil {
				err1 = fmt.Sprintf("tcp.Write: %v", werr)
				return
			}
			bytesUp.Add(int64(len(data)))
		}
	}()

	// TCP -> WS (128KB buffer — VNC framebuffer updates can be large,
	// bigger reads = fewer WS frames = less overhead)
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		buf := make([]byte, 128*1024)
		for {
			n, err := tcp.Read(buf)
			if n > 0 {
				if werr := ws.Write(ctx, websocket.MessageBinary, buf[:n]); werr != nil {
					err2 = fmt.Sprintf("ws.Write: %v", werr)
					return
				}
				bytesDown.Add(int64(n))
			}
			if err != nil {
				err2 = fmt.Sprintf("tcp.Read: %v", err)
				return
			}
		}
	}()

	// Wait for either side to drop, then tear down both.
	select {
	case <-done1:
	case <-done2:
	case <-ctx.Done():
	}
	cancel()
	_ = tcp.Close()
	_ = ws.Close(websocket.StatusNormalClosure, "done")

	// Drain the remaining goroutine.
	<-done1
	<-done2

	// DEBUG: log why the pump ended. The direction that exited FIRST is the real
	// cause; the other is usually a consequence of the cancel()/Close() teardown.
	logLine("info", fmt.Sprintf("pump exit: ws->tcp=[%s] tcp->ws=[%s] (up=%d down=%d)", err1, err2, bytesUp.Load(), bytesDown.Load()), map[string]any{"endpoint": "pump"})

	return bytesUp.Load(), bytesDown.Load()
}

// extractPeerIP mirrors the Node relay's X-Real-IP / X-Forwarded-For logic.
func extractPeerIP(req *http.Request) string {
	if ip := req.Header.Get("X-Real-IP"); ip != "" {
		return ip
	}
	if ip := req.Header.Get("X-Forwarded-For"); ip != "" {
		return ip
	}
	host, _, err := net.SplitHostPort(req.RemoteAddr)
	if err == nil {
		return host
	}
	return req.RemoteAddr
}

// shortID returns the first 8 chars of a jti for compact log tags.
func shortID(jti string) string {
	if len(jti) >= 8 {
		return jti[:8]
	}
	return jti
}
