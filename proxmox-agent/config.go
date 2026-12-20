package main

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"log"
	"net"
	"os"
	"strconv"
	"strings"
)

// agent holds resolved config and is the receiver for all HTTP handlers. Unlike the
// Hyper-V agent this is pure REST-over-HTTPS — no PowerShell, no OS coupling — so it
// runs anywhere (a small Linux VM off the cluster, per the deployment plan).
type agent struct {
	apiKey string     // inbound X-Api-Key for THIS agent's own HTTP API
	px     *pxClient  // outbound client to the Proxmox VE REST API
	// defaultNode is the cluster node clone/status ops target when the request omits one.
	defaultNode string
	// healthAuthRequired mirrors the Hyper-V agent: /api/health waives the key only on a
	// loopback bind (local monitoring). Exposed to the LAN → health needs the key too, so
	// it can't be used for unauthenticated recon / DoS.
	healthAuthRequired bool
	// Inbound TLS for THIS agent's own listener (empty = plaintext, guarded above).
	inTLSCert string
	inTLSKey  string
}

// buildAgent reads config from env (FAIL LOUD — no silent fallback on anything
// security- or correctness-critical) and assembles the agent + Proxmox client.
func buildAgent() (*agent, string, bool) {
	apiKey := os.Getenv("AGENT_API_KEY")
	if apiKey == "" {
		log.Fatal("[PROXMOX-AGENT] FATAL: AGENT_API_KEY env var is required")
	}

	apiURL := os.Getenv("PROXMOX_API_URL")
	if apiURL == "" {
		log.Fatal("[PROXMOX-AGENT] FATAL: PROXMOX_API_URL env var is required (e.g. https://pve1.example.com:8006)")
	}

	// Proxmox API token auth: header `Authorization: PVEAPIToken=<id>=<secret>`.
	// id form is user@realm!tokenname, e.g. svc-vdi@pve!agent.
	tokenID := os.Getenv("PROXMOX_TOKEN_ID")
	tokenSecret := os.Getenv("PROXMOX_TOKEN_SECRET")
	if tokenID == "" || tokenSecret == "" {
		log.Fatal("[PROXMOX-AGENT] FATAL: PROXMOX_TOKEN_ID and PROXMOX_TOKEN_SECRET are required (create a least-privilege API token; do NOT use root@pam)")
	}
	if !strings.Contains(tokenID, "!") {
		log.Fatalf("[PROXMOX-AGENT] FATAL: PROXMOX_TOKEN_ID must be of the form user@realm!tokenname (got %q)", tokenID)
	}

	defaultNode := os.Getenv("PROXMOX_NODE")
	if defaultNode == "" {
		log.Fatal("[PROXMOX-AGENT] FATAL: PROXMOX_NODE env var is required (the node clones land on / are targeted, e.g. pve1)")
	}

	tlsCfg := buildProxmoxTLS()

	px := newPxClient(strings.TrimRight(apiURL, "/"), tokenID, tokenSecret, tlsCfg)

	bind := envOr("AGENT_BIND", "127.0.0.1")
	loopback := isLoopbackBind(bind)

	portStr := envOr("AGENT_PORT", "5600")
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		log.Fatalf("[PROXMOX-AGENT] FATAL: invalid AGENT_PORT: %q", portStr)
	}

	// This agent's OWN inbound API carries the API key + returns VM inventory. Refuse to
	// serve it in cleartext on a network bind unless the operator explicitly accepts the
	// risk (e.g. TLS terminated by a reverse proxy). NOTE: this is the INBOUND listener;
	// the OUTBOUND Proxmox connection is always HTTPS (see buildProxmoxTLS).
	inTLSCert := os.Getenv("AGENT_TLS_CERT")
	inTLSKey := os.Getenv("AGENT_TLS_KEY")
	if (inTLSCert == "") != (inTLSKey == "") {
		log.Fatal("[PROXMOX-AGENT] FATAL: AGENT_TLS_CERT and AGENT_TLS_KEY must be set together")
	}
	if !loopback && inTLSCert == "" {
		if allow, _ := strconv.ParseBool(os.Getenv("AGENT_ALLOW_INSECURE")); !allow {
			log.Fatalf("[PROXMOX-AGENT] FATAL: bind %q is network-reachable but AGENT_TLS_CERT/KEY are unset. "+
				"Set them, or bind 127.0.0.1, or set AGENT_ALLOW_INSECURE=true (only if TLS is terminated upstream).", bind)
		}
		logLine("warn", "AGENT_ALLOW_INSECURE=true — serving the agent API in cleartext on a network bind; ensure TLS is terminated upstream", nil)
	}

	a := &agent{
		apiKey:             apiKey,
		px:                 px,
		defaultNode:        defaultNode,
		healthAuthRequired: !loopback,
		inTLSCert:          inTLSCert,
		inTLSKey:           inTLSKey,
	}
	addr := fmt.Sprintf("%s:%d", bind, port)
	return a, addr, loopback
}

