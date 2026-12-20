package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// ──────────────────────────── Guest specialization (QGA) ────────────────────────────
//
// The Proxmox equivalent of the Hyper-V agent's offline rename + ODJ domain-join
// (New-VdiDesktop.ps1). Because THIS agent is OFF the cluster (REST only) it can't mount
// the clone's disk offline — so it specializes IN-GUEST via the qemu-guest-agent (QGA runs
// as SYSTEM). After a pool clone boots, we exec one PowerShell script that mirrors the
// Hyper-V three steps: clear the WSUS client IDs → rename the machine → domain-join it —
// then reboot via the API so it applies.
//
// Gated: only runs when the join config is present (AGENT_JOIN_DOMAIN + AGENT_DOMAIN_JOIN_
// USER/PASS). The golden MUST have QGA installed (Options → QEMU Guest Agent enabled + the
// in-guest MSI). With the config unset, clones are left un-specialized (twin) — fine for a
// pipeline test, not for production.

// joinConfig holds the domain-join settings from env. The credential is a LEAST-PRIVILEGE
// service account (create-computer rights on the target OU only). It reaches the guest via
// the exec STDIN — never on the command line — and is never logged.
type joinConfig struct {
	domain   string
	ou       string
	user     string
	pass     string
	rdpGroup string // optional AD group added to the local Remote Desktop Users group (OS-level RDP access)
}

// loadJoinConfig returns the join settings + whether specialization is enabled. All-or-
// nothing (domain+user+pass) so a half config surfaces as "disabled", not a silent partial
// join. OU is optional (blank → default Computers container).
func loadJoinConfig() (joinConfig, bool) {
	c := joinConfig{
		domain:   strings.TrimSpace(os.Getenv("AGENT_JOIN_DOMAIN")),
		ou:       strings.TrimSpace(os.Getenv("AGENT_JOIN_OU")),
		user:     strings.TrimSpace(os.Getenv("AGENT_DOMAIN_JOIN_USER")),
		pass:     os.Getenv("AGENT_DOMAIN_JOIN_PASS"),
		rdpGroup: strings.TrimSpace(os.Getenv("AGENT_RDP_GROUP")), // optional; independent of join-enabled
	}
	return c, c.domain != "" && c.user != "" && c.pass != ""
}

// pxGuestIface is one interface from /agent/network-get-interfaces (QGA).
type pxGuestIface struct {
	Name        string `json:"name"`
	IPAddresses []struct {
		Type    string `json:"ip-address-type"` // ipv4 | ipv6
		Address string `json:"ip-address"`
	} `json:"ip-addresses"`
}

// guestPrimaryIP returns the VM's primary IPv4 via the qemu-guest-agent, or "" if the agent
// isn't answering / has no usable address. BEST-EFFORT: a stopped VM or one without QGA just
// yields "", never an error that fails the snapshot. Skips loopback + link-local (169.254).
func (c *pxClient) guestPrimaryIP(ctx context.Context, node string, vmid int) string {
	path := fmt.Sprintf("/nodes/%s/qemu/%d/agent/network-get-interfaces", url.PathEscape(node), vmid)
	var env struct {
		Data struct {
			Result []pxGuestIface `json:"result"`
		} `json:"data"`
	}
	if err := c.do(ctx, http.MethodGet, path, nil, &env); err != nil {
		return "" // QGA not up / VM off — best effort, not fatal
	}
	for _, ifc := range env.Data.Result {
		if strings.EqualFold(ifc.Name, "lo") || strings.HasPrefix(strings.ToLower(ifc.Name), "loopback") {
			continue
		}
		for _, addr := range ifc.IPAddresses {
			if !strings.EqualFold(addr.Type, "ipv4") {
				continue
			}
			ip := strings.TrimSpace(addr.Address)
			if ip == "" || strings.HasPrefix(ip, "127.") || strings.HasPrefix(ip, "169.254.") {
				continue
			}
			return ip
		}
	}
	return ""
}

// guestPing reports whether the qemu-guest-agent is responding in the VM.
func (c *pxClient) guestPing(ctx context.Context, node string, vmid int) error {
	path := fmt.Sprintf("/nodes/%s/qemu/%d/agent/ping", url.PathEscape(node), vmid)
	return c.do(ctx, http.MethodPost, path, url.Values{}, nil)
}

