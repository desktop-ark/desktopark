// ============================================================================
// Guacamole protocol proxy (/guac)
//
// Accepts a WS connection from guacamole-common-js in the browser, verifies
// a JWE token containing credentials, opens a TCP connection to guacd,
// runs the handshake inline (injecting the creds server-side), then
// bidirectionally forwards Guacamole instructions.
//
// Supports both RDP and VNC — the token's `protocol` field selects which
// guacd protocol to use and which parameter builder to invoke.
//
// The browser never sends or sees the credentials. The token is the only
// source of truth for host, port, and protocol settings.
// ============================================================================

package main

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

// Default display settings when the token doesn't specify them.
const (
	defaultGuacWidth  = 1920
	defaultGuacHeight = 1080
	defaultGuacDPI    = 96
)

func (r *relay) handleGuacTunnel(w http.ResponseWriter, req *http.Request) {
	peerIP := extractPeerIP(req)
	token := req.URL.Query().Get("token")

	if token == "" {
		logLine("warn", "rejected: no token", map[string]any{"peerIp": peerIP, "endpoint": "guac"})
		http.Error(w, "token required", http.StatusBadRequest)
		return
	}

	// eddsa relays hold no JWE key (creds-in-token needs a shared secret).
	if r.refuseInEdDSAMode(w, req, "guac") {
		return
	}

	claims, err := verifyGuacToken(token, r.cfg.EncKey)
	if err != nil {
		logLine("warn", fmt.Sprintf("rejected: jwe verify failed: %s", err), map[string]any{
			"peerIp":   peerIP,
			"endpoint": "guac",
		})
		http.Error(w, "invalid token", http.StatusUnauthorized)
		return
	}

	if _, ok := r.cfg.AllowedPorts[claims.Port]; !ok {
		logLine("warn", fmt.Sprintf("rejected: port not allowed: %d", claims.Port), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "endpoint": "guac",
		})
		http.Error(w, "port not allowed", http.StatusForbidden)
		return
	}

	// Nonce + slot BEFORE any resolve/power-on work — see the long note in
	// tunnel.go: claiming them afterwards let a replayed token drive unbounded,
	// uncapped ensure-running calls against the internal agent.
	if !r.nonces.claim(claims.Jti, claims.Exp) {
		logLine("warn", "rejected: nonce reused or missing", map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "jti": claims.Jti, "endpoint": "guac",
		})
		http.Error(w, "token already used", http.StatusUnauthorized)
		return
	}

	if !r.tryAcquireSlot() {
		logLine("warn", fmt.Sprintf("rejected: at concurrency cap (%d)", r.cfg.MaxTunnels), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "endpoint": "guac",
		})
		http.Error(w, "server busy", http.StatusServiceUnavailable)
		return
	}
	slotReleased := false
	release := func() {
		if !slotReleased {
			slotReleased = true
			r.releaseSlot()
		}
	}
	defer release()

	// Hyper-V desktops carry a stable VM GUID instead of a baked-in IP; resolve it to
	// the LIVE IP via the agent (same shared path as raw) so the BROWSER can connect.
	// The allowlist below then runs on the RESOLVED IP. RAS/AWS tokens carry Host and
	// skip this.
	if claims.VmId != "" {
		ip, ok := r.resolveVMHost(w, req, claims.VmId, claims.PowerOn, peerIP, claims.Sub, "guac")
		if !ok {
			return
		}
		claims.Host = ip
	}

	target, err := r.guard.resolveTarget(req.Context(), claims.Host)
	if err != nil {
		logLine("warn", fmt.Sprintf("rejected: host not allowed (%s): %s", claims.Host, err), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "endpoint": "guac",
		})
		http.Error(w, "host not allowed", http.StatusForbidden)
		return
	}
	// Overwrite the claim with the PINNED address before the handshake builds the
	// connect instruction. guacd does its own DNS otherwise, and a name we vetted
	// is not necessarily the name guacd would land on — the validation has to
	// follow the value that actually gets dialed.
	claims.Host = target.String()

	// Accept the WS upgrade. Guacamole-common-js negotiates the "guacamole"
	// subprotocol — we acknowledge it if present.
	ws, err := websocket.Accept(w, req, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // origin checks at nginx
		Subprotocols:       []string{"guacamole"},
		CompressionMode:    websocket.CompressionContextTakeover, // deflate base64 image tiles ~60-70% smaller
		CompressionThreshold: 256,                                // compress anything over 256 bytes (most img instructions)
	})
	if err != nil {
		logLine("warn", fmt.Sprintf("ws upgrade failed: %s", err), map[string]any{
			"peerIp": peerIP, "endpoint": "guac",
		})
		return
	}
	// Guac instructions are usually tiny, but a big clipboard/file-transfer blob
	// from the browser can exceed the 32 KiB default. Note the limit applies to
	// the DECOMPRESSED size, which is the point given deflate is on above.
	ws.SetReadLimit(maxWSMessageBytes)
	defer ws.CloseNow()

	// Dial guacd.
	dialer := net.Dialer{Timeout: r.cfg.TCPConnectTimeout}
	guacd, err := dialer.DialContext(
		req.Context(),
		"tcp",
		net.JoinHostPort(r.cfg.GuacdHost, strconv.Itoa(r.cfg.GuacdPort)),
	)
	if err != nil {
		logLine("warn", fmt.Sprintf("guacd dial failed: %s", err), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "endpoint": "guac",
		})
		sendGuacError(ws, "upstream unavailable", 0x0202)
		return
	}
	defer guacd.Close()

	if tc, ok := guacd.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
		_ = tc.SetKeepAlive(true)
	}

	tunnelID := shortID(claims.Jti)

	// Run the handshake against guacd — this is where we inject creds from
	// the token. After this returns successfully, both sides are in the
	// "streaming instructions" phase.
	// IMPORTANT: returns the bufio.Reader that may hold buffered data from
	// guacd after reading the `ready` instruction — the pump MUST use it.
	guacdReader, connectionID, err := runGuacHandshake(req.Context(), guacd, claims)
	if err != nil {
		logLine("warn", fmt.Sprintf("guac handshake failed [%s]: %s", tunnelID, err), map[string]any{
			"sub":      claims.Sub,
			"host":     claims.Host,
			"endpoint": "guac",
		})
		sendGuacError(ws, "handshake failed", 0x0301)
		return
	}

	// Send the connection UUID to the browser as an internal-data instruction.
	// guacamole-common-js WebSocketTunnel stays in CONNECTING state until it
	// receives its FIRST instruction. Without this, sendMessage() is a no-op,
	// no pings/nops flow upstream, and guacd idles out after 15 seconds.
	// The empty opcode "" matches Guacamole.Tunnel.INTERNAL_DATA_OPCODE.
	initInstr := formatInstruction("", connectionID)
	if werr := ws.Write(req.Context(), websocket.MessageText, []byte(initInstr)); werr != nil {
		logLine("warn", fmt.Sprintf("failed to send init instruction [%s]: %s", tunnelID, werr), nil)
		return
	}

	proto := claims.effectiveProtocol()
	logLine("info", fmt.Sprintf("guac tunnel opened [%s] → %s:%d proto=%s (handshake OK)", tunnelID, claims.Host, claims.Port, proto), map[string]any{
		"sub":           claims.Sub,
		"wsp":           claims.Wsp,
		"desktopId":     claims.DesktopID,
		"desktopName":   claims.DesktopName,
		"protocol":      proto,
		"activeTunnels": r.activeTunnels.Load(),
		"endpoint":      "guac",
	})

	// Layer 2: tell the control plane the pump actually opened (stamps opened_at).
	go r.reportTunnelEvent(claims.Jti, "open", 0, 0)

	startTs := time.Now()
	bytesUp, bytesDown, audioStreams, guacdError := runGuacPump(req.Context(), ws, guacd, guacdReader, tunnelID)
	dur := time.Since(startTs)

	extra := map[string]any{
		"sub":          claims.Sub,
		"wsp":          claims.Wsp,
		"desktopId":    claims.DesktopID,
		"host":         claims.Host,
		"port":         claims.Port,
		"bytesUp":      bytesUp,
		"bytesDown":    bytesDown,
		"audioStreams": audioStreams, // # of speaker audio streams guacd opened; 0 = guacd never produced audio (rdpsnd/build/Windows)
		"durSec":       int(dur.Seconds()),
		"endpoint":     "guac",
	}
	if guacdError != "" {
		extra["guacdError"] = guacdError
	}
	if bytesDown == 0 && dur.Seconds() < 10 {
		extra["hint"] = "guacd disconnected immediately — likely auth failure or target rejected connection"
	}
	logLine("info", fmt.Sprintf("guac tunnel closed [%s]", tunnelID), extra)

	// Layer 2: authoritative disconnect — closes the session slot even if the
	// client never sent its own disconnect beacon.
	go r.reportTunnelEvent(claims.Jti, "close", bytesUp, bytesDown)
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------
//
// Sequence (per https://guacamole.apache.org/doc/gug/guacamole-protocol.html):
//
//   C→S: select,<protocol>                 ← "rdp" or "vnc"
//   S→C: args,<param1>,<param2>,...       ← VERSION + params, order varies
//   C→S: size,<w>,<h>,<dpi>
//   C→S: audio,audio/L16,audio/L8         ← speaker output mimetypes (enables rdpsnd)
//   C→S: video  (empty — no video)
//   C→S: image,image/png,image/jpeg
//   C→S: timezone,UTC                      ← only if VERSION_1_1_0+
//   C→S: connect,<values matching args order>
//   S→C: ready,<uuid>
//
// After `ready`, we switch to raw forwarding in runGuacPump.

