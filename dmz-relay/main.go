// ============================================================================
// DesktopArk DMZ Relay — unified WebSocket bridge
//
// Two endpoints, one Go binary:
//
//   /rdp-tunnel  — raw WS <-> TCP pump for native RDP clients (Tauri)
//                  Auth: JWS (HS256 legacy / EdDSA eddsa), payload carries
//                  host+port, no creds.
//
//   /guac        — WS <-> TCP proxy to guacd for browser clients
//                  Auth: JWE (dir + A256GCM), payload carries host+port AND
//                  RDP credentials that are injected into the guacd handshake.
//                  The browser never sees the credentials. Legacy key mode only.
//
// Both endpoints share:
//   - Single-use jti enforcement
//   - TUNNEL_HOST_ALLOWLIST_REGEX
//   - TUNNEL_ALLOWED_PORTS
//   - RELAY_MAX_TUNNELS concurrency cap
//   - Byte-counted audit logging
//   - Graceful SIGTERM/SIGINT shutdown
//
// Key modes (chosen at startup, see loadKeyConfig):
//   - legacy: shared TUNNEL_HMAC_SECRET + TUNNEL_ENC_KEY. Anyone holding them
//             can MINT tokens — fine for relays we run, not for customer boxes.
//   - eddsa:  TUNNEL_VERIFY_PUBKEY (Ed25519) + RELAY_ID. The relay can only
//             VERIFY; the signing key never leaves the web app. JWE paths
//             (/guac, /bridge sessions, /ironrdp) are unavailable.
//
// Security posture:
//   - Fail loud on missing env vars (no silent fallbacks)
//   - Credentials never in JWS; only in JWE payload
//   - Browser cannot choose destination — host+port come from the signed/
//     encrypted token, which was minted server-side by Next.js
//   - Relay re-validates host+port against its own allowlist as defense in
//     depth even though the mint API already checks them
// ============================================================================

package main