// guestExec starts a command in the guest via QGA and returns its pid. `input` is fed to the
// process stdin (Proxmox base64-encodes it for QGA) — we pass the PowerShell script this way
// so the join password never rides the command line / process args.
func (c *pxClient) guestExec(ctx context.Context, node string, vmid int, command []string, input string) (int, error) {
	form := url.Values{}
	for _, arg := range command {
		form.Add("command", arg)
	}
	if input != "" {
		form.Set("input-data", input)
	}
	path := fmt.Sprintf("/nodes/%s/qemu/%d/agent/exec", url.PathEscape(node), vmid)
	var env struct {
		Data struct {
			Pid int `json:"pid"`
		} `json:"data"`
	}
	if err := c.do(ctx, http.MethodPost, path, form, &env); err != nil {
		return 0, err
	}
	return env.Data.Pid, nil
}

// guestWriteFile writes content to a file in the guest via QGA (agent/file-write). `encode=1` tells
// Proxmox to base64-encode the content for QEMU, so we pass it RAW. Used to drop the secret-bearing
// join script into a temp .ps1 without the credential ever touching the process argv or stdin.
func (c *pxClient) guestWriteFile(ctx context.Context, node string, vmid int, path, content string) error {
	form := url.Values{}
	form.Set("file", path)
	form.Set("content", content)
	form.Set("encode", "1")
	p := fmt.Sprintf("/nodes/%s/qemu/%d/agent/file-write", url.PathEscape(node), vmid)
	return c.do(ctx, http.MethodPost, p, form, nil)
}

// pxExecStatus is /agent/exec-status: exited=1 once done; exitcode is the process code.
type pxExecStatus struct {
	Exited   int    `json:"exited"`
	ExitCode int    `json:"exitcode"`
	OutData  string `json:"out-data"`
	ErrData  string `json:"err-data"`
}

func (c *pxClient) guestExecStatus(ctx context.Context, node string, vmid, pid int) (pxExecStatus, error) {
	path := fmt.Sprintf("/nodes/%s/qemu/%d/agent/exec-status?pid=%d", url.PathEscape(node), vmid, pid)
	var env struct {
		Data pxExecStatus `json:"data"`
	}
	if err := c.do(ctx, http.MethodGet, path, nil, &env); err != nil {
		return pxExecStatus{}, err
	}
	return env.Data, nil
}

// waitForGuestAgent polls the guest agent until it answers (VM booted + QGA up) or times out.
func (a *agent) waitForGuestAgent(ctx context.Context, node string, vmid int) error {
	deadline := time.Now().Add(time.Duration(QgaReadyTimeoutSecs) * time.Second)
	for {
		if err := a.px.guestPing(ctx, node, vmid); err == nil {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("guest agent not responding within %ds (is QGA installed + enabled in the golden?)", QgaReadyTimeoutSecs)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(QgaPollIntervalSecs) * time.Second):
		}
	}
}

// ──────────────────────────── DEBUG: guest-state probe ────────────────────────────
//
// Read-only snapshot of what the guest ACTUALLY is at a given moment — so the specialize
// trace stops being blind between reboots. `lastBoot` is the key signal: if it doesn't
// advance across a reboot step, the reboot never took (or we raced past it) — which is the
// prime suspect for "rename-reboot + join disrupting each other". Best-effort: a probe
// failure logs a warning and never derails the join.

// guestState is the guest's live identity (camelCase matches the in-guest JSON).
type guestState struct {
	ComputerName string `json:"computerName"`           // current ACTIVE name (== $env:COMPUTERNAME)
	PendingName  string `json:"pendingName,omitempty"`  // name after next reboot (proves a rename STAGED, pre-reboot)
	PartOfDomain bool   `json:"partOfDomain"`
	Domain       string `json:"domain"` // domain name if joined, else the workgroup name
	LastBoot     string `json:"lastBoot"`
}