func runGuacHandshake(ctx context.Context, guacd net.Conn, claims *guacClaims) (*bufio.Reader, string, error) {
	// Overall handshake deadline so a broken guacd can't hang us forever.
	deadline := time.Now().Add(30 * time.Second)
	if err := guacd.SetDeadline(deadline); err != nil {
		return nil, "", fmt.Errorf("set deadline: %w", err)
	}
	defer guacd.SetDeadline(time.Time{}) // clear after handshake

	reader := newInstructionReader(guacd)

	// 1. select,<protocol> — dynamic based on token
	proto := claims.effectiveProtocol()
	if _, err := guacd.Write([]byte(formatInstruction("select", proto))); err != nil {
		return nil, "", fmt.Errorf("send select: %w", err)
	}

	// 2. Read args instruction
	argsInstr, _, err := reader.readInstruction()
	if err != nil {
		return nil, "", fmt.Errorf("read args: %w", err)
	}
	if len(argsInstr) < 2 || argsInstr[0] != "args" {
		return nil, "", fmt.Errorf("expected args, got %v", argsInstr)
	}
	// The args list includes EVERYTHING after the opcode: the VERSION string
	// AND all parameter names. The connect instruction must include a value
	// for EVERY entry — including the VERSION. Skipping it causes guacd to
	// reject with "Client did not return the expected number of arguments."
	//
	// Extract the version for the timezone check, but keep it in paramNames.
	version := argsInstr[1]
	paramNames := argsInstr[1:] // includes VERSION — must match connect arg count

	// 3-6. size, audio, video, image — resolve width/height from the right settings block.
	width, height := claimsDisplaySize(claims)

	send := func(instr string) error {
		_, werr := guacd.Write([]byte(instr))
		return werr
	}
	if err := send(formatInstruction("size", strconv.Itoa(width), strconv.Itoa(height), strconv.Itoa(defaultGuacDPI))); err != nil {
		return nil, "", fmt.Errorf("send size: %w", err)
	}
	// Advertise the client's supported speaker (output) audio mimetypes so guacd
	// enables RDP audio (rdpsnd) and streams sound back. audio/L16 (16-bit PCM)
	// and audio/L8 are what guacamole-common-js RawAudioPlayer can play; an empty
	// list here disables audio entirely. Mic input is separate (enable-audio-input).
	if err := send(formatInstruction("audio", "audio/L16", "audio/L8")); err != nil {
		return nil, "", fmt.Errorf("send audio: %w", err)
	}
	if err := send(formatInstruction("video")); err != nil {
		return nil, "", fmt.Errorf("send video: %w", err)
	}
	if err := send(formatInstruction("image", "image/webp", "image/jpeg", "image/png")); err != nil {
		return nil, "", fmt.Errorf("send image: %w", err)
	}

	// 7. timezone (only if guacd is ≥ 1.1.0)
	if versionAtLeast(version, 1, 1, 0) {
		if err := send(formatInstruction("timezone", "UTC")); err != nil {
			return nil, "", fmt.Errorf("send timezone: %w", err)
		}
	}

	// 8. Build connect instruction — param builder selected by protocol.
	values := buildConnectValues(paramNames, claims)
	connectArgs := append([]string{"connect"}, values...)
	if err := send(formatInstruction(connectArgs...)); err != nil {
		return nil, "", fmt.Errorf("send connect: %w", err)
	}

	// 9. Read ready
	ready, _, err := reader.readInstruction()
	if err != nil {
		return nil, "", fmt.Errorf("read ready: %w", err)
	}
	if len(ready) < 1 || ready[0] != "ready" {
		return nil, "", fmt.Errorf("expected ready, got %v", ready)
	}

	// Extract connection ID from the ready instruction (e.g. "ready,<uuid>")
	connectionID := ""
	if len(ready) >= 2 {
		connectionID = ready[1]
	}

	// Return the bufio.Reader — it may have buffered data from guacd
	// (display instructions sent immediately after ready). The pump MUST
	// read from this reader, not directly from guacd, or data is lost.
	return reader.br, connectionID, nil
}

