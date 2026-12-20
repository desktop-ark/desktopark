package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// ════════════════════════════════════════════════════════════════════════════
// vme.go — the ONLY file that talks HTTP to the VME / Morpheus appliance. The
// counterpart to proxmox-agent/proxmox.go: auth, transport, size caps, error mapping.
// Typed calls live with their feature (discover.go, instances.go, snapshot.go).
// ════════════════════════════════════════════════════════════════════════════

// oauthClientID is the appliance's built-in API client (per the OpenAPI spec).
const oauthClientID = "morph-api"

type vmeClient struct {
	baseURL  string
	username string
	password string
	http     *http.Client

	// Token state. mu is held across a grant so concurrent callers don't each mint a token
	// (every password grant creates a NEW token on 9.x).
	mu           sync.Mutex
	accessToken  string
	refreshToken string
	expiresAt    time.Time
}

func newVMEClient(cfg vmeConfig) *vmeClient {
	tr := &http.Transport{
		TLSClientConfig:     cfg.tls,
		TLSHandshakeTimeout: TLSHandshakeTimeout,
		IdleConnTimeout:     HTTPIdleConnTTL,
		DialContext:         (&net.Dialer{Timeout: HTTPTimeout}).DialContext,
		// No Proxy: the appliance is on the local network; an inherited HTTPS_PROXY must
		// never see the password or token.
	}
	return &vmeClient{
		baseURL:  cfg.baseURL,
		username: cfg.username,
		password: cfg.password,
		http: &http.Client{
			Transport: tr,
			Timeout:   HTTPTimeout,
			// Never follow redirects: a 3xx is surfaced as an error instead of carrying the
			// bearer header somewhere we didn't choose.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// ──────────────────────────── Auth ────────────────────────────

// bearer returns a usable access token: the cached one, a refreshed one, or a fresh
// password-grant one — in that order.
func (c *vmeClient) bearer(ctx context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.accessToken != "" && time.Until(c.expiresAt) > TokenRefreshSkew {
		return c.accessToken, nil
	}
	if c.refreshToken != "" {
		err := c.grant(ctx, "refresh_token", url.Values{
			"grant_type":    {"refresh_token"},
			"client_id":     {oauthClientID},
			"refresh_token": {c.refreshToken},
		})
		if err == nil {
			return c.accessToken, nil
		}
		// Standard OAuth recovery, logged (not silent): a refresh token can expire or be revoked.
		logLine("warn", "token refresh failed — logging in again with username/password", map[string]any{"error": err.Error()})
	}
	err := c.grant(ctx, "password", url.Values{
		"grant_type": {"password"},
		"scope":      {"write"},
		"client_id":  {oauthClientID},
		"username":   {c.username},
		"password":   {c.password},
	})
	if err != nil {
		return "", err
	}
	return c.accessToken, nil
}

// invalidate drops the cached access token after a 401 so the next bearer() renews it.
func (c *vmeClient) invalidate() {
	c.mu.Lock()
	c.accessToken = ""
	c.mu.Unlock()
}

// grant runs one /oauth/token exchange and stores the result. Caller holds c.mu.
// The form (password / refresh token) and the response tokens are NEVER logged.
func (c *vmeClient) grant(ctx context.Context, kind string, form url.Values) error {
	start := time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/oauth/token", strings.NewReader(form.Encode()))
	if err != nil {
		return fmt.Errorf("build token request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		apiLog("error", "POST /oauth/token", map[string]any{"grant": kind, "ms": time.Since(start).Milliseconds(), "error": err.Error()})
		return fmt.Errorf("token request: %w", err)
	}
	defer resp.Body.Close()
	raw, err := readCapped(resp.Body)
	if err != nil {
		return fmt.Errorf("read token response: %w", err)
	}

	var tok struct {
		AccessToken      string `json:"access_token"`
		RefreshToken     string `json:"refresh_token"`
		ExpiresIn        int64  `json:"expires_in"`
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	_ = json.Unmarshal(raw, &tok) // shape checked below; a non-JSON body is reported by status

	apiLog(levelFor(resp.StatusCode), "POST /oauth/token", map[string]any{
		"grant": kind, "status": resp.StatusCode, "ms": time.Since(start).Milliseconds(), "expiresInSecs": tok.ExpiresIn,
	})
	if resp.StatusCode != http.StatusOK {
		// Only the OAuth error fields — never the raw body, never the form.
		return fmt.Errorf("token %s grant -> HTTP %d: %s %s", kind, resp.StatusCode, tok.Error, tok.ErrorDescription)
	}
	if tok.AccessToken == "" {
		return fmt.Errorf("token %s grant -> HTTP 200 but no access_token in the response", kind)
	}
	if time.Duration(tok.ExpiresIn)*time.Second < TokenMinLifetime {
		return fmt.Errorf("token %s grant -> expires_in %ds is below the %s floor (appliance misconfigured?)", kind, tok.ExpiresIn, TokenMinLifetime)
	}

	c.accessToken = tok.AccessToken
	if tok.RefreshToken != "" {
		c.refreshToken = tok.RefreshToken
	}
	c.expiresAt = time.Now().Add(time.Duration(tok.ExpiresIn) * time.Second)
	return nil
}

// ──────────────────────────── Transport ────────────────────────────

// apiError is a non-2xx appliance answer. The body snippet is for the SERVER-SIDE log only.
type apiError struct {
	method, path string
	status       int
	snippet      string
}

func (e *apiError) Error() string {
	return fmt.Sprintf("vme %s %s -> HTTP %d: %s", e.method, e.path, e.status, e.snippet)
}

// do performs one authenticated JSON call. query may be nil; body (JSON-encoded) may be nil;
// out may be nil. A 401 renews the token and retries exactly once.
func (c *vmeClient) do(ctx context.Context, method, path string, query url.Values, body, out any) error {
	var payload []byte
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("encode %s %s body: %w", method, path, err)
		}
		payload = b
	}
	target := c.baseURL + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}

	for attempt := 0; ; attempt++ {
		token, err := c.bearer(ctx)
		if err != nil {
			return fmt.Errorf("auth for %s %s: %w", method, path, err)
		}
		var rdr io.Reader
		if payload != nil {
			rdr = bytes.NewReader(payload)
		}
		req, err := http.NewRequestWithContext(ctx, method, target, rdr)
		if err != nil {
			return fmt.Errorf("build %s %s: %w", method, path, err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Accept", "application/json")
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}

		start := time.Now()
		resp, err := c.http.Do(req)
		if err != nil {
			apiLog("error", method+" "+path, map[string]any{"ms": time.Since(start).Milliseconds(), "error": err.Error()})
			return fmt.Errorf("call %s %s: %w", method, path, err)
		}
		raw, readErr := readCapped(resp.Body)
		resp.Body.Close()
		apiLog(levelFor(resp.StatusCode), method+" "+path, map[string]any{
			"status": resp.StatusCode, "ms": time.Since(start).Milliseconds(), "bytes": len(raw),
		})
		if readErr != nil {
			return fmt.Errorf("read %s %s: %w", method, path, readErr)
		}

		if resp.StatusCode == http.StatusUnauthorized && attempt == 0 {
			c.invalidate()
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return &apiError{method: method, path: path, status: resp.StatusCode, snippet: snippet(raw)}
		}
		if out == nil {
			return nil
		}
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("decode %s %s: %w", method, path, err)
		}
		return nil
	}
}

// readCapped reads at most MaxResponseBytes and fails LOUD past it — a truncated JSON
// list must never be mistaken for a complete one.
func readCapped(r io.Reader) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(r, MaxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > MaxResponseBytes {
		return nil, errors.New("response exceeds MaxResponseBytes")
	}
	return raw, nil
}

func snippet(raw []byte) string {
	s := string(raw)
	if len(s) > MaxErrorSnippet {
		s = s[:MaxErrorSnippet]
	}
	return s
}

func levelFor(status int) string {
	if status >= 200 && status < 300 {
		return "info"
	}
	return "error"
}