// guestStateScript emits the live guest identity as compact JSON. NO Invoke-Command — QGA
// already runs this INSIDE the guest as SYSTEM. Every field is captured in its OWN try/catch so
// the script ALWAYS emits valid JSON: at early boot WMI/CIM may not be ready, and the old version
// called .ToString() on a null CIM object → the whole script died before ConvertTo-Json → empty
// stdout (exactly the "raw=\"\"" probe failures we saw). ComputerName comes from $env (no WMI), so
// the name is available even when CIM isn't.
const guestStateScript = `
$ErrorActionPreference='SilentlyContinue'
$ProgressPreference='SilentlyContinue'
$name='' ; $pending='' ; $partOfDomain=$false ; $domain='' ; $lastBoot=''
try { $name = [string]$env:COMPUTERNAME } catch {}
try { $pending = [string](Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName' -Name ComputerName -ErrorAction Stop).ComputerName } catch {}
try { $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction Stop; if ($cs) { $partOfDomain = [bool]$cs.PartOfDomain; $domain = [string]$cs.Domain } } catch {}
try { $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop; if ($os -and $os.LastBootUpTime) { $lastBoot = $os.LastBootUpTime.ToString('o') } } catch {}
[PSCustomObject]@{
  computerName = $name
  pendingName  = $pending
  partOfDomain = $partOfDomain
  domain       = $domain
  lastBoot     = $lastBoot
} | ConvertTo-Json -Compress
`

// probeGuestState reads the guest's live identity via QGA. Uses the stdin-FREE path (-EncodedCommand
// in the args) — the probe carries NO secrets, and this sidesteps any input-data/stdin delivery
// problem so an empty result means "capture broken", not "script never received".
func (a *agent) probeGuestState(ctx context.Context, node string, vmid int) (guestState, error) {
	out, err := a.guestRunCaptureArgs(ctx, node, vmid, guestStateScript)
	if err != nil {
		return guestState{}, err
	}
	var gs guestState
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &gs); err != nil {
		return guestState{}, fmt.Errorf("parse guest state: %w (raw=%q)", err, strings.TrimSpace(out))
	}
	return gs, nil
}

// logGuestState probes + logs the guest identity at a named stage of specialize. Best-effort:
// a probe failure is a warning, never fatal (this is diagnostics, not the join itself).
func (a *agent) logGuestState(ctx context.Context, node string, vmid int, stage string) {
	gs, err := a.probeGuestState(ctx, node, vmid)
	if err != nil {
		logLine("warn", "specialize: guest-state probe failed", map[string]any{"vmid": vmid, "stage": stage, "error": err.Error()})
		return
	}
	logLine("info", "specialize: guest state", map[string]any{
		"vmid": vmid, "stage": stage,
		"computerName": gs.ComputerName,
		"pendingName":  gs.PendingName,
		"partOfDomain": gs.PartOfDomain,
		"domain":       gs.Domain,
		"lastBoot":     gs.LastBoot,
	})
}

// specializeStep is one recorded step of the DEBUG specialize run (returned to the caller so
// the whole rename→join trace is visible in the HTTP response — no log-digging).
type specializeStep struct {
	Stage string      `json:"stage"`
	OK    bool        `json:"ok"`
	Error string      `json:"error,omitempty"`
	State *guestState `json:"state,omitempty"` // guest identity captured right AFTER the step
}

// specializeDebug runs the rename + (optional) join against an EXISTING clone and STOPS — no final
// reboot, and it NEVER destroys the VM (unlike the production path). It's the "run the two ops in
// isolation and leave the box standing so I can inspect it" tool. Exactly ONE reboot: the mandatory
// one between rename and join (a join issued while the rename is still pending would register the AD
// account under the OLD name → the exact secure-channel trap we're chasing). Each step probes the
// guest right after, so the returned trace shows: did rename apply (name changes after the reboot),
// did the join COMMAND succeed. Confirming the join STICKS needs a reboot — do that yourself, then
// GET guest-state (this leaves the box joined-pending on purpose).
func (a *agent) specializeDebug(ctx context.Context, node string, vmid int, name string, jc joinConfig, doRename, doJoin bool) []specializeStep {
	var steps []specializeStep
	// cont records a step (with a post-step guest probe) and reports whether to continue.
	cont := func(stage string, err error) bool {
		s := specializeStep{Stage: stage, OK: err == nil}
		if err != nil {
			s.Error = err.Error()
		}
		if gs, perr := a.probeGuestState(ctx, node, vmid); perr == nil {
			s.State = &gs
		}
		steps = append(steps, s)
		logLine("info", "specialize-debug: step", map[string]any{"vmid": vmid, "stage": stage, "ok": s.OK, "error": s.Error})
		return err == nil
	}

	// Baseline: QGA up + current name/domain/boot-T0 (the probe rides on this step).
	if !cont("wait-guest-agent", a.waitForGuestAgent(ctx, node, vmid)) {
		return steps
	}
	if doRename {
		// Rename (still workgroup — no AD touched). Probe here still shows the OLD active name: the
		// rename is PENDING until the reboot below. OK=true just means the command succeeded.
		if !cont("rename", a.runGuestPS(ctx, node, vmid, buildRenameScript(name))) {
			return steps
		}
		// The one necessary reboot — commits the rename BEFORE any join. Post-step probe should now
		// show computerName == name and lastBoot advanced (proof the rename actually took).
		rebootAndWait := func() error {
			if err := a.rebootGuest(ctx, node, vmid); err != nil {
				return err
			}
			return a.waitForGuestReboot(ctx, node, vmid)
		}
		if !cont("reboot-after-rename", rebootAndWait()) {
			return steps
		}
	}
	if doJoin {
		// Join with the current (already-correct) name (NO -NewName). Probe still reads workgroup —
		// the join goes live only after a reboot — so OK=true means Add-Computer SUCCEEDED. NO final
		// reboot, NO destroy: reboot the box yourself, then GET guest-state to confirm it stuck.
		cont("join", a.runGuestPSFile(ctx, node, vmid, buildJoinScript(jc)))
	}
	return steps
}

