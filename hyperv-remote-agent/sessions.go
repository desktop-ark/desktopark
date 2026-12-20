package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
)

// ──────────────────────────── Live session control (helpdesk) ────────────────────────────
//
// These endpoints let IT assist a logged-in end user: see who's on a desktop, kick a
// stuck session, log a user off, pop a message, or shadow their screen. They reach
// INTO the guest with PowerShell Direct (Invoke-Command -VMId -Credential) over the
// VMBus — so they work even when the guest's network or domain trust is broken, the
// exact moments helpdesk is needed most.
//
// The guest credential is a dedicated account that is local-admin on the VDI desktops
// ONLY (not domain admin). Its password lives in the agent's service env and is read
// by the child powershell via $env: — it is never interpolated into a script string
// and never appears on a command line.
//
// NOTE: session parsing assumes en-US guests (quser/state strings are localized).

// guestCredPreamble builds $cred from the process env inside the spawned powershell.
// Prepended to every PowerShell-Direct script. Fails loud if creds are missing.
const guestCredPreamble = `
$gu = $env:AGENT_GUEST_ADMIN_USER
$gp = $env:AGENT_GUEST_ADMIN_PASS
if (-not $gu -or -not $gp) { throw 'guest credentials not configured' }
$sec = ConvertTo-SecureString $gp -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential($gu, $sec)
`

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

// ShadowInfo is what the admin console needs to launch mstsc /shadow against a desktop.
type ShadowInfo struct {
	VmId             string  `json:"vmId"`
	VmName           string  `json:"vmName"`
	Host             *string `json:"host"`          // live IP (nil if not yet known)
	Node             *string `json:"node"`          // owning cluster node
	ActiveSessionId  *int    `json:"activeSessionId"` // session to shadow (nil if none active)
	SuggestedCommand string  `json:"suggestedCommand"`
}

type SessionMessageRequest struct {
	Text string `json:"text"`
}

// requireGuestCreds short-circuits a handler when PowerShell Direct isn't configured.
// Fail loud (no silent no-op): the operator must set AGENT_GUEST_ADMIN_USER/PASS.
func (a *agent) requireGuestCreds(w http.ResponseWriter, route string) bool {
	if !a.guestCredsConfigured {
		logLine("error", "[API CALL] "+route+" rejected — guest credentials not configured (set AGENT_GUEST_ADMIN_USER/PASS)", nil)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "Guest operations are not configured"})
		return false
	}
	return true
}

