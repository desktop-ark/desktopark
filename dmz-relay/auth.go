// ============================================================================
// Token verification for both modes + single-use nonce store.
//
// Raw mode:  JWS — signed, not encrypted. Payload has no creds. HS256 in
//            the legacy key mode, EdDSA (Ed25519, aud = RELAY_ID) in eddsa.
// Guac mode: JWE (dir + A256GCM) — encrypted. Payload has creds in
//            `rdp` (RDP) or `vnc` (VNC), selected by `protocol` field.
//            Legacy key mode only: eddsa relays hold no symmetric key.
//
// Both modes share the same jti single-use enforcement, the same expiry
// logic, and the same host/port allowlist checks.
// ============================================================================

package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	jose "github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
)

// ---------------------------------------------------------------------------
// Payload types — match the Next.js mint endpoint exactly
// ---------------------------------------------------------------------------

// rawClaims is the JWS payload for /rdp-tunnel. No credentials.
type rawClaims struct {
	Sub         string `json:"sub"`
	Jti         string `json:"jti"`
	Wsp         string `json:"wsp"`
	DesktopID   string `json:"desktopId"`
	DesktopName string `json:"desktopName"`
	Host        string `json:"host"`
	// VmId, when present, marks a Hyper-V destination whose live IP is resolved
	// at connect time (Host is left empty by the minter). Mutually exclusive
	// with Host in practice.
	VmId string `json:"vmId,omitempty"`
	// PowerOn carries the pool's "power on the desktop when a user connects" policy.
	// When true (and VmId is set), the relay asks the agent to ensure the desktop is
	// running before resolving its IP. It's a signed claim minted by Next.js — a
	// client can't forge it, so the policy stays server-side.
	PowerOn bool `json:"powerOn,omitempty"`
	Port    int  `json:"port"`
	Iat  int64  `json:"iat"`
	Exp  int64  `json:"exp"`
}

// rdpSettings is the credential + display block inside a JWE token for RDP.
type rdpSettings struct {
	Username   string `json:"username"`
	Password   string `json:"password"`
	Domain     string `json:"domain,omitempty"`
	Security   string `json:"security,omitempty"`
	IgnoreCert bool   `json:"ignore-cert,omitempty"`
	// Quality-preset knobs (browser path). Absent ⇒ legacy defaults: ColorDepth 0 → 32,
	// FontSmoothing nil → true. A pointer distinguishes "explicitly false" from "absent".
	ColorDepth    int   `json:"color-depth,omitempty"`
	FontSmoothing *bool `json:"font-smoothing,omitempty"`
	Width         int   `json:"width,omitempty"`
	Height        int   `json:"height,omitempty"`
}

// vncSettings is the credential + display block inside a JWE token for VNC.
// Username is optional — when provided, guacd uses Mac OS X Security Type (type 33)
// which authenticates with the Mac's login credentials. When empty, guacd uses
// standard VNC Authentication (type 2) with password only.
type vncSettings struct {
	Username string `json:"username,omitempty"`
	Password string `json:"password"`
	Width    int    `json:"width,omitempty"`
	Height   int    `json:"height,omitempty"`
}

// guacClaims is the JWE plaintext payload for /guac. Carries creds.
// Protocol selects which settings block the relay reads: "rdp" or "vnc".
// Defaults to "rdp" when empty for backward compatibility.
type guacClaims struct {
	Sub         string      `json:"sub"`
	Jti         string      `json:"jti"`
	Wsp         string      `json:"wsp"`
	DesktopID   string      `json:"desktopId"`
	DesktopName string      `json:"desktopName"`
	Host        string      `json:"host"`
	// VmId/PowerOn: Hyper-V destinations resolve the LIVE IP at connect time (Host is
	// left empty by the minter), same as the raw path — so browser connect works too.
	VmId        string      `json:"vmId,omitempty"`
	PowerOn     bool        `json:"powerOn,omitempty"`
	Port        int         `json:"port"`
	Protocol    string      `json:"protocol,omitempty"`
	RDP         rdpSettings `json:"rdp"`
	VNC         vncSettings `json:"vnc"`
	Iat         int64       `json:"iat"`
	Exp         int64       `json:"exp"`
}

// effectiveProtocol returns "rdp" or "vnc", defaulting to "rdp" when empty.
func (c *guacClaims) effectiveProtocol() string {
	if c.Protocol == "vnc" {
		return "vnc"
	}
	return "rdp"
}

// ---------------------------------------------------------------------------
// JWS (raw mode) verification
// ---------------------------------------------------------------------------