// specializeDesktop makes a freshly-cloned desktop a real, usable domain member in ONE shot +
// a SINGLE reboot: clear WSUS IDs → stage the rename (pending, no AD) → `Add-Computer -Options
// JoinWithNewName` (joins AD directly under the pending UNIQUE name) → reboot to activate both.
//
// History: the old TWO-pass (rename→reboot→join→reboot) existed for a misdiagnosed QGA-stdin bug
// (QGA drops stdin). Its replacement, `Add-Computer -NewName` "atomic" join, had
// a REAL race: it joins under the golden's shared name FIRST and renames the AD object after, so
// parallel pool clones collide on one AD computer object (intermittent "directory service is
// busy" + silent trust resets of sibling clones). The staged-rename + JoinWithNewName order keeps
// the single script + single reboot while never letting the shared golden name touch AD.
func (a *agent) specializeDesktop(ctx context.Context, node string, vmid int, name string, jc joinConfig) error {
	logLine("info", "specialize: waiting for guest agent", map[string]any{"vmid": vmid, "name": name})
	if err := a.waitForGuestAgent(ctx, node, vmid); err != nil {
		return err
	}
	a.logGuestState(ctx, node, vmid, "before") // baseline: golden name, workgroup, boot T0

	// Rename + join atomically. Carries the join credential → file-write path (never on argv/stdin).
	logLine("info", "specialize: rename+join (atomic)", map[string]any{"vmid": vmid, "name": name, "domain": jc.domain})
	if err := a.runGuestPSFile(ctx, node, vmid, buildSpecializeScript(name, jc)); err != nil {
		return fmt.Errorf("specialize: %w", err)
	}
	// Add-Computer joins SYNCHRONOUSLY → partOfDomain already TRUE (domain == jc.domain). The ACTIVE
	// name is still the golden's (rename pending), but pendingName == name and the AD account already
	// carries the correct name, so the reboot lands on a consistent identity.
	a.logGuestState(ctx, node, vmid, "after-join-pre-reboot")

	logLine("info", "specialize: joined, final reboot", map[string]any{"vmid": vmid, "name": name, "domain": jc.domain})
	if err := a.rebootGuest(ctx, node, vmid); err != nil {
		return fmt.Errorf("final reboot: %w", err)
	}
	// Wait + probe the END state so we SEE the join survive the reboot. EXPECT: computerName == name,
	// partOfDomain == true, domain == jc.domain.
	if err := a.waitForGuestReboot(ctx, node, vmid); err != nil {
		logLine("warn", "specialize: wait after final reboot failed (join may still be fine — verify manually)", map[string]any{"vmid": vmid, "error": err.Error()})
		return nil
	}
	a.logGuestState(ctx, node, vmid, "after-final-reboot")

	// OS-level RDP access (Layer 2): add the AD group to local Remote Desktop Users AFTER the reboot,
	// when domain-principal resolution is reliable. Best-effort — a failure is surfaced LOUD (not
	// swallowed) but never fails the specialize (broker entitlement is Layer 1, and GPO can also map
	// this group fleet-wide). No secret, so -EncodedCommand.
	if strings.TrimSpace(jc.rdpGroup) != "" {
		if err := a.runGuestPS(ctx, node, vmid, buildRdpGroupScript(jc.rdpGroup)); err != nil {
			logLine("warn", "specialize: RDP-group add FAILED (desktop is joined; fix AGENT_RDP_GROUP or grant OS RDP via GPO)", map[string]any{"vmid": vmid, "group": jc.rdpGroup, "error": err.Error()})
		} else {
			logLine("info", "specialize: RDP-group added to local Remote Desktop Users", map[string]any{"vmid": vmid, "group": jc.rdpGroup})
		}
	}
	return nil
}

