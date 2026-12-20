package main

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"log"
	"net/url"
	"os"
	"strconv"
	"strings"
)

// vmeConfig is the resolved connection config for the VME / Morpheus appliance. Every field
// is security- or correctness-critical, so loadVMEConfig FAILS LOUD — no silent fallback.
type vmeConfig struct {
	baseURL  string // https://host[:port], no trailing slash
	username string // as typed in the appliance UI (sub-tenant users: "<tenantId>\user")
	password string // never logged; only ever sent in the /oauth/token form body
	tls      *tls.Config
}

func loadVMEConfig() vmeConfig {
	raw := strings.TrimSpace(os.Getenv("VME_API_URL"))
	if raw == "" {
		log.Fatal("[MORPHEUS-AGENT] FATAL: VME_API_URL is required (e.g. https://vme.example.com)")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		log.Fatalf("[MORPHEUS-AGENT] FATAL: VME_API_URL %q is not a valid URL", raw)
	}
	if u.Scheme != "https" {
		// The password and bearer token ride this connection — cleartext is never acceptable.
		log.Fatalf("[MORPHEUS-AGENT] FATAL: VME_API_URL must be https:// (got %q)", u.Scheme)
	}

	username := os.Getenv("VME_USERNAME")
	password := os.Getenv("VME_PASSWORD")
	if strings.TrimSpace(username) == "" || password == "" {
		log.Fatal("[MORPHEUS-AGENT] FATAL: VME_USERNAME and VME_PASSWORD are required")
	}

	return vmeConfig{
		baseURL:  u.Scheme + "://" + u.Host,
		username: username,
		password: password,
		tls:      buildVMETLS(),
	}
}

// buildVMETLS decides how the OUTBOUND connection to the appliance verifies its cert. VME
// ships a self-signed cert, so an explicit choice is DEMANDED — never a silent
// InsecureSkipVerify (that would let anyone on the path MITM the password + token):
//   - VME_TLS_FINGERPRINT — pin the server cert's SHA-256 (hex, colons optional).
//   - VME_CA_CERT         — path to a CA PEM to trust (proper PKI).
//   - VME_TLS_INSECURE=true — explicit, logged opt-out (lab only).
//
// None set → FATAL. Same gate as the Proxmox agent.
func buildVMETLS() *tls.Config {
	fingerprint := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(os.Getenv("VME_TLS_FINGERPRINT")), ":", ""))
	caPath := strings.TrimSpace(os.Getenv("VME_CA_CERT"))
	insecure, _ := strconv.ParseBool(os.Getenv("VME_TLS_INSECURE"))

	switch {
	case fingerprint != "":
		if b, err := hex.DecodeString(fingerprint); err != nil || len(b) != sha256.Size {
			log.Fatal("[MORPHEUS-AGENT] FATAL: VME_TLS_FINGERPRINT must be a SHA-256 fingerprint (64 hex chars, colons optional)")
		}
		logLine("info", "vme TLS: pinned SHA-256 fingerprint", nil)
		return &tls.Config{
			MinVersion:         tls.VersionTLS12,
			InsecureSkipVerify: true, // #nosec G402 — replaced by the explicit pin below
			VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
				if len(rawCerts) == 0 {
					return fmt.Errorf("appliance presented no certificate")
				}
				sum := sha256.Sum256(rawCerts[0])
				if got := hex.EncodeToString(sum[:]); got != fingerprint {
					return fmt.Errorf("appliance cert fingerprint mismatch: expected %s got %s", fingerprint, got)
				}
				return nil
			},
		}
	case caPath != "":
		pem, err := os.ReadFile(caPath)
		if err != nil {
			log.Fatalf("[MORPHEUS-AGENT] FATAL: cannot read VME_CA_CERT %q: %s", caPath, err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			log.Fatalf("[MORPHEUS-AGENT] FATAL: VME_CA_CERT %q contained no valid PEM certificate", caPath)
		}
		logLine("info", "vme TLS: verifying against VME_CA_CERT", nil)
		return &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool}
	case insecure:
		logLine("warn", "vme TLS: VME_TLS_INSECURE=true — server certificate NOT verified (lab only; do not use in production)", nil)
		return &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: true} // #nosec G402 — explicit operator opt-out
	default:
		log.Fatal("[MORPHEUS-AGENT] FATAL: how to verify the appliance TLS certificate is not configured. " +
			"Set VME_TLS_FINGERPRINT (recommended for the stock self-signed cert), or VME_CA_CERT, or VME_TLS_INSECURE=true (lab only).")
	}
	return nil
}
