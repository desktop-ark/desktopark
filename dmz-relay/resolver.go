// ============================================================================
// Hyper-V VM IP resolution.
//
// A Hyper-V desktop's IP is DHCP-assigned and drifts (and can move when the VM
// live-migrates to another cluster node). So instead of baking a stale IP into
// the tunnel token, Next.js bakes the VM's stable GUID, and the relay resolves
// it to the LIVE IP here — by calling the internal Hyper-V agent — at the moment
// of connection. The relay is the only component that can reach the inside.
//
// This is the only place the relay talks to the agent. The agent itself does the
// cluster-aware Get-VM lookup; the relay just asks and retries while the VM is
// still booting (Integration Services not yet reporting an IP).
// ============================================================================

package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// guidRegex matches a canonical UUID. We validate before putting the value in
// the agent URL path — defense in depth (the agent validates too).
var guidRegex = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

func validateRelayGUID(id string) error {
	if !guidRegex.MatchString(id) {
		return fmt.Errorf("not a GUID")
	}
	return nil
}

// resolveVMHost turns a Hyper-V VM GUID into its LIVE IP via the agent, optionally
// powering the desktop on first (the pool's signed connect-time policy). SHARED by both
// the raw (desktop-app) and guac (browser) handlers so the resolution can never drift
// between them. On any failure it writes the right HTTP error + logs and returns
// ok=false — the caller just returns. `endpoint` is the log tag ("raw"/"guac").
func (r *relay) resolveVMHost(w http.ResponseWriter, req *http.Request, vmId string, powerOn bool, peerIP, sub, endpoint string) (string, bool) {
	if err := validateRelayGUID(vmId); err != nil {
		logLine("warn", "rejected: malformed vmId", map[string]any{"peerIp": peerIP, "sub": sub, "endpoint": endpoint})
		http.Error(w, "invalid token", http.StatusUnauthorized)
		return "", false
	}
	// Power-on-at-connect is best-effort: on failure fall through to the normal resolve
	// loop, since the VM may already be up from a prior attempt.
	var ip string
	if powerOn {
		if pip, perr := r.ensureVMRunning(req.Context(), vmId); perr != nil {
			logLine("warn", fmt.Sprintf("power-on-on-connect failed, falling back to resolve: %s", perr), map[string]any{
				"peerIp": peerIP, "sub": sub, "vmId": shortID(vmId), "endpoint": endpoint,
			})
		} else {
			ip = pip
		}
	}
	if ip == "" {
		resolved, rerr := r.resolveVMIP(req.Context(), vmId)
		if rerr != nil {
			logLine("warn", fmt.Sprintf("rejected: vm IP resolution failed: %s", rerr), map[string]any{
				"peerIp": peerIP, "sub": sub, "vmId": shortID(vmId), "endpoint": endpoint,
			})
			http.Error(w, "desktop unavailable", http.StatusBadGateway)
			return "", false
		}
		ip = resolved
	}
	logLine("info", fmt.Sprintf("resolved vm [%s] → %s", shortID(vmId), ip), map[string]any{
		"sub": sub, "powerOn": powerOn, "endpoint": endpoint,
	})
	return ip, true
}

// agentRdpInfo mirrors the hyperv-remote-agent RdpInfo JSON (only the fields we read).
type agentRdpInfo struct {
	VmId      string  `json:"vmId"`
	VmName    string  `json:"vmName"`
	IpAddress *string `json:"ipAddress"`
	Node      *string `json:"node"`
	Port      int     `json:"port"`
}

// newAgentHTTPClient builds the HTTP client used to reach the internal agent.
// InsecureTLS is an explicit opt-in for internal self-signed certs; CA pinning
// is a future hardening step.
func newAgentHTTPClient(cfg *config) *http.Client {
	tr := &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: cfg.AgentInsecureTLS}, //nolint:gosec // opt-in for internal self-signed agents
	}
	return &http.Client{
		Transport: tr,
		// Outer cap; each attempt also gets a tighter per-request context below.
		Timeout: cfg.ResolveTimeout + 2*time.Second,
	}
}