// runGuestPS runs a NON-secret PowerShell script in the guest via -EncodedCommand (script in the
// ARGS, NO stdin). We do NOT use `powershell -Command -` (stdin): QGA does not reliably deliver
// input-data as stdin, so a stdin script silently no-ops (reads nothing, exits 0) — which is what
// made rename/join fake-succeed while the box stayed a workgroup clone. The base64 is visible in
// the guest process list, so this is for scripts with NO secrets (rename). Secrets use runGuestPSFile.
func (a *agent) runGuestPS(ctx context.Context, node string, vmid int, script string) error {
	cmd := []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", psEncodedCommand(script)}
	return a.runGuestCmdWait(ctx, node, vmid, cmd)
}

// runGuestPSFile runs a script that MAY carry a secret (the domain-join credential). It writes the
// script to a SYSTEM-only temp .ps1 via QGA file-write (NOT stdin, NOT argv), executes it with
// -File (only the PATH rides the argv), then wipes the file. So the credential never appears on the
// process command line or on the broken stdin channel.
func (a *agent) runGuestPSFile(ctx context.Context, node string, vmid int, script string) error {
	path := fmt.Sprintf(`C:\Windows\Temp\vdi-spec-%d.ps1`, vmid)
	if err := a.px.guestWriteFile(ctx, node, vmid, path, script); err != nil {
		return fmt.Errorf("file-write: %w", err)
	}
	// Always wipe the secret-bearing file, even if the exec errors: truncate it to empty (removes the
	// credential) — best-effort, logged loud on failure so a leftover isn't silent.
	defer func() {
		if werr := a.px.guestWriteFile(ctx, node, vmid, path, ""); werr != nil {
			logLine("warn", "specialize: could not wipe temp join script — remove it manually", map[string]any{"vmid": vmid, "path": path, "error": werr.Error()})
		}
	}()
	cmd := []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path}
	return a.runGuestCmdWait(ctx, node, vmid, cmd)
}

// runGuestCmdWait execs a guest command via QGA and waits for completion, returning an error (with
// the decoded reason from stdout/err) on a non-zero exit. No stdin — every caller passes the script
// via args (-EncodedCommand) or a file (-File), because QGA stdin delivery is unreliable here.
func (a *agent) runGuestCmdWait(ctx context.Context, node string, vmid int, cmd []string) error {
	pid, err := a.px.guestExec(ctx, node, vmid, cmd, "")
	if err != nil {
		return fmt.Errorf("guest-exec: %w", err)
	}
	deadline := time.Now().Add(time.Duration(SpecializeTimeoutSecs) * time.Second)
	for {
		st, err := a.px.guestExecStatus(ctx, node, vmid, pid)
		if err != nil {
			return fmt.Errorf("exec-status: %w", err)
		}
		if st.Exited == 1 {
			if st.ExitCode != 0 {
				// The catch block writes the reason to STDOUT (marker); err-data is the fallback.
				// Decode both so we never log a bare "exit=1:".
				msg := strings.TrimSpace(decodeGuestB64(st.OutData))
				if msg == "" {
					msg = strings.TrimSpace(decodeGuestB64(st.ErrData))
				}
				return fmt.Errorf("exit=%d: %s", st.ExitCode, msg)
			}
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("script did not finish within %ds", SpecializeTimeoutSecs)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(SpecializePollIntervalSecs) * time.Second):
		}
	}
}

// rebootGuest triggers a graceful VM reboot via the API (the guest OS flushes + applies pending
// changes on shutdown).
func (a *agent) rebootGuest(ctx context.Context, node string, vmid int) error {
	rebootPath := fmt.Sprintf("/nodes/%s/qemu/%d/status/reboot", url.PathEscape(node), vmid)
	if err := a.px.do(ctx, http.MethodPost, rebootPath, url.Values{}, nil); err != nil {
		return fmt.Errorf("reboot: %w", err)
	}
	return nil
}