// claimsDisplaySize returns (width, height) from the protocol-appropriate
// settings block, falling back to defaults.
// For VNC: returns 0,0 when unset — guacd will use the remote screen's actual resolution.
// For RDP: falls back to 1920x1080 (RDP needs explicit dimensions to set the remote res).
func claimsDisplaySize(claims *guacClaims) (int, int) {
	if claims.effectiveProtocol() == "vnc" {
		// VNC: the remote screen resolution is fixed — the VNC server
		// reports its actual res. We send a generous optimal size so
		// guacd doesn't clip, but not absurdly large (wastes memory).
		w, h := claims.VNC.Width, claims.VNC.Height
		if w <= 0 {
			w = 2560
		}
		if h <= 0 {
			h = 1600
		}
		return w, h
	}
	w, h := claims.RDP.Width, claims.RDP.Height
	if w <= 0 {
		w = defaultGuacWidth
	}
	if h <= 0 {
		h = defaultGuacHeight
	}
	return w, h
}

// buildConnectValues maps the guacd-advertised parameter names to values
// from the token. Unknown params become empty strings (guacd tolerates this).
// IMPORTANT: we never accept values from the client — only from the token.
func buildConnectValues(paramNames []string, claims *guacClaims) []string {
	if claims.effectiveProtocol() == "vnc" {
		return buildVNCConnectValues(paramNames, claims)
	}
	return buildRDPConnectValues(paramNames, claims)
}