// buildProxmoxTLS decides how the OUTBOUND connection to Proxmox verifies the server
// cert. Proxmox ships a self-signed cert by default, so we DEMAND an explicit choice —
// no silent InsecureSkipVerify (that would let anyone MITM the token + guest data):
//   - PROXMOX_TLS_FINGERPRINT — pin the server cert's SHA-256 (like Proxmox cluster-join).
//   - PROXMOX_CA_CERT         — path to a CA PEM to trust (proper PKI or the node's CA).
//   - PROXMOX_TLS_INSECURE=true — explicit, logged opt-out (lab only).
// None set → FATAL. This is the single most important security gate in the agent.
func buildProxmoxTLS() *tls.Config {
	fingerprint := strings.ToLower(strings.ReplaceAll(os.Getenv("PROXMOX_TLS_FINGERPRINT"), ":", ""))
	caPath := os.Getenv("PROXMOX_CA_CERT")
	insecure, _ := strconv.ParseBool(os.Getenv("PROXMOX_TLS_INSECURE"))

	switch {
	case fingerprint != "":
		// Pin the leaf cert. Skip the library chain check (self-signed) but verify the
		// exact SHA-256 ourselves — a fingerprint mismatch is a hard failure.
		logLine("info", "proxmox TLS: pinned SHA-256 fingerprint", nil)
		return &tls.Config{
			InsecureSkipVerify: true, // #nosec G402 — replaced by the explicit pin below
			VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
				if len(rawCerts) == 0 {
					return fmt.Errorf("proxmox presented no certificate")
				}
				sum := sha256.Sum256(rawCerts[0])
				got := hex.EncodeToString(sum[:])
				if got != fingerprint {
					return fmt.Errorf("proxmox cert fingerprint mismatch: expected %s got %s", fingerprint, got)
				}
				return nil
			},
		}
	case caPath != "":
		pem, err := os.ReadFile(caPath)
		if err != nil {
			log.Fatalf("[PROXMOX-AGENT] FATAL: cannot read PROXMOX_CA_CERT %q: %s", caPath, err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			log.Fatalf("[PROXMOX-AGENT] FATAL: PROXMOX_CA_CERT %q contained no valid PEM certificate", caPath)
		}
		logLine("info", "proxmox TLS: verifying against PROXMOX_CA_CERT", nil)
		return &tls.Config{RootCAs: pool}
	case insecure:
		logLine("warn", "proxmox TLS: PROXMOX_TLS_INSECURE=true — server certificate NOT verified (lab only; do not use in production)", nil)
		return &tls.Config{InsecureSkipVerify: true} // #nosec G402 — explicit operator opt-out
	default:
		log.Fatal("[PROXMOX-AGENT] FATAL: how to verify the Proxmox TLS certificate is not configured. " +
			"Set PROXMOX_TLS_FINGERPRINT (SHA-256 pin, recommended), or PROXMOX_CA_CERT (CA PEM path), " +
			"or PROXMOX_TLS_INSECURE=true (lab only). Refusing to connect without an explicit choice.")
		return nil // unreachable
	}
}

// isLoopbackBind reports whether the bind address is loopback-only (unreachable from
// the network). Anything else (0.0.0.0, ::, a LAN IP) is treated as exposed.
func isLoopbackBind(bind string) bool {
	if strings.EqualFold(strings.TrimSpace(bind), "localhost") {
		return true
	}
	ip := net.ParseIP(bind)
	return ip != nil && ip.IsLoopback()
}