// waitForGuestReboot waits for QGA to go UNREACHABLE (the reboot took the guest down) and then
// reachable again — so the NEXT pass runs on the REBOOTED machine, not the pre-reboot one.
func (a *agent) waitForGuestReboot(ctx context.Context, node string, vmid int) error {
	// Phase 1: wait for the guest to drop. status/reboot returns immediately + reboots async, so
	// QGA still answers briefly; poll until it stops. Bounded — if it never drops, fall through
	// (the up-wait returns fast; a genuinely stuck reboot surfaces as a later join error).
	downDeadline := time.Now().Add(time.Duration(RebootDownWaitSecs) * time.Second)
	for time.Now().Before(downDeadline) {
		if err := a.px.guestPing(ctx, node, vmid); err != nil {
			break // QGA gone → the guest is rebooting
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(QgaPollIntervalSecs) * time.Second):
		}
	}
	// Phase 2: wait for it to come back up.
	return a.waitForGuestAgent(ctx, node, vmid)
}

// psEscape makes a value safe inside a SINGLE-quoted PS literal ('...'). PowerShell treats
// U+2018/2019/201A/201B as single quotes too, not just ASCII ' — escaping only ' lets a value
// like `a’; evil; ’` break out. Each quote char is doubled with itself (what PowerShell's own
// CodeGeneration.EscapeSingleQuotedStringContent does). Never use it for "..." strings.
func psEscape(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 8)
	for _, r := range s {
		switch r {
		case '\'', '‘', '’', '‚', '‛':
			b.WriteRune(r)
		}
		b.WriteRune(r)
	}
	return b.String()
}

// buildRenameScript renames the clone to its unique name (workgroup) + clears the WSUS client IDs.
// DEBUG-only now: the specialize-debug endpoint uses it to test the rename step in ISOLATION.
// Production uses buildSpecializeScript (atomic rename+join). Kept separate for granular debugging.
func buildRenameScript(name string) string {
	esc := psEscape
	var b strings.Builder
	b.WriteString("$ErrorActionPreference='Stop'\n")
	b.WriteString("try {\n")
	// Clear WSUS client IDs so each clone re-registers with WSUS uniquely (best-effort).
	b.WriteString("Remove-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate' -Name SusClientId -ErrorAction SilentlyContinue\n")
	b.WriteString("Remove-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate' -Name SusClientIDValidation -ErrorAction SilentlyContinue\n")
	b.WriteString(fmt.Sprintf("Rename-Computer -NewName '%s' -Force\n", esc(name)))
	b.WriteString("} catch {\n")
	b.WriteString("Write-Output \"SPECIALIZE_ERROR: $($_.Exception.Message)\"\n")
	b.WriteString("exit 1\n")
	b.WriteString("}\n")
	return b.String()
}

// buildJoinScript joins a clone to the domain under its CURRENT name (NO -NewName). DEBUG-only now:
// the specialize-debug endpoint uses it to test the join step in ISOLATION (against an already-
// renamed box). Production uses buildSpecializeScript (atomic rename+join). The RDP-group add is
// best-effort in its OWN try/catch so it can never fail the join.
func buildJoinScript(jc joinConfig) string {
	esc := psEscape
	var b strings.Builder
	b.WriteString("$ErrorActionPreference='Stop'\n")
	b.WriteString("try {\n")
	b.WriteString(fmt.Sprintf("$sec = ConvertTo-SecureString '%s' -AsPlainText -Force\n", esc(jc.pass)))
	b.WriteString(fmt.Sprintf("$cred = New-Object System.Management.Automation.PSCredential('%s', $sec)\n", esc(jc.user)))
	if strings.TrimSpace(jc.ou) != "" {
		b.WriteString(fmt.Sprintf("Add-Computer -DomainName '%s' -OUPath '%s' -Credential $cred -Force\n", esc(jc.domain), esc(jc.ou)))
	} else {
		b.WriteString(fmt.Sprintf("Add-Computer -DomainName '%s' -Credential $cred -Force\n", esc(jc.domain)))
	}
	b.WriteString("} catch {\n")
	b.WriteString("Write-Output \"SPECIALIZE_ERROR: $($_.Exception.Message)\"\n")
	b.WriteString("exit 1\n")
	b.WriteString("}\n")
	return b.String()
}

