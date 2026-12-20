// [DISABLED] IronRDP browser integration — shelved in favor of Tauri desktop integration.
// This handler is NOT registered in main.go. Kept as reference for the alternative
// browser-WASM approach via RDCleanPath protocol.
//
// ============================================================================
// IronRDP RDCleanPath handler (/ironrdp)
//
// Implements the RDCleanPath protocol for IronRDP WASM clients. The browser
// handles the full RDP protocol natively via WASM — this relay just:
//
//   1. Accepts a WebSocket from the browser
//   2. Reads the first binary message — an ASN.1 DER RDCleanPath request
//   3. Extracts destination, proxy_auth (JWS token), and X.224 Connection PDU
//   4. Verifies the JWS token + validates host/port allowlist + claims nonce
//   5. Dials TCP to the destination, performs TLS handshake
//   6. Sends X.224 PDU over TLS, reads X.224 response
//   7. Builds an RDCleanPath response (X.224 response + server cert chain)
//   8. Sends response back over WS
//   9. Raw bidirectional byte pump for the remainder of the session
//
// Security:
//   - Host+port come from the JWS token (minted server-side), not from the
//     RDCleanPath request's "destination" field. The destination field is only
//     logged for diagnostics — we dial the token's host+port.
//   - JWS nonce is single-use (same as /rdp-tunnel and /guac)
//   - Credentials never touch the relay — IronRDP handles auth in the browser
// ============================================================================

package main

import (
	"context"
	"crypto/tls"
	"encoding/asn1"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"time"

	"github.com/coder/websocket"
)

// ---------------------------------------------------------------------------
// ASN.1 DER structures for RDCleanPath (version = 3390)
//
// IronRDP uses EXPLICIT tags within a top-level SEQUENCE.
// We use asn1.RawValue to handle the explicit tagging manually since Go's
// encoding/asn1 doesn't natively support the full EXPLICIT tag layout that
// RDCleanPath uses.
// ---------------------------------------------------------------------------

// rdCleanPathRequest is the parsed RDCleanPath request from the browser.
type rdCleanPathRequest struct {
	Version      int
	Destination  string // e.g. "10.1.2.3:3389" — informational only, we use token host:port
	ProxyAuth    string // JWS token
	X224PDU      []byte // X.224 Connection Request PDU
}

// parseRDCleanPathRequest parses the ASN.1 DER RDCleanPath request.
//
// Structure (EXPLICIT tags):
//   SEQUENCE {
//     [0] EXPLICIT INTEGER (version = 3390)
//     [2] EXPLICIT UTF8String (destination)
//     [3] EXPLICIT UTF8String (proxy_auth — the JWS token)
//     [6] EXPLICIT OCTET STRING (x224_connection_pdu)
//   }
func parseRDCleanPathRequest(data []byte) (*rdCleanPathRequest, error) {
	// Parse outer SEQUENCE
	var rawFields []asn1.RawValue
	rest, err := asn1.Unmarshal(data, &rawFields)
	if err != nil {
		return nil, fmt.Errorf("unmarshal outer sequence: %w", err)
	}
	if len(rest) > 0 {
		return nil, fmt.Errorf("trailing %d bytes after sequence", len(rest))
	}

	req := &rdCleanPathRequest{}

	for _, field := range rawFields {
		// Each field is context-specific (class=2), constructed (bit 5 set for EXPLICIT)
		if field.Class != asn1.ClassContextSpecific {
			continue
		}

		// For EXPLICIT tags, the inner value is wrapped — we need to unwrap it
		innerBytes := field.Bytes

		switch field.Tag {
		case 0: // version — INTEGER
			var version int
			if _, err := asn1.Unmarshal(innerBytes, &version); err != nil {
				return nil, fmt.Errorf("unmarshal version: %w", err)
			}
			req.Version = version

		case 2: // destination — UTF8String
			var dest string
			if _, err := asn1.Unmarshal(innerBytes, &dest); err != nil {
				return nil, fmt.Errorf("unmarshal destination: %w", err)
			}
			req.Destination = dest

		case 3: // proxy_auth — UTF8String
			var auth string
			if _, err := asn1.Unmarshal(innerBytes, &auth); err != nil {
				return nil, fmt.Errorf("unmarshal proxy_auth: %w", err)
			}
			req.ProxyAuth = auth

		case 6: // x224_connection_pdu — OCTET STRING
			var pdu asn1.RawValue
			if _, err := asn1.Unmarshal(innerBytes, &pdu); err != nil {
				return nil, fmt.Errorf("unmarshal x224_pdu: %w", err)
			}
			req.X224PDU = pdu.Bytes

		default:
			// Skip unknown tags — forward compat
		}
	}

	if req.ProxyAuth == "" {
		return nil, fmt.Errorf("missing proxy_auth (tag 3)")
	}
	if len(req.X224PDU) == 0 {
		return nil, fmt.Errorf("missing x224_connection_pdu (tag 6)")
	}

	return req, nil
}