// newAgentPowerClient builds the client used for ensure-running. It shares the same
// TLS posture as the resolver client but carries a much longer timeout, since a cold
// boot + DHCP can take ~a minute (the resolver client's short timeout would kill it).
func newAgentPowerClient(cfg *config) *http.Client {
	tr := &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: cfg.AgentInsecureTLS}, //nolint:gosec // opt-in for internal self-signed agents
	}
	return &http.Client{
		Transport: tr,
		Timeout:   cfg.PowerOnTimeout + 5*time.Second,
	}
}

// ensureVMRunning asks the agent to power the desktop on (if stopped) and wait for it
// to boot, returning the live IP. Used only when the token's PowerOn flag is set (the
// pool's power-on-on-connect policy). An empty IP or error ⇒ the caller falls back to
// the normal resolve-with-retry loop, since the VM may already be up from a prior try.
// Caller must have validated the GUID already.
func (r *relay) ensureVMRunning(ctx context.Context, vmID string) (string, error) {
	if r.cfg.AgentBaseURL == "" {
		return "", fmt.Errorf("token requests power-on but HYPERV_AGENT_URL is not configured")
	}

	url := fmt.Sprintf("%s/api/vms/%s/ensure-running", strings.TrimRight(r.cfg.AgentBaseURL, "/"), vmID)

	reqCtx, cancel := context.WithTimeout(ctx, r.cfg.PowerOnTimeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, url, nil)
	if err != nil {
		return "", err
	}
	httpReq.Header.Set("X-Api-Key", r.cfg.AgentAPIKey)

	resp, err := r.agentPowerClient.Do(httpReq)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("agent ensure-running returned status %d", resp.StatusCode)
	}

	var info agentRdpInfo
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return "", fmt.Errorf("decode agent response: %w", err)
	}
	if info.IpAddress == nil {
		return "", nil
	}
	return strings.TrimSpace(*info.IpAddress), nil
}

// resolveVMIP asks the internal Hyper-V agent for a VM's LIVE IPv4 by GUID.
// Retries while the agent reports no IP yet (VM still booting / IS not reported),
// bounded by cfg.ResolveRetries. Caller must have validated the GUID already.
func (r *relay) resolveVMIP(ctx context.Context, vmID string) (string, error) {
	if r.cfg.AgentBaseURL == "" {
		return "", fmt.Errorf("token carries vmId but HYPERV_AGENT_URL is not configured")
	}

	url := fmt.Sprintf("%s/api/vms/%s/rdp-info", strings.TrimRight(r.cfg.AgentBaseURL, "/"), vmID)

	var lastErr error
	for attempt := 0; attempt <= r.cfg.ResolveRetries; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-time.After(r.cfg.ResolveRetryDelay):
			}
		}

		ip, err := r.fetchVMIP(ctx, url)
		if err != nil {
			lastErr = err
			continue // transient network/agent error — retry
		}
		if ip == "" {
			lastErr = fmt.Errorf("agent reported no IP yet (VM may still be booting)")
			continue // empty IP — retry while it comes up
		}
		return ip, nil
	}
	return "", lastErr
}

// fetchVMIP performs one resolution request against the agent.
func (r *relay) fetchVMIP(ctx context.Context, url string) (string, error) {
	reqCtx, cancel := context.WithTimeout(ctx, r.cfg.ResolveTimeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	httpReq.Header.Set("X-Api-Key", r.cfg.AgentAPIKey)

	resp, err := r.httpClient.Do(httpReq)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("agent returned status %d", resp.StatusCode)
	}

	var info agentRdpInfo
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return "", fmt.Errorf("decode agent response: %w", err)
	}
	if info.IpAddress == nil {
		return "", nil
	}
	return strings.TrimSpace(*info.IpAddress), nil
}