// buildSpecializeScript is the PRODUCTION one-shot (clear WSUS IDs → staged rename → domain-join
// under the new name via -Options JoinWithNewName). One script, one reboot. Runs via file-write (it carries the
// credential), so the password never rides the argv or the (broken) stdin. On failure the catch
// writes SPECIALIZE_ERROR to stdout + exits 1 so the Go side surfaces the real reason. The RDP-group
// add is DELIBERATELY not here — it runs POST-reboot (buildRdpGroupScript), when the machine can
// actually resolve the DOMAIN group principal (pre-reboot it silently fails to resolve it).
func buildSpecializeScript(name string, jc joinConfig) string {
	esc := psEscape
	var b strings.Builder
	b.WriteString("$ErrorActionPreference='Stop'\n")
	b.WriteString("try {\n")
	// Clear WSUS client IDs so each clone re-registers with WSUS uniquely (best-effort).
	b.WriteString("Remove-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate' -Name SusClientId -ErrorAction SilentlyContinue\n")
	b.WriteString("Remove-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate' -Name SusClientIDValidation -ErrorAction SilentlyContinue\n")
	// RDP session graphics policy (final form 2026-08-02, after live A/B on the proxeox pool):
	//   bEnumerateHWBeforeSW=1       render sessions on the hardware GPU (not WARP)
	//   AVCHardwareEncodePreferred=1 NVENC for whatever H.264 is used
	//   AVC444ModePreferred=1        FULL-SCREEN AVC mode. Despite the name this only picks the
	//                                MODE; the 444-vs-420 flavor comes from what the client
	//                                advertises. Our desktop-windows client deliberately
	//                                advertises AVC420 ONLY (lib.rs, 2026-08-02) so this comes
	//                                out as full-screen H.264 4:2:0: fullscreen video stays on
	//                                NVENC at ~half the bitrate of 444. Without this =1, mixed
	//                                mode demotes FULLSCREEN video to CPU-encoded Progressive
	//                                (measured: 5-8x the bits, source stutter at ~16fps). The
	//                                4:4:4 danger (multi-MB reconnect refreshes jamming the WAN
	//                                uplink, session death at connect) is guarded CLIENT-side by
	//                                the 420-only advertisement — an old 444-advertising client
	//                                build would negotiate 444 again, so keep clients current.
	//   ImageQuality=2               "High" refinement (1=Medium 2=High 3=Lossless) for the
	//                                Progressive/ClearCodec paths still used by non-AVC clients
	//                                (web/guacd) and any AVC fallback. Lossless ~doubles bitrate;
	//                                not for WAN pools.
	// All are per-session-start policies (the final specialize reboot applies them); unsupported
	// combinations negotiate down safely, so setting them on every clone is safe. The Policies key
	// may not exist on a vanilla golden, so it's created first (New-Item -Force is idempotent).
	b.WriteString("$ts = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services'\n")
	b.WriteString("New-Item -Path $ts -Force | Out-Null\n")
	b.WriteString("New-ItemProperty -Path $ts -Name bEnumerateHWBeforeSW -PropertyType DWord -Value 1 -Force | Out-Null\n")
	// STABILITY DEFAULT 2026-08-03: adaptive/mixed mode (0), NOT full-screen AVC (1).
	// Full-screen 444 at the 60fps compositor cadence doubles burst bitrate, and the relay
	// chain currently kills high-burst tunnels (resets without close handshake, BIO_read
	// deaths at session start — root cause in the nginx/NAT leg, still under investigation).
	// Mixed mode: text via ClearCodec/Progressive (sharp, ImageQuality=2), windowed video via
	// AVC420 (requires the client to advertise AVC444 caps — do NOT "simplify" the client to
	// 420-only, see lib.rs), fullscreen video demotes to Progressive (mediocre but usable).
	// REVISIT to 1 when the relay leg is fixed and bursts survive.
	b.WriteString("New-ItemProperty -Path $ts -Name AVC444ModePreferred -PropertyType DWord -Value 0 -Force | Out-Null\n")
	b.WriteString("New-ItemProperty -Path $ts -Name AVCHardwareEncodePreferred -PropertyType DWord -Value 1 -Force | Out-Null\n")
	b.WriteString("New-ItemProperty -Path $ts -Name ImageQuality -PropertyType DWord -Value 2 -Force | Out-Null\n")
	// Session compositor tick (NOT a policy key — lives under Terminal Server\WinStations).
	// Default remote-session compositing runs ~30fps WITH dips — perf logs showed a metronomic
	// ~64ms source gap (s63-65) on clones vs s36-43 on a box with this set. 15ms ≈ 60fps capture
	// cadence; encode headroom is ample (NVENC <20% at 1080p). Read at session start only, so it
	// reaches clones via specialize + recycle, never live edits.
	b.WriteString("$ws = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations'\n")
	b.WriteString("New-ItemProperty -Path $ws -Name DWMFRAMEINTERVAL -PropertyType DWord -Value 15 -Force | Out-Null\n")
	// Rename FIRST (staged, pending until reboot — touches NO AD), then join with
	// JoinWithNewName so NetJoinDomain creates the AD account directly under the UNIQUE
	// final name. `Add-Computer -NewName` is NOT atomic: it joins under the CURRENT
	// (golden) name and then renames the AD object — so every parallel pool clone
	// transits through the SAME shared name in AD, and overlapping batches race on one
	// computer object ("The directory service is busy", or worse: a silent trust reset
	// of a sibling clone). With the staged-rename order the shared golden name never
	// reaches AD at all, so parallel clones cannot collide. Still ONE reboot: it commits
	// the local rename and the membership together.
	// -WarningAction: the staged rename always warns "changes take effect after restart" —
	// expected here (the final reboot commits it), and letting it print prefixes every real
	// SPECIALIZE_ERROR with noise in the Activity tab.
	b.WriteString(fmt.Sprintf("Rename-Computer -NewName '%s' -Force -WarningAction SilentlyContinue\n", esc(name)))
	b.WriteString(fmt.Sprintf("$sec = ConvertTo-SecureString '%s' -AsPlainText -Force\n", esc(jc.pass)))
	b.WriteString(fmt.Sprintf("$cred = New-Object System.Management.Automation.PSCredential('%s', $sec)\n", esc(jc.user)))
	// AccountCreate is MANDATORY next to JoinWithNewName: -Options REPLACES the cmdlet's
	// default (which is AccountCreate), so JoinWithNewName alone demands a PRE-CREATED
	// AD account for the new name — none exists → the join dies with "No mapping between
	// account names and security IDs was done" (ERROR_NONE_MAPPED, 3/3 clones, 2026-08-03).
	if strings.TrimSpace(jc.ou) != "" {
		b.WriteString(fmt.Sprintf("Add-Computer -DomainName '%s' -OUPath '%s' -Credential $cred -Options JoinWithNewName,AccountCreate -Force\n", esc(jc.domain), esc(jc.ou)))
	} else {
		b.WriteString(fmt.Sprintf("Add-Computer -DomainName '%s' -Credential $cred -Options JoinWithNewName,AccountCreate -Force\n", esc(jc.domain)))
	}
	b.WriteString("} catch {\n")
	b.WriteString("Write-Output \"SPECIALIZE_ERROR: $($_.Exception.Message)\"\n")
	b.WriteString("exit 1\n")
	b.WriteString("}\n")
	return b.String()
}