func buildRDPConnectValues(paramNames []string, claims *guacClaims) []string {
	out := make([]string, len(paramNames))
	width, height := claimsDisplaySize(claims)
	security := claims.RDP.Security
	if security == "" {
		security = "nla"
	}
	ignoreCert := "true"
	if !claims.RDP.IgnoreCert {
		ignoreCert = "false"
	}

	// Quality-preset knobs from the token (default to the legacy hardcoded values so
	// older minters / the test page are unaffected). Sanitize color depth to a value
	// guacd accepts; treat anything else as the 32-bit default.
	colorDepth := claims.RDP.ColorDepth
	if colorDepth != 16 && colorDepth != 24 && colorDepth != 32 {
		colorDepth = 32
	}
	fontSmoothing := "true"
	if fs := claims.RDP.FontSmoothing; fs != nil && !*fs {
		fontSmoothing = "false"
	}

	for i, name := range paramNames {
		if strings.HasPrefix(name, "VERSION_") {
			out[i] = "VERSION_1_1_0"
			continue
		}
		switch strings.ToLower(name) {
		case "hostname":
			out[i] = claims.Host
		case "port":
			out[i] = strconv.Itoa(claims.Port)
		case "username":
			out[i] = claims.RDP.Username
		case "password":
			out[i] = claims.RDP.Password
		case "domain":
			out[i] = claims.RDP.Domain
		case "security":
			out[i] = security
		case "ignore-cert":
			out[i] = ignoreCert
		case "width":
			out[i] = strconv.Itoa(width)
		case "height":
			out[i] = strconv.Itoa(height)
		case "dpi":
			out[i] = strconv.Itoa(defaultGuacDPI)
		case "color-depth":
			out[i] = strconv.Itoa(colorDepth)
		case "resize-method":
			out[i] = "display-update"
		case "enable-wallpaper":
			out[i] = "false"
		case "enable-theming":
			out[i] = "false"
		case "enable-font-smoothing":
			out[i] = fontSmoothing
		case "enable-audio-input":
			out[i] = "true" // allow client→server mic; client opens the stream on demand (default-off toggle)
		case "enable-desktop-composition":
			out[i] = "false" // disable Aero/DWM — avoids re-encoding transparency effects
		case "enable-full-window-drag":
			out[i] = "false" // no full-content redraw during window drags
		case "enable-menu-animations":
			out[i] = "false" // no animation redraws
		default:
			out[i] = ""
		}
	}
	return out
}

