package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// errVMNotFound is returned by resolveNode when a VMID is present nowhere in the cluster.
// Callers that want IDEMPOTENT behavior (delete: "already gone" == success) detect it via
// errors.Is; everyone else treats it as an ordinary failure.
var errVMNotFound = errors.New("not found in cluster")

// ──────────────────────────── Proxmox VE REST client ────────────────────────────
//
// A thin wrapper over the Proxmox API (https://<host>:8006/api2/json). Auth is an API
// TOKEN in the Authorization header — no ticket/CSRF dance, no cookie, so it's simple
// and stateless. Every response is enveloped as {"data": ...}; do* unwraps it.
//
// Deliberately dependency-free (raw net/http): the API surface we touch is tiny (clone,
// destroy, power, task status, a couple of cluster reads), so a full SDK would be more
// dependency risk than it saves — matching the Hyper-V agent's near-empty go.sum.

type pxClient struct {
	baseURL     string // https://host:8006  (no trailing slash)
	tokenID     string // user@realm!tokenname
	tokenSecret string
	http        *http.Client
}

func newPxClient(baseURL, tokenID, tokenSecret string, tlsCfg *tls.Config) *pxClient {
	return &pxClient{
		baseURL:     baseURL,
		tokenID:     tokenID,
		tokenSecret: tokenSecret,
		http: &http.Client{
			Timeout: HTTPTimeout,
			Transport: &http.Transport{
				TLSClientConfig:     tlsCfg,
				IdleConnTimeout:     HTTPIdleConnTTL,
				MaxIdleConnsPerHost: 4,
			},
		},
	}
}

// authHeader is the Proxmox API-token header value. The secret lives only in this
// struct + this header — never on a command line, never logged.
func (c *pxClient) authHeader() string {
	return fmt.Sprintf("PVEAPIToken=%s=%s", c.tokenID, c.tokenSecret)
}

// do performs one API call and unmarshals the {"data": ...} envelope into out (which
// may be nil to discard). form is nil for GET/DELETE, or url-encoded params for POST.
// Errors carry the Proxmox status + a bounded body snippet for the LOG; callers map
// them to a generic client message.
func (c *pxClient) do(ctx context.Context, method, path string, form url.Values, out any) error {
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+"/api2/json"+path, body)
	if err != nil {
		return fmt.Errorf("build request %s %s: %w", method, path, err)
	}
	req.Header.Set("Authorization", c.authHeader())
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("call %s %s: %w", method, path, err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, MaxResponseBytes))
	if err != nil {
		return fmt.Errorf("read %s %s response: %w", method, path, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := string(raw)
		if len(snippet) > 500 {
			snippet = snippet[:500]
		}
		return fmt.Errorf("proxmox %s %s -> HTTP %d: %s", method, path, resp.StatusCode, snippet)
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("decode %s %s response: %w", method, path, err)
	}
	return nil
}

// ── Typed helpers for the specific calls the agent makes ──

// version pings /version — the cheap liveness + auth check used by /api/health.
func (c *pxClient) version(ctx context.Context) (string, error) {
	var env struct {
		Data struct {
			Version string `json:"version"`
			Release string `json:"release"`
		} `json:"data"`
	}
	if err := c.do(ctx, http.MethodGet, "/version", nil, &env); err != nil {
		return "", err
	}
	return env.Data.Version + "-" + env.Data.Release, nil
}

// nextID asks the cluster for a free VMID. NOTE: there is an inherent TOCTOU here — two
// concurrent clones could grab the same id — but the clone itself fails atomically on a
// taken id (Proxmox creates the config file exclusively), so a collision surfaces as a
// loud clone error, not a silent double-use.
func (c *pxClient) nextID(ctx context.Context) (int, error) {
	var env struct {
		Data string `json:"data"`
	}
	if err := c.do(ctx, http.MethodGet, "/cluster/nextid", nil, &env); err != nil {
		return 0, err
	}
	id, err := strconv.Atoi(strings.TrimSpace(env.Data))
	if err != nil {
		return 0, fmt.Errorf("cluster/nextid returned non-integer %q: %w", env.Data, err)
	}
	return id, nil
}

// clusterVMs lists every QEMU VM across the cluster in ONE call (/cluster/resources
// type=vm). Used both for the list endpoint and to resolve which node a VMID lives on —
// so delete/power never need the caller to know the node. One round trip, never N+1.
func (c *pxClient) clusterVMs(ctx context.Context) ([]pxResourceVM, error) {
	var env struct {
		Data []pxResourceVM `json:"data"`
	}
	if err := c.do(ctx, http.MethodGet, "/cluster/resources?type=vm", nil, &env); err != nil {
		return nil, err
	}
	return env.Data, nil
}

// resolveNode finds which node a VMID currently lives on (handles live-migration drift).
func (c *pxClient) resolveNode(ctx context.Context, vmid int) (pxResourceVM, error) {
	vms, err := c.clusterVMs(ctx)
	if err != nil {
		return pxResourceVM{}, err
	}
	for _, vm := range vms {
		if vm.VMID == vmid {
			return vm, nil
		}
	}
	return pxResourceVM{}, fmt.Errorf("vmid %d %w", vmid, errVMNotFound)
}