// buildRdpGroupScript adds an AD group to the local Remote Desktop Users group (OS-level RDP access,
// Layer 2). Run AFTER the join reboot: resolving a DOMAIN principal needs the machine fully in the
// domain, which isn't reliable pre-reboot. Idempotent (an already-present member is success). On a
// real failure it writes RDP_GROUP_ERROR to stdout + exits 1 so the agent logs WHY (a group that
// doesn't exist / can't be resolved is a config problem to surface, not swallow). No secret here, so
// it runs via -EncodedCommand.
func buildRdpGroupScript(rdpGroup string) string {
	esc := psEscape
	var b strings.Builder
	b.WriteString("$ErrorActionPreference='Stop'\n")
	b.WriteString("try {\n")
	b.WriteString(fmt.Sprintf("Add-LocalGroupMember -Group 'Remote Desktop Users' -Member '%s' -ErrorAction Stop\n", esc(rdpGroup)))
	b.WriteString("} catch {\n")
	// 'already a member' is success (idempotent re-runs). FullyQualifiedErrorId is locale-independent.
	b.WriteString("if ($_.FullyQualifiedErrorId -match 'MemberExists') { exit 0 }\n")
	b.WriteString("Write-Output \"RDP_GROUP_ERROR: $($_.Exception.Message)\"\n")
	b.WriteString("exit 1\n")
	b.WriteString("}\n")
	return b.String()
}