// buildRDCleanPathResponse builds the ASN.1 DER RDCleanPath response.
//
// Structure (EXPLICIT tags):
//   SEQUENCE {
//     [0] EXPLICIT INTEGER (version = 3390)
//     [6] EXPLICIT OCTET STRING (x224_response_pdu)
//     [7] EXPLICIT SEQUENCE OF OCTET STRING (server_cert_chain — DER certs)
//     [9] EXPLICIT UTF8String (server_addr — "host:port")
//   }
func buildRDCleanPathResponse(x224Response []byte, certChain [][]byte, serverAddr string) ([]byte, error) {
	// Build version field [0] EXPLICIT INTEGER
	versionBytes, err := asn1.Marshal(3390)
	if err != nil {
		return nil, fmt.Errorf("marshal version: %w", err)
	}
	versionField := asn1.RawValue{
		Class:      asn1.ClassContextSpecific,
		Tag:        0,
		IsCompound: true,
		Bytes:      versionBytes,
	}

	// Build x224 response [6] EXPLICIT OCTET STRING
	x224Bytes, err := asn1.Marshal(asn1.RawValue{
		Tag:   asn1.TagOctetString,
		Class: asn1.ClassUniversal,
		Bytes: x224Response,
	})
	if err != nil {
		return nil, fmt.Errorf("marshal x224 response: %w", err)
	}
	x224Field := asn1.RawValue{
		Class:      asn1.ClassContextSpecific,
		Tag:        6,
		IsCompound: true,
		Bytes:      x224Bytes,
	}

	// Build cert chain [7] EXPLICIT SEQUENCE OF OCTET STRING
	var certSequenceContent []byte
	for _, cert := range certChain {
		certOctetStr, err := asn1.Marshal(asn1.RawValue{
			Tag:   asn1.TagOctetString,
			Class: asn1.ClassUniversal,
			Bytes: cert,
		})
		if err != nil {
			return nil, fmt.Errorf("marshal cert: %w", err)
		}
		certSequenceContent = append(certSequenceContent, certOctetStr...)
	}
	// Wrap in SEQUENCE
	certSeqBytes, err := asn1.Marshal(asn1.RawValue{
		Tag:        asn1.TagSequence,
		Class:      asn1.ClassUniversal,
		IsCompound: true,
		Bytes:      certSequenceContent,
	})
	if err != nil {
		return nil, fmt.Errorf("marshal cert sequence: %w", err)
	}
	certField := asn1.RawValue{
		Class:      asn1.ClassContextSpecific,
		Tag:        7,
		IsCompound: true,
		Bytes:      certSeqBytes,
	}

	// Build server addr [9] EXPLICIT UTF8String.
	// NOTE: asn1.Marshal(string) defaults to PrintableString (tag 19), but the
	// IronRDP client strictly requires UTF8String (tag 12) — set the tag explicitly.
	addrBytes, err := asn1.Marshal(asn1.RawValue{
		Tag:   asn1.TagUTF8String,
		Class: asn1.ClassUniversal,
		Bytes: []byte(serverAddr),
	})
	if err != nil {
		return nil, fmt.Errorf("marshal server_addr: %w", err)
	}
	addrField := asn1.RawValue{
		Class:      asn1.ClassContextSpecific,
		Tag:        9,
		IsCompound: true,
		Bytes:      addrBytes,
	}

	// Marshal the full SEQUENCE
	return asn1.Marshal([]asn1.RawValue{versionField, x224Field, certField, addrField})
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

func (r *relay) handleIronRdpTunnel(w http.ResponseWriter, req *http.Request) {
	peerIP := extractPeerIP(req)

	// Not offered on eddsa relays. Refused before the slot is taken.
	if r.refuseInEdDSAMode(w, req, "ironrdp") {
		return
	}

	// Concurrency cap — check early before WS upgrade
	if !r.tryAcquireSlot() {
		logLine("warn", fmt.Sprintf("rejected: at concurrency cap (%d)", r.cfg.MaxTunnels), map[string]any{
			"peerIp": peerIP, "endpoint": "ironrdp",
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

	// Accept the WS upgrade — binary frames for RDCleanPath + raw RDP data.
	ws, err := websocket.Accept(w, req, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // origin checks at nginx
	})
	if err != nil {
		logLine("warn", fmt.Sprintf("ws upgrade failed: %s", err), map[string]any{
			"peerIp": peerIP, "endpoint": "ironrdp",
		})
		return
	}
	// Same raw-pipe reasoning as the /raw tunnel — see maxWSMessageBytes.
	ws.SetReadLimit(maxWSMessageBytes)
	defer ws.CloseNow()

	// Read the first binary message — the RDCleanPath request.
	// 30-second timeout for the initial message.
	readCtx, readCancel := context.WithTimeout(req.Context(), 30*time.Second)
	msgType, reqData, err := ws.Read(readCtx)
	readCancel()
	if err != nil {
		logLine("warn", fmt.Sprintf("read initial message failed: %s", err), map[string]any{
			"peerIp": peerIP, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusProtocolError, "expected RDCleanPath request")
		return
	}
	if msgType != websocket.MessageBinary {
		logLine("warn", "expected binary frame for RDCleanPath request", map[string]any{
			"peerIp": peerIP, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusProtocolError, "expected binary frame")
		return
	}

	// Parse the ASN.1 DER RDCleanPath request.
	cleanPathReq, err := parseRDCleanPathRequest(reqData)
	if err != nil {
		logLine("warn", fmt.Sprintf("RDCleanPath parse failed: %s", err), map[string]any{
			"peerIp": peerIP, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusProtocolError, "invalid RDCleanPath request")
		return
	}

	// Verify the JWS token from proxy_auth.
	claims, err := verifyRawToken(cleanPathReq.ProxyAuth, r.cfg)
	if err != nil {
		logLine("warn", fmt.Sprintf("rejected: jwt verify failed: %s", err), map[string]any{
			"peerIp":   peerIP,
			"endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusPolicyViolation, "invalid token")
		return
	}

	// Validate host/port against relay allowlist (defense in depth). Pinned, like
	// the live endpoints — targetAddr below is built from this address, not from
	// claims.Host, so nothing re-resolves between the check and the dial.
	target, err := r.guard.resolveTarget(req.Context(), claims.Host)
	if err != nil {
		logLine("warn", fmt.Sprintf("rejected: host not allowed (%s): %s", claims.Host, err), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusPolicyViolation, "host not allowed")
		return
	}
	if _, ok := r.cfg.AllowedPorts[claims.Port]; !ok {
		logLine("warn", fmt.Sprintf("rejected: port not allowed: %d", claims.Port), map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusPolicyViolation, "port not allowed")
		return
	}

	// Single-use nonce.
	if !r.nonces.claim(claims.Jti, claims.Exp) {
		logLine("warn", "rejected: nonce reused or missing", map[string]any{
			"peerIp": peerIP, "sub": claims.Sub, "jti": claims.Jti, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusPolicyViolation, "token already used")
		return
	}

	tunnelID := shortID(claims.Jti)
	targetAddr := net.JoinHostPort(target.String(), strconv.Itoa(claims.Port))

	logLine("info", fmt.Sprintf("ironrdp handshake [%s] → %s (client destination: %s)", tunnelID, targetAddr, cleanPathReq.Destination), map[string]any{
		"sub":      claims.Sub,
		"wsp":      claims.Wsp,
		"endpoint": "ironrdp",
	})

	// Dial TCP to the RDP server.
	dialer := net.Dialer{Timeout: r.cfg.TCPConnectTimeout}
	tcpConn, err := dialer.DialContext(req.Context(), "tcp", targetAddr)
	if err != nil {
		logLine("warn", fmt.Sprintf("tcp connect failed [%s]: %s", tunnelID, err), map[string]any{
			"sub": claims.Sub, "host": claims.Host, "port": claims.Port, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusInternalError, "backend unreachable")
		return
	}
	defer tcpConn.Close()

	if tc, ok := tcpConn.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
		_ = tc.SetKeepAlive(true)
		_ = tc.SetKeepAlivePeriod(60 * time.Second)
	}

	// RDP connection sequence (MS-RDPBCGR): the X.224 Connection Request/Confirm
	// negotiation happens in PLAINTEXT on the raw TCP socket FIRST. Only after the
	// negotiation selects TLS/Hybrid does the TLS handshake begin. Doing TLS first
	// corrupts the sequence and the host replies with a TLS internal_error alert.

	// 1. Relay the client's X.224 Connection Request (plaintext).
	_ = tcpConn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	if _, err := tcpConn.Write(cleanPathReq.X224PDU); err != nil {
		logLine("warn", fmt.Sprintf("x224 write failed [%s]: %s", tunnelID, err), map[string]any{
			"sub": claims.Sub, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusInternalError, "X.224 send failed")
		return
	}
	_ = tcpConn.SetWriteDeadline(time.Time{})

	// 2. Read the server's X.224 Connection Confirm (plaintext negotiation response).
	// X.224 response header is at least 7 bytes; 8KB is plenty for any response.
	x224Buf := make([]byte, 8192)
	_ = tcpConn.SetReadDeadline(time.Now().Add(15 * time.Second))
	n, err := tcpConn.Read(x224Buf)
	if err != nil {
		logLine("warn", fmt.Sprintf("x224 read failed [%s]: %s", tunnelID, err), map[string]any{
			"sub": claims.Sub, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusInternalError, "X.224 read failed")
		return
	}
	_ = tcpConn.SetReadDeadline(time.Time{})
	x224Response := x224Buf[:n]

	// 3. NOW the TLS handshake (the negotiation has selected TLS/Hybrid).
	// InsecureSkipVerify is intentional — the IronRDP client validates the cert
	// chain we relay back to it in the RDCleanPath response.
	tlsConn := tls.Client(tcpConn, &tls.Config{
		InsecureSkipVerify: true,
		// NOTE: no ALPN — RDP-over-TLS does not negotiate ALPN (mstsc never sends it).
		// Force TLS 1.2: Windows RDP NLA/CredSSP (HYBRID_EX) is unreliable over
		// TLS 1.3 — the host completes the 1.3 handshake then sends an internal_error
		// alert before NLA. TLS 1.2 is what mstsc/FreeRDP pin the NLA channel to.
		MaxVersion: tls.VersionTLS12,
		ServerName: claims.Host,
	})
	tlsCtx, tlsCancel := context.WithTimeout(req.Context(), 15*time.Second)
	err = tlsConn.HandshakeContext(tlsCtx)
	tlsCancel()
	if err != nil {
		logLine("warn", fmt.Sprintf("tls handshake failed [%s]: %s", tunnelID, err), map[string]any{
			"sub": claims.Sub, "host": claims.Host, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusInternalError, "TLS handshake failed")
		return
	}

	// 4. Capture the server certificate chain (DER) for the RDCleanPath response.
	cs := tlsConn.ConnectionState()
	peerCerts := cs.PeerCertificates
	certChain := make([][]byte, len(peerCerts))
	for i, cert := range peerCerts {
		certChain[i] = cert.Raw
	}
	// DEBUG: confirm the negotiated TLS version (0x0303 = TLS 1.2, 0x0304 = TLS 1.3).
	logLine("info", fmt.Sprintf("ironrdp host TLS [%s]: version=0x%04x cipher=0x%04x certs=%d", tunnelID, cs.Version, cs.CipherSuite, len(certChain)), map[string]any{"endpoint": "ironrdp"})

	// Build the RDCleanPath response.
	respData, err := buildRDCleanPathResponse(x224Response, certChain, targetAddr)
	if err != nil {
		logLine("warn", fmt.Sprintf("RDCleanPath response build failed [%s]: %s", tunnelID, err), map[string]any{
			"sub": claims.Sub, "endpoint": "ironrdp",
		})
		ws.Close(websocket.StatusInternalError, "response build failed")
		return
	}

	// Send RDCleanPath response back to browser.
	if err := ws.Write(req.Context(), websocket.MessageBinary, respData); err != nil {
		logLine("warn", fmt.Sprintf("ws write RDCleanPath response failed [%s]: %s", tunnelID, err), map[string]any{
			"sub": claims.Sub, "endpoint": "ironrdp",
		})
		return
	}

	logLine("info", fmt.Sprintf("ironrdp tunnel opened [%s] → %s (certs=%d, x224resp=%d bytes)", tunnelID, targetAddr, len(certChain), len(x224Response)), map[string]any{
		"sub":           claims.Sub,
		"wsp":           claims.Wsp,
		"desktopId":     claims.DesktopID,
		"desktopName":   claims.DesktopName,
		"activeTunnels": r.activeTunnels.Load(),
		"endpoint":      "ironrdp",
	})

	// Raw bidirectional byte pump — same pattern as runRawPump in tunnel.go
	// but over the TLS connection instead of raw TCP.
	startTs := time.Now()
	bytesUp, bytesDown := runRawPump(req.Context(), ws, tlsConn)
	dur := time.Since(startTs)

	logLine("info", fmt.Sprintf("ironrdp tunnel closed [%s]", tunnelID), map[string]any{
		"sub":       claims.Sub,
		"wsp":       claims.Wsp,
		"desktopId": claims.DesktopID,
		"host":      claims.Host,
		"port":      claims.Port,
		"bytesUp":   bytesUp,
		"bytesDown": bytesDown,
		"durSec":    int(dur.Seconds()),
		"endpoint":  "ironrdp",
	})
}