func buildVNCConnectValues(paramNames []string, claims *guacClaims) []string {
	out := make([]string, len(paramNames))
	width, height := claimsDisplaySize(claims)

	for i, name := range paramNames {
		if strings.HasPrefix(name, "VERSION_") {
			out[i] = "VERSION_1_1_0"
			continue
		}
		switch strings.ToLower(name) {
		case "hostname":
			out[i] = claims.Host
		case "port":
			out[i] = strconv.Itoa(claims.Port)
		case "username":
			out[i] = claims.VNC.Username
		case "password":
			out[i] = claims.VNC.Password
		case "width":
			out[i] = strconv.Itoa(width)
		case "height":
			out[i] = strconv.Itoa(height)
		case "color-depth":
			out[i] = "24" // native depth — avoids guacd doing 24→16 downsampling on every pixel
		case "cursor":
			out[i] = "" // empty = local cursor rendering, avoids framebuffer redraw on every mouse move
		case "swap-red-blue":
			out[i] = "false"
		case "read-only":
			out[i] = "false"
		case "encodings":
			out[i] = "copyrect zrle ultra hextile zlib corre rre raw" // no tight (avoids double-lossy via guacd re-encode)
		case "force-lossless":
			out[i] = "false" // allow guacd to use JPEG for fast-changing regions
		default:
			out[i] = ""
		}
	}
	return out
}

// versionAtLeast reports whether v is >= maj.min.patch. Accepts "VERSION_1_5_0"
// and similar formats.
func versionAtLeast(v string, maj, min, patch int) bool {
	v = strings.TrimPrefix(v, "VERSION_")
	parts := strings.Split(v, "_")
	if len(parts) < 3 {
		return false
	}
	a, err1 := strconv.Atoi(parts[0])
	b, err2 := strconv.Atoi(parts[1])
	c, err3 := strconv.Atoi(parts[2])
	if err1 != nil || err2 != nil || err3 != nil {
		return false
	}
	if a != maj {
		return a > maj
	}
	if b != min {
		return b > min
	}
	return c >= patch
}

// sendGuacError delivers a best-effort error instruction to the browser and
// closes the WS. guacamole-common-js renders status codes via its built-in
// STATUS_MESSAGES map.
func sendGuacError(ws *websocket.Conn, msg string, code int) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	instr := formatInstruction("error", msg, strconv.Itoa(code))
	_ = ws.Write(ctx, websocket.MessageText, []byte(instr))
	_ = ws.Close(websocket.StatusInternalError, msg)
}

// ---------------------------------------------------------------------------
// Bidirectional forwarding (post-handshake)
// ---------------------------------------------------------------------------