import (
	"context"
	"crypto/ed25519"
	"fmt"
	"log"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// ---------------------------------------------------------------------------
// Config — populated from env at startup, read-only after that
// ---------------------------------------------------------------------------

type config struct {
	Port int
	Bind string

	// KeyMode is keyModeLegacy or keyModeEdDSA — exactly one key set is
	// populated, the other is left nil/empty (loadKeyConfig enforces this).
	KeyMode string
	// Legacy: shared HS256 secret (raw JWS) + AES-256 key (guac JWE).
	HMACSecret []byte
	EncKey     []byte
	// EdDSA: Ed25519 public key that verifies raw JWS, and this relay's own id,
	// which every token's `aud` must equal.
	VerifyPubKey ed25519.PublicKey
	RelayID      string

	// AllowedNets is the destination allowlist, as real CIDRs. It replaced a
	// prefix regex that `10.attacker.com` walked straight through — see
	// netguard.go for why the check AND the pinning both matter.
	AllowedNets       []netip.Prefix
	AllowedPorts      map[int]struct{}
	MaxTunnels        int
	GuacdHost         string
	GuacdPort         int
	TCPConnectTimeout time.Duration

	// Hyper-V agent — only required when tokens carry a vmId to resolve. Empty
	// AgentBaseURL leaves resolution disabled (RAS/AWS/VNC tokens are unaffected).
	AgentBaseURL      string
	AgentAPIKey       string
	AgentInsecureTLS  bool
	ResolveTimeout    time.Duration
	ResolveRetries    int
	ResolveRetryDelay time.Duration
	// PowerOnTimeout bounds a single ensure-running call. A cold boot + DHCP can take
	// ~a minute, so this is much longer than ResolveTimeout. Only used when a token
	// carries the power-on-on-connect flag.
	PowerOnTimeout time.Duration

	// Web control-plane callback for session events (layer 2 connect/disconnect).
	// Optional: when WebBaseURL/CallbackKey are unset, session-event reporting
	// is DISABLED (logged loud at startup) and tunneling is unaffected — sessions
	// then close only via the client beacon + inactivity backstop.
	// CallbackKey is VDI_INTERNAL_SECRET in legacy mode and the per-relay
	// RELAY_MACHINE_KEY in eddsa mode; either way it goes in x-internal-secret.
	WebBaseURL  string
	CallbackKey string
	WebTimeout  time.Duration
}

// maxWSMessageBytes is the per-message read ceiling on every inbound WS we
// accept (SetReadLimit). It is NOT a protocol limit — our tunnel is a raw byte
// pipe, so a "message" is just however much the client's loopback read returned
// (up to 128 KiB), not a meaningful unit. coder/websocket buffers a whole
// message in RAM before handing it over, so it defaults to 32 KiB and CLOSES
// the connection (status 1009) on anything larger. That default silently held
// until a camera keyframe arrived as one ~40 KB read and killed live sessions
// mid-RDP ("ws.Read: failed to read: read limited at 32769 bytes").
//
// 1 MiB = ~8x the largest chunk a client can physically send, so there is
// headroom without going unbounded. Do NOT set -1 ("any size"): the library
// allocates the full message first, so MaxTunnels authenticated clients could
// each stream an unbounded message and OOM the gateway, dropping every session
// on it. Bounded worst case here is MaxTunnels x 1 MiB transient.
const maxWSMessageBytes int64 = 1 << 20

func loadConfig() (*config, error) {
	portStr := envOr("RELAY_PORT", "8765")
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 || port > 65535 {
		return nil, fmt.Errorf("invalid RELAY_PORT: %q", portStr)
	}

	cfg := &config{}
	if err := loadKeyConfig(cfg); err != nil {
		return nil, err
	}

	// The old TUNNEL_HOST_ALLOWLIST_REGEX is gone, not deprecated. A box that
	// still sets it must fail to start rather than boot with a wider allowlist
	// than its operator thinks it has — silently ignoring a security setting is
	// worse than refusing to run.
	if v := os.Getenv("TUNNEL_HOST_ALLOWLIST_REGEX"); v != "" {
		return nil, fmt.Errorf(
			"TUNNEL_HOST_ALLOWLIST_REGEX is no longer supported (a prefix regex let `10.attacker.com` through); " +
				"remove it and use TUNNEL_HOST_ALLOWLIST_CIDRS instead, e.g. TUNNEL_HOST_ALLOWLIST_CIDRS=" + defaultAllowlistCIDRs)
	}
	allowedNets, err := parseAllowlistCIDRs(envOr("TUNNEL_HOST_ALLOWLIST_CIDRS", defaultAllowlistCIDRs))
	if err != nil {
		return nil, fmt.Errorf("invalid TUNNEL_HOST_ALLOWLIST_CIDRS: %w", err)
	}

	portsStr := envOr("TUNNEL_ALLOWED_PORTS", "3389,5900")
	ports := make(map[int]struct{})
	for _, p := range strings.Split(portsStr, ",") {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		n, err := strconv.Atoi(p)
		if err != nil || n <= 0 || n >= 65536 {
			return nil, fmt.Errorf("invalid TUNNEL_ALLOWED_PORTS entry: %q", p)
		}
		ports[n] = struct{}{}
	}
	if len(ports) == 0 {
		return nil, fmt.Errorf("TUNNEL_ALLOWED_PORTS must contain at least one valid port")
	}

	maxTunnels, err := strconv.Atoi(envOr("RELAY_MAX_TUNNELS", "100"))
	if err != nil || maxTunnels <= 0 {
		return nil, fmt.Errorf("invalid RELAY_MAX_TUNNELS")
	}

	guacdPort, err := strconv.Atoi(envOr("GUACD_PORT", "4822"))
	if err != nil || guacdPort <= 0 || guacdPort >= 65536 {
		return nil, fmt.Errorf("invalid GUACD_PORT")
	}

	// Hyper-V agent resolver — URL and key must be set together (fail loud).
	agentURL := os.Getenv("HYPERV_AGENT_URL")
	agentKey := os.Getenv("HYPERV_AGENT_API_KEY")
	if agentURL != "" && agentKey == "" {
		return nil, fmt.Errorf("HYPERV_AGENT_URL is set but HYPERV_AGENT_API_KEY is missing")
	}
	if agentKey != "" && agentURL == "" {
		return nil, fmt.Errorf("HYPERV_AGENT_API_KEY is set but HYPERV_AGENT_URL is missing")
	}
	agentInsecure := false
	if v := os.Getenv("HYPERV_AGENT_INSECURE_TLS"); v != "" {
		b, perr := strconv.ParseBool(v)
		if perr != nil {
			return nil, fmt.Errorf("invalid HYPERV_AGENT_INSECURE_TLS: %q (use true/false)", v)
		}
		agentInsecure = b
	}
	resolveRetries, err := strconv.Atoi(envOr("HYPERV_AGENT_RETRIES", "5"))
	if err != nil || resolveRetries < 0 {
		return nil, fmt.Errorf("invalid HYPERV_AGENT_RETRIES")
	}
	powerOnTimeoutSecs, err := strconv.Atoi(envOr("HYPERV_AGENT_POWERON_TIMEOUT_SECS", "100"))
	if err != nil || powerOnTimeoutSecs <= 0 {
		return nil, fmt.Errorf("invalid HYPERV_AGENT_POWERON_TIMEOUT_SECS")
	}

	// Web session-event callback — WEB_BASE_URL + the mode's callback key
	// (VDI_INTERNAL_SECRET legacy / RELAY_MACHINE_KEY eddsa) must be set together
	// (fail loud, mirroring the agent URL/key pairing); both empty leaves
	// reporting disabled without failing the relay.
	webURL := os.Getenv("WEB_BASE_URL")
	callbackVar := "VDI_INTERNAL_SECRET"
	if cfg.KeyMode == keyModeEdDSA {
		callbackVar = "RELAY_MACHINE_KEY"
	}
	callbackKey := os.Getenv(callbackVar)
	if webURL != "" && callbackKey == "" {
		return nil, fmt.Errorf("WEB_BASE_URL is set but %s is missing", callbackVar)
	}
	if callbackKey != "" && webURL == "" {
		return nil, fmt.Errorf("%s is set but WEB_BASE_URL is missing", callbackVar)
	}

	cfg.Port = port
	cfg.Bind = envOr("RELAY_BIND", "127.0.0.1")
	cfg.AllowedNets = allowedNets
	cfg.AllowedPorts = ports
	cfg.MaxTunnels = maxTunnels
	cfg.GuacdHost = envOr("GUACD_HOST", "127.0.0.1")
	cfg.GuacdPort = guacdPort
	cfg.TCPConnectTimeout = 10 * time.Second
	cfg.AgentBaseURL = agentURL
	cfg.AgentAPIKey = agentKey
	cfg.AgentInsecureTLS = agentInsecure
	cfg.ResolveTimeout = 10 * time.Second
	cfg.ResolveRetries = resolveRetries
	cfg.ResolveRetryDelay = 1 * time.Second
	cfg.PowerOnTimeout = time.Duration(powerOnTimeoutSecs) * time.Second
	cfg.WebBaseURL = webURL
	cfg.CallbackKey = callbackKey
	cfg.WebTimeout = 3 * time.Second
	return cfg, nil
}

// Key modes. See the file header for what each one trusts.
const (
	keyModeLegacy = "legacy"
	keyModeEdDSA  = "eddsa"
)

// relayIDPattern is the canonical 8-4-4-4-12 hex UUID shape. RELAY_ID is
// compared byte-for-byte against `aud`, so it must be written exactly as the
// web app stores it (Postgres renders UUIDs lowercase).
var relayIDPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// loadKeyConfig picks the key mode and fills the matching key fields on cfg.
//
// TUNNEL_VERIFY_PUBKEY present => eddsa, otherwise legacy. Each mode REFUSES the
// other mode's variables instead of ignoring them: a box with both sets is
// ambiguous, and in particular an eddsa relay that still has the shared HMAC
// secret on disk would silently remain a token-minting box — the exact thing
// eddsa mode exists to prevent.
func loadKeyConfig(cfg *config) error {
	pubB64 := os.Getenv("TUNNEL_VERIFY_PUBKEY")
	if pubB64 != "" {
		for _, v := range []string{"TUNNEL_HMAC_SECRET", "TUNNEL_ENC_KEY", "VDI_INTERNAL_SECRET"} {
			if os.Getenv(v) != "" {
				return fmt.Errorf("%s must not be set in eddsa key mode (TUNNEL_VERIFY_PUBKEY is set) — remove it", v)
			}
		}
		// Base64 of the RAW 32-byte key (not PEM/SPKI). decodeBase64Key is
		// lenient on padding/url-safe, matching how the other keys are read.
		pub, err := decodeBase64Key(pubB64)
		if err != nil {
			return fmt.Errorf("TUNNEL_VERIFY_PUBKEY invalid: %w", err)
		}
		if len(pub) != ed25519.PublicKeySize {
			return fmt.Errorf("TUNNEL_VERIFY_PUBKEY must decode to exactly %d bytes (raw Ed25519 public key), got %d", ed25519.PublicKeySize, len(pub))
		}
		relayID := os.Getenv("RELAY_ID")
		if relayID == "" {
			return fmt.Errorf("RELAY_ID is required in eddsa key mode")
		}
		if !relayIDPattern.MatchString(relayID) {
			return fmt.Errorf("RELAY_ID must be a UUID (8-4-4-4-12 hex), got %q", relayID)
		}
		cfg.KeyMode = keyModeEdDSA
		cfg.VerifyPubKey = ed25519.PublicKey(pub)
		cfg.RelayID = relayID
		return nil
	}

	for _, v := range []string{"RELAY_ID", "RELAY_MACHINE_KEY"} {
		if os.Getenv(v) != "" {
			return fmt.Errorf("%s is only valid in eddsa key mode, but TUNNEL_VERIFY_PUBKEY is unset — set it or remove %s", v, v)
		}
	}

	hmac := os.Getenv("TUNNEL_HMAC_SECRET")
	if len(hmac) < 32 {
		return fmt.Errorf("TUNNEL_HMAC_SECRET must be at least 32 characters (or set TUNNEL_VERIFY_PUBKEY for eddsa key mode)")
	}

	// TUNNEL_ENC_KEY is base64 of 32 raw bytes (AES-256 key for JWE dir mode).
	encB64 := os.Getenv("TUNNEL_ENC_KEY")
	if encB64 == "" {
		return fmt.Errorf("TUNNEL_ENC_KEY env var is required")
	}
	encKey, err := decodeBase64Key(encB64)
	if err != nil {
		return fmt.Errorf("TUNNEL_ENC_KEY invalid: %w", err)
	}
	if len(encKey) != 32 {
		return fmt.Errorf("TUNNEL_ENC_KEY must decode to exactly 32 bytes, got %d", len(encKey))
	}
	cfg.KeyMode = keyModeLegacy
	cfg.HMACSecret = []byte(hmac)
	cfg.EncKey = encKey
	return nil
}

// refuseInEdDSAMode closes off the JWE/credential endpoints on an eddsa relay,
// which holds no decryption key. Returns true if the request was refused (the
// caller must return). The client gets a generic 403; the reason is logged.
func (r *relay) refuseInEdDSAMode(w http.ResponseWriter, req *http.Request, endpoint string) bool {
	if r.cfg.KeyMode != keyModeEdDSA {
		return false
	}
	logLine("warn", "rejected: endpoint unavailable in eddsa key mode", map[string]any{
		"peerIp": extractPeerIP(req), "endpoint": endpoint,
	})
	http.Error(w, "forbidden", http.StatusForbidden)
	return true
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// ---------------------------------------------------------------------------
// Shared relay state
// ---------------------------------------------------------------------------

type relay struct {
	cfg           *config
	nonces        *nonceStore
	guard         *targetGuard
	activeTunnels atomic.Int64
	httpClient    *http.Client
	// agentPowerClient is a separate client with a longer timeout for ensure-running
	// (cold boot + DHCP), so it isn't capped by the short resolve timeout.
	agentPowerClient *http.Client
	// webClient posts session open/close events to the control plane (layer 2).
	webClient *http.Client
}

func (r *relay) tryAcquireSlot() bool {
	for {
		cur := r.activeTunnels.Load()
		if cur >= int64(r.cfg.MaxTunnels) {
			return false
		}
		if r.activeTunnels.CompareAndSwap(cur, cur+1) {
			return true
		}
	}
}

func (r *relay) releaseSlot() {
	r.activeTunnels.Add(-1)
}

// ---------------------------------------------------------------------------
// Logging — match the Node relay format so ops dashboards don't have to change
// ---------------------------------------------------------------------------

func logLine(level, msg string, extra map[string]any) {
	ts := time.Now().UTC().Format(time.RFC3339Nano)
	extraStr := ""
	if len(extra) > 0 {
		extraStr = " " + jsonMap(extra)
	}
	log.Printf("[RELAY] %s [%s] %s%s", ts, strings.ToUpper(level), msg, extraStr)
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

func main() {
	// No timestamp prefix from stdlib log — we emit our own.
	log.SetFlags(0)

	cfg, err := loadConfig()
	if err != nil {
		log.Printf("[RELAY] FATAL: %s", err)
		os.Exit(1)
	}

	r := &relay{
		cfg:              cfg,
		nonces:           newNonceStore(),
		guard:            newTargetGuard(cfg.AllowedNets),
		httpClient:       newAgentHTTPClient(cfg),
		agentPowerClient: newAgentPowerClient(cfg),
		webClient:        &http.Client{Timeout: cfg.WebTimeout},
	}

	mux := http.NewServeMux()
	// Detailed health. Reachable only from the box itself: the relay binds
	// loopback and nginx does not expose this path.
	mux.HandleFunc("/health", func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(http.StatusOK)
		fmt.Fprintf(w, "ok\nactive_tunnels=%d\n", r.activeTunnels.Load())
	})
	// Public liveness, behind nginx's /relay-health. Deliberately says nothing
	// but "ok" — proving the NAT forward reaches a live relay is the whole job,
	// and active_tunnels is free occupancy intel for anyone scanning.
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(http.StatusOK)
		fmt.Fprint(w, "ok\n")
	})
	// Register both with and without a trailing slash. guacamole-common-js
	// builds URLs as `${wsUrl}/?token=...`, so we always need to match both.
	mux.HandleFunc("/rdp-tunnel", r.handleRawTunnel)
	mux.HandleFunc("/rdp-tunnel/", r.handleRawTunnel)
	// /vnc-tunnel is gone. VNC is refused at both minting routes in the web app
	// and resolveVncTunnelUrl has no callers, so these routes could only ever be
	// reached with a hand-minted token — attack surface with no user behind it.
	// Reviving VNC means re-registering them here (the handler is protocol-blind).
	mux.HandleFunc("/guac", r.handleGuacTunnel)
	mux.HandleFunc("/guac/", r.handleGuacTunnel)
	// IronRDP RDCleanPath endpoint — BENCHED, deliberately not registered.
	//
	// The handler in ironrdp.go is kept intact and still compiles; only the routes
	// are gone, so re-enabling is a two-line change here plus the nginx location.
	// It was registered while its own file header claimed it was disabled, which
	// left it publicly reachable with two problems: it takes a slot from the shared
	// RELAY_MAX_TUNNELS pool as its FIRST action — before any token check — and
	// holds it for the 30s initial-read timeout, so unauthenticated connections at
	// a few per second starve /guac and /rdp-tunnel fleet-wide.
	//
	// Fix the pre-auth tryAcquireSlot ordering in handleIronRdpTunnel before this
	// ever goes back on the wire.
	//
	// mux.HandleFunc("/ironrdp", r.handleIronRdpTunnel)
	// mux.HandleFunc("/ironrdp/", r.handleIronRdpTunnel)
	// WASM bridge — WS reverse-proxy to the local bridge-service container, which
	// spawns a per-session FreeRDP bridge (forwarding RemoteFX tiles for in-browser
	// WASM decode). This gives the bridge the relay's public endpoint + TLS, exactly
	// like /guac fronts guacd — so the browser uses wss://<relay>/bridge with no
	// separate exposure/SSH.
	//
	// handleBridgeTunnel applies the SAME checks as /guac (jwe/allowlist/nonce/slot)
	// before the proxy runs. It used to be a bare proxy that delegated all of that
	// to bridge-service — see bridge.go for why that was unsafe.
	bridgeTarget, perr := url.Parse(envOr("BRIDGE_URL", "http://127.0.0.1:8090"))
	if perr != nil {
		log.Fatalf("invalid BRIDGE_URL: %v", perr)
	}
	bridgeProxy := httputil.NewSingleHostReverseProxy(bridgeTarget)
	bridgeHandler := r.handleBridgeTunnel(bridgeProxy)
	mux.HandleFunc("/bridge", bridgeHandler)
	mux.HandleFunc("/bridge/", bridgeHandler)

	addr := fmt.Sprintf("%s:%d", cfg.Bind, cfg.Port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 15 * time.Second,
	}

	// Nonce GC goroutine
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.nonces.runGC(ctx, 60*time.Second)

	// Graceful shutdown
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		sig := <-sigCh
		logLine("info", fmt.Sprintf("received %s, shutting down", sig), nil)
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutdownCancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	logLine("info", fmt.Sprintf("listening on %s", addr), nil)
	if cfg.KeyMode == keyModeEdDSA {
		logLine("info", fmt.Sprintf("key mode: eddsa (relayId=%s) — verify-only; /guac, /bridge sessions, /ironrdp unavailable", cfg.RelayID), nil)
	} else {
		logLine("info", "key mode: legacy (shared HMAC secret + JWE key)", nil)
	}
	logLine("info", fmt.Sprintf("host allowlist (CIDR, resolved+pinned): %s", prefixesString(cfg.AllowedNets)), nil)
	logLine("info", fmt.Sprintf("port allowlist: %s", portsString(cfg.AllowedPorts)), nil)
	logLine("info", fmt.Sprintf("max concurrent tunnels: %d", cfg.MaxTunnels), nil)
	logLine("info", fmt.Sprintf("guacd upstream: %s:%d", cfg.GuacdHost, cfg.GuacdPort), nil)
	if cfg.AgentBaseURL != "" {
		logLine("info", fmt.Sprintf("hyperv resolver: %s (retries=%d, insecureTLS=%t, powerOnTimeout=%s)", cfg.AgentBaseURL, cfg.ResolveRetries, cfg.AgentInsecureTLS, cfg.PowerOnTimeout), nil)
	} else {
		logLine("info", "hyperv resolver: disabled (HYPERV_AGENT_URL unset)", nil)
	}
	if cfg.WebBaseURL != "" {
		logLine("info", fmt.Sprintf("session-event reporting: %s", cfg.WebBaseURL), nil)
	} else {
		logLine("warn", "session-event reporting: DISABLED (WEB_BASE_URL unset) — sessions close only via client beacon + inactivity backstop", nil)
	}
	// [DISABLED] logLine("info", "ironrdp RDCleanPath endpoint: /ironrdp", nil)

	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		logLine("error", fmt.Sprintf("server error: %s", err), nil)
		os.Exit(1)
	}
	logLine("info", "shutdown complete", nil)
}

func portsString(ports map[int]struct{}) string {
	out := make([]string, 0, len(ports))
	for p := range ports {
		out = append(out, strconv.Itoa(p))
	}
	return strings.Join(out, ",")
}