// verifyRawToken verifies a raw-tunnel JWS under the relay's key mode and
// returns the claims on success. The accepted alg is pinned per mode so there
// is no alg confusion: legacy accepts ONLY HS256 (shared secret), eddsa accepts
// ONLY EdDSA (Ed25519 public key) and additionally requires aud == RELAY_ID, so
// a token minted for one customer's relay can't be replayed against another.
// Tokens that look like a JWE (5-segment) and anything malformed are rejected.
func verifyRawToken(token string, cfg *config) (*rawClaims, error) {
	// Reject obvious JWE by segment count (JWS has 3 segments, JWE has 5).
	if strings.Count(token, ".") != 2 {
		return nil, fmt.Errorf("not a JWS")
	}

	var claims rawClaims
	switch cfg.KeyMode {
	case keyModeLegacy:
		if len(cfg.HMACSecret) == 0 {
			return nil, fmt.Errorf("legacy key mode has no HMAC secret")
		}
		parsed, err := jwt.ParseSigned(token, []jose.SignatureAlgorithm{jose.HS256})
		if err != nil {
			return nil, fmt.Errorf("parse: %w", err)
		}
		if err := parsed.Claims(cfg.HMACSecret, &claims); err != nil {
			return nil, fmt.Errorf("verify: %w", err)
		}

	case keyModeEdDSA:
		if len(cfg.VerifyPubKey) != ed25519.PublicKeySize || cfg.RelayID == "" {
			return nil, fmt.Errorf("eddsa key mode is missing its public key or relay id")
		}
		parsed, err := jwt.ParseSigned(token, []jose.SignatureAlgorithm{jose.EdDSA})
		if err != nil {
			return nil, fmt.Errorf("parse: %w", err)
		}
		// Decode the registered claims alongside ours purely for `aud`, which
		// go-jose unmarshals from either a JSON string or an array.
		var std jwt.Claims
		if err := parsed.Claims(cfg.VerifyPubKey, &claims, &std); err != nil {
			return nil, fmt.Errorf("verify: %w", err)
		}
		// Exactly one audience, exactly this relay. A missing aud, a different
		// relay's id, or a multi-audience token are all refused.
		if len(std.Audience) != 1 || std.Audience[0] != cfg.RelayID {
			return nil, fmt.Errorf("aud mismatch (want this relay's RELAY_ID)")
		}

	default:
		return nil, fmt.Errorf("unknown key mode %q", cfg.KeyMode)
	}

	if err := validateTimeClaims(claims.Iat, claims.Exp); err != nil {
		return nil, err
	}
	return &claims, nil
}

// ---------------------------------------------------------------------------
// JWE (guac mode) decryption
// ---------------------------------------------------------------------------

// verifyGuacToken decrypts a JWE using `dir` + `A256GCM` with the given key.
// Rejects tokens that look like a JWS, or that use any other alg/enc.
func verifyGuacToken(token string, key []byte) (*guacClaims, error) {
	// Belt and braces: eddsa mode holds no JWE key, and callers refuse before
	// getting here — but never attempt a decrypt with an empty/short key.
	if len(key) != 32 {
		return nil, fmt.Errorf("no JWE key configured")
	}
	// Reject obvious JWS by segment count.
	if strings.Count(token, ".") != 4 {
		return nil, fmt.Errorf("not a JWE")
	}

	parsed, err := jwt.ParseEncrypted(
		token,
		[]jose.KeyAlgorithm{jose.DIRECT},
		[]jose.ContentEncryption{jose.A256GCM},
	)
	if err != nil {
		return nil, fmt.Errorf("parse: %w", err)
	}

	var claims guacClaims
	if err := parsed.Claims(key, &claims); err != nil {
		return nil, fmt.Errorf("decrypt: %w", err)
	}

	if err := validateTimeClaims(claims.Iat, claims.Exp); err != nil {
		return nil, err
	}
	return &claims, nil
}

// validateTimeClaims applies a small clock skew window.
func validateTimeClaims(iat, exp int64) error {
	now := time.Now().Unix()
	const skew = 30
	if iat != 0 && iat > now+skew {
		return fmt.Errorf("iat in the future")
	}
	if exp == 0 {
		return fmt.Errorf("missing exp")
	}
	if exp < now-skew {
		return fmt.Errorf("token expired")
	}
	return nil
}

// ---------------------------------------------------------------------------
// Single-use nonce store (jti)
// ---------------------------------------------------------------------------

// nonceStore maps jti -> expiry (epoch seconds). A background GC sweeps
// expired entries on an interval. Process-local only; if we ever scale to
// multiple relay instances, this needs a store they all share.
type nonceStore struct {
	mu   sync.Mutex
	seen map[string]int64
}

func newNonceStore() *nonceStore {
	return &nonceStore{seen: make(map[string]int64)}
}

// claim atomically inserts jti if it hasn't been seen yet.
// Returns true on success (this is the first use), false on reuse.
func (n *nonceStore) claim(jti string, exp int64) bool {
	if jti == "" {
		return false
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if _, ok := n.seen[jti]; ok {
		return false
	}
	n.seen[jti] = exp
	return true
}

func (n *nonceStore) runGC(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			n.sweep()
		}
	}
}

func (n *nonceStore) sweep() {
	now := time.Now().Unix()
	n.mu.Lock()
	defer n.mu.Unlock()
	removed := 0
	for jti, exp := range n.seen {
		if exp < now {
			delete(n.seen, jti)
			removed++
		}
	}
	if removed > 0 {
		logLine("info", fmt.Sprintf("nonce GC: removed %d expired entries", removed), nil)
	}
}

// ---------------------------------------------------------------------------
// Small helpers used by main.go
// ---------------------------------------------------------------------------

// decodeBase64Key accepts any of the four common base64 variants: standard
// and url-safe, padded or raw. Node's Buffer.from(x, "base64") is lenient
// about padding; we match that here so a key that works in Next.js also
// works in the relay.
func decodeBase64Key(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	for _, enc := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		if b, err := enc.DecodeString(s); err == nil {
			return b, nil
		}
	}
	return nil, fmt.Errorf("value is not valid base64 in any standard encoding")
}

// jsonMap is a stable, compact JSON encoder for log extras. Keys sorted for
// deterministic log output (makes grepping easier).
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
