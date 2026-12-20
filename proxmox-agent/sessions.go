package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf16"
)

// ──────────────────────────── Guest session read (who's signed in) ────────────────────────────
//
// Reads logged-on sessions from a guest via the qemu-guest-agent. Unlike the Hyper-V agent
// (which needs a guest ADMIN credential for PowerShell Direct), QGA runs IN the guest as
// SYSTEM — so this needs NO guest cred, which is exactly what kept Hyper-V's prober dormant.
// Used ONLY by the read-only session prober (presence.go); it starts nothing.
//
// Parsing: quser columns are whitespace-aligned; a DISCONNECTED session omits SESSIONNAME (one
// fewer column). The in-guest PowerShell collapses 2+ spaces to '|', splits, and emits JSON, so
// Go just unmarshals — no fragile column-counting on the Go side.

// SessionInfo is one logged-on session inside a guest (camelCase matches the guest JSON).
type SessionInfo struct {
	Username    string `json:"username"`
	SessionName string `json:"sessionName"`
	SessionId   int    `json:"sessionId"`
	State       string `json:"state"`
	IdleTime    string `json:"idleTime"`
	LogonTime   string `json:"logonTime"`
	Current     bool   `json:"current"`
}

// quserScript runs quser in-guest and emits the sessions as JSON. NO Invoke-Command wrapper —
// QGA already executes this INSIDE the guest.
const quserScript = `
$ErrorActionPreference='SilentlyContinue'
$ProgressPreference='SilentlyContinue'
$out = @()
$lines = @(quser 2>$null)
for ($k = 1; $k -lt $lines.Count; $k++) {
    $line = $lines[$k]
    if ($line.Length -lt 1) { continue }
    $cur = $line.StartsWith('>')
    $line = $line.Substring(1)
    $parts = ($line.Trim() -replace '\s{2,}', '|').Split('|')
    if ($parts.Count -ge 6) {
        $out += [PSCustomObject]@{ username=$parts[0]; sessionName=$parts[1]; sessionId=[int]$parts[2]; state=$parts[3]; idleTime=$parts[4]; logonTime=$parts[5]; current=$cur }
    } elseif ($parts.Count -eq 5) {
        $out += [PSCustomObject]@{ username=$parts[0]; sessionName=''; sessionId=[int]$parts[1]; state=$parts[2]; idleTime=$parts[3]; logonTime=$parts[4]; current=$cur }
    }
}
$out | ConvertTo-Json -Depth 5 -Compress
`

// listGuestSessions execs quser in the guest (via QGA) and returns the parsed sessions. Uses the
// stdin-FREE -EncodedCommand path (quser carries no secrets): the old `-Command -` stdin path
// silently no-ops here (QGA doesn't deliver input-data), so this prober was reporting "nobody home"
// for every desktop.
func (a *agent) listGuestSessions(ctx context.Context, node string, vmid int) ([]SessionInfo, error) {
	out, err := a.guestRunCaptureArgs(ctx, node, vmid, quserScript)
	if err != nil {
		return nil, err
	}
	return parseQuserJSON(out)
}

// guestRunCaptureArgs runs a PowerShell script passed as -EncodedCommand in the ARGS (NO stdin).
// Use ONLY for scripts with NO secrets (a base64 arg is visible in the guest process list). This
// is the stdin-free path: if a capture works here but not over `-Command -`, then input-data (our
// stdin) isn't reaching the guest — which would make the rename/join scripts silent no-ops.
func (a *agent) guestRunCaptureArgs(ctx context.Context, node string, vmid int, script string) (string, error) {
	cmd := []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", psEncodedCommand(script)}
	return a.guestRunCaptureCmd(ctx, node, vmid, cmd, "")
}

// guestRunCaptureCmd runs an arbitrary guest command via QGA and returns decoded stdout. It logs a
// LOUD diagnostic on the tell-tale failure mode: a CLEAN exit (0) with EMPTY stdout — the signature
// of either stdin (input-data) not being delivered, or the guest agent not capturing output.
func (a *agent) guestRunCaptureCmd(ctx context.Context, node string, vmid int, cmd []string, input string) (string, error) {
	pid, err := a.px.guestExec(ctx, node, vmid, cmd, input)
	if err != nil {
		return "", err
	}
	deadline := time.Now().Add(time.Duration(SessionProbeTimeoutSecs) * time.Second)
	for {
		st, err := a.px.guestExecStatus(ctx, node, vmid, pid)
		if err != nil {
			return "", err
		}
		if st.Exited == 1 {
			if st.ExitCode != 0 {
				return "", fmt.Errorf("guest exec exit=%d: %s", st.ExitCode, decodeGuestB64(st.ErrData))
			}
			// Empty stdout is NORMAL here (e.g. quser on a desktop with nobody logged in → no JSON).
			// Callers that REQUIRE output (the guest-state probe) surface their own parse error, so we
			// don't warn on empty — that was a debug diagnostic for the (now-fixed) stdin bug.
			return decodeGuestB64(st.OutData), nil
		}
		if time.Now().After(deadline) {
			return "", fmt.Errorf("guest exec did not finish within %ds", SessionProbeTimeoutSecs)
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(time.Duration(SpecializePollIntervalSecs) * time.Second):
		}
	}
}

// psEncodedCommand encodes a script for PowerShell -EncodedCommand: base64 of the UTF-16LE bytes.
func psEncodedCommand(script string) string {
	u := utf16.Encode([]rune(script))
	b := make([]byte, len(u)*2)
	for i, r := range u {
		b[i*2] = byte(r)
		b[i*2+1] = byte(r >> 8)
	}
	return base64.StdEncoding.EncodeToString(b)
}

// decodeGuestB64 decodes QGA's base64 out/err data; returns the input as-is if it isn't base64.
func decodeGuestB64(s string) string {
	if s == "" {
		return ""
	}
	if b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(s)); err == nil {
		return string(b)
	}
	return s
}

// parseQuserJSON tolerates ConvertTo-Json's shape-shifting: [] for many, a bare object for one,
// nothing/null for none.
func parseQuserJSON(s string) ([]SessionInfo, error) {
	s = strings.TrimSpace(s)
	if s == "" || s == "null" {
		return []SessionInfo{}, nil
	}
	if strings.HasPrefix(s, "[") {
		var arr []SessionInfo
		if err := json.Unmarshal([]byte(s), &arr); err != nil {
			return nil, err
		}
		return arr, nil
	}
	var one SessionInfo
	if err := json.Unmarshal([]byte(s), &one); err != nil {
		return nil, err
	}
	return []SessionInfo{one}, nil
}