func runGuacPump(parentCtx context.Context, ws *websocket.Conn, guacd net.Conn, guacdReader *bufio.Reader, tunnelID string) (int64, int64, int64, string) {
	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()

	var bytesUp, bytesDown atomic.Int64
	var audioStreams atomic.Int64 // # of "audio" instructions guacd sent (speaker stream opens)
	var guacdErrorMsg atomic.Value // stores the first error instruction from guacd

	// WS -> guacd. guacamole-common-js sends text frames containing raw
	// instruction bytes. We forward them unchanged.
	done1 := make(chan struct{})
	go func() {
		defer close(done1)
		for {
			msgType, data, err := ws.Read(ctx)
			if err != nil {
				return
			}
			// The Guacamole protocol is text-only. Allow binary frames
			// defensively in case a future client uses them.
			_ = msgType
			if _, werr := guacd.Write(data); werr != nil {
				return
			}
			bytesUp.Add(int64(len(data)))
		}
	}()

	// guacd -> WS. Parse complete Guacamole instructions from guacd before
	// forwarding. The browser's parser expects each WS frame to contain only
	// complete instructions — raw byte chunks can split mid-instruction and
	// crash the parser with "Invalid array length" / "Incomplete instruction".
	// We batch instructions into a single frame when more data is immediately
	// available in the buffer for efficiency.
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		ir := &instructionReader{br: guacdReader}
		var batch []byte
		for {
			args, raw, err := ir.readInstruction()
			if len(raw) > 0 {
				// Capture error instructions from guacd for diagnostics.
				if len(args) >= 2 && args[0] == "error" {
					errMsg := args[1]
					if len(args) >= 3 {
						errMsg += " (code=" + args[2] + ")"
					}
					guacdErrorMsg.CompareAndSwap(nil, errMsg)
					logLine("warn", fmt.Sprintf("guacd sent error: %s", errMsg), nil)
				}
				// Count speaker audio stream opens. guacd sends "audio,<idx>,<mimetype>"
				// to start a server→client sound stream — proof rdpsnd negotiated and
				// the Windows host is redirecting audio. First one logs live so we can
				// debug without waiting for the tunnel to close.
				if len(args) >= 1 && args[0] == "audio" {
					if audioStreams.Add(1) == 1 {
						mimetype := ""
						if len(args) >= 3 {
							mimetype = args[2]
						}
						logLine("info", fmt.Sprintf("guacd opened speaker audio stream [%s] mimetype=%s — audio is flowing from the host", tunnelID, mimetype), nil)
					}
				}
				batch = append(batch, raw...)
				// Flush when buffer is drained or batch is large enough
				if ir.br.Buffered() == 0 || len(batch) > 32*1024 {
					if werr := ws.Write(ctx, websocket.MessageText, batch); werr != nil {
						return
					}
					bytesDown.Add(int64(len(batch)))
					batch = batch[:0]
				}
			}
			if err != nil {
				// Flush remaining complete instructions
				if len(batch) > 0 {
					_ = ws.Write(ctx, websocket.MessageText, batch)
					bytesDown.Add(int64(len(batch)))
				}
				return
			}
		}
	}()

	// Keep-alive: send nop to browser every 5s. guacamole-common-js has a
	// 15s receive_timeout — without periodic data from us, the tunnel closes.
	// During RDP connection setup guacd sends nothing, so we must fill the gap.
	done3 := make(chan struct{})
	go func() {
		defer close(done3)
		nop := []byte(formatInstruction("nop"))
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if werr := ws.Write(ctx, websocket.MessageText, nop); werr != nil {
					return
				}
			case <-ctx.Done():
				return
			}
		}
	}()

	select {
	case <-done1:
	case <-done2:
	case <-ctx.Done():
	}
	cancel()
	_ = guacd.Close()
	_ = ws.Close(websocket.StatusNormalClosure, "done")

	<-done1
	<-done2
	<-done3

	errStr := ""
	if v := guacdErrorMsg.Load(); v != nil {
		errStr = v.(string)
	}
	return bytesUp.Load(), bytesDown.Load(), audioStreams.Load(), errStr
}