// listGuestSessions runs quser inside the guest via PowerShell Direct and returns the
// parsed sessions. Shared by the list and shadow handlers.
//
// Parsing note: quser columns are whitespace-aligned; disconnected sessions omit
// SESSIONNAME (one fewer column). We collapse runs of 2+ spaces to a '|' and split,
// then disambiguate by column count. '|' is used (not a tab) so the script stays a
// clean Go raw string.
func (a *agent) listGuestSessions(ctx context.Context, vmGuid string) ([]SessionInfo, error) {
	block := `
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
	script := guestCredPreamble + fmt.Sprintf(
		"Invoke-Command -VMId '%s' -Credential $cred -ScriptBlock { %s }\n", psEscape(vmGuid), block)
	return psQueryList[SessionInfo](ctx, script)
}

func (a *agent) handleListSessions(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if !a.requireGuestCreds(w, "GET /api/vms/"+id+"/sessions") {
		return
	}

	sessions, err := a.listGuestSessions(r.Context(), id)
	if err != nil {
		logLine("error", "[API CALL] GET /api/vms/"+id+"/sessions failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}
	if sessions == nil {
		sessions = []SessionInfo{}
	}
	logLine("info", "[API CALL] GET /api/vms/"+id+"/sessions", map[string]any{"count": len(sessions)})
	writeJSON(w, http.StatusOK, sessions)
}

func (a *agent) handleDisconnectSession(w http.ResponseWriter, r *http.Request) {
	a.sessionAction(w, r, "disconnect", "{ param($i) tsdiscon $i }", " -ArgumentList $sid")
}

func (a *agent) handleLogoffSession(w http.ResponseWriter, r *http.Request) {
	a.sessionAction(w, r, "logoff", "{ param($i) logoff $i }", " -ArgumentList $sid")
}

// sessionAction is the shared body for disconnect/logoff (and reused by message). It
// validates the GUID + session id, then runs the given guest scriptblock with $sid
// (and any extra $vars set by the caller) passed via -ArgumentList.
func (a *agent) sessionAction(w http.ResponseWriter, r *http.Request, action, scriptBlock, argList string) {
	id := r.PathValue("id")
	sid := r.PathValue("sessionId")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := validateSessionId(sid); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	route := fmt.Sprintf("POST /api/vms/%s/sessions/%s/%s", id, sid, action)
	if !a.requireGuestCreds(w, route) {
		return
	}

	// $sid is a validated integer → safe as a bare PS value. Passed via -ArgumentList
	// so it reaches the guest cmdlet as data, not code.
	script := guestCredPreamble + fmt.Sprintf("$sid = %s\n", sid) +
		fmt.Sprintf("Invoke-Command -VMId '%s' -Credential $cred -ScriptBlock %s%s\n", psEscape(id), scriptBlock, argList)

	if err := psMutateVoid(r.Context(), script); err != nil {
		logLine("error", "[API CALL] "+route+" failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}
	logLine("info", "[API CALL] "+route, map[string]any{"actor": actorOf(r)})
	writeJSON(w, http.StatusOK, map[string]string{"message": "Session " + action + " sent"})
}

func (a *agent) handleMessageSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sid := r.PathValue("sessionId")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := validateSessionId(sid); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var req SessionMessageRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request body"})
		return
	}
	if err := validateSessionMessage(req.Text); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	route := fmt.Sprintf("POST /api/vms/%s/sessions/%s/message", id, sid)
	if !a.requireGuestCreds(w, route) {
		return
	}

	// $text is psEscape'd into a single-quoted PS string on the HOST, then passed to
	// the guest's msg.exe via -ArgumentList (as data, never evaluated as code).
	script := guestCredPreamble +
		fmt.Sprintf("$sid = %s\n$text = '%s'\n", sid, psEscape(req.Text)) +
		fmt.Sprintf("Invoke-Command -VMId '%s' -Credential $cred -ScriptBlock { param($i,$t) msg $i $t } -ArgumentList $sid,$text\n", psEscape(id))

	if err := psMutateVoid(r.Context(), script); err != nil {
		logLine("error", "[API CALL] "+route+" failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}
	logLine("info", "[API CALL] "+route, map[string]any{"actor": actorOf(r), "len": len(req.Text)})
	writeJSON(w, http.StatusOK, map[string]string{"message": "Message sent"})
}

// handleShadow returns the address + active session id the console needs to launch
// `mstsc /shadow`. The agent can't perform the shadow itself (it's the admin's own
// mstsc connecting to the guest), so it returns the target details.
func (a *agent) handleShadow(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if !a.requireGuestCreds(w, "POST /api/vms/"+id+"/shadow") {
		return
	}

	// 1) live address + name (one PS call), 2) active session (one PS call). No loops.
	rdp, err := psQuery[psRdpInfo](r.Context(), a.rdpInfoScript(id))
	if err != nil {
		logLine("error", "[API CALL] POST /api/vms/"+id+"/shadow rdp lookup failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}
	sessions, err := a.listGuestSessions(r.Context(), id)
	if err != nil {
		logLine("error", "[API CALL] POST /api/vms/"+id+"/shadow session lookup failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	var activeId *int
	for _, s := range sessions {
		if s.State == "Active" {
			sid := s.SessionId
			activeId = &sid
			break
		}
	}

	resp := ShadowInfo{VmId: rdp.VmId, VmName: rdp.VmName, Host: rdp.Ip, Node: rdp.Node, ActiveSessionId: activeId}
	if rdp.Ip != nil && activeId != nil {
		resp.SuggestedCommand = fmt.Sprintf("mstsc.exe /v:%s /shadow:%d /control /noconsentprompt", *rdp.Ip, *activeId)
	}
	logLine("info", "[API CALL] POST /api/vms/"+id+"/shadow", map[string]any{"actor": actorOf(r), "hasActive": activeId != nil})
	writeJSON(w, http.StatusOK, resp)
}
