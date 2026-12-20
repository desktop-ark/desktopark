package main

import (
	"context"
	"fmt"
	"net/http"
	"time"
)

// ──────────────────────────── Lazy power-on at connect ────────────────────────────
//
// Horizon-style "power the desktop on when a user connects" — the thing RAS can't do,
// because RAS sits at the session layer and can't reconcile hypervisor power state.
// We own the hypervisor (Get-VM/Start-VM), so the relay calls ensure-running right
// before it resolves a desktop's live IP — but ONLY when the desktop's pool has the
// policy enabled. The decision lives in the control plane and rides in on the signed
// connect token; the agent just acts on the request.
//
// This is LAZY on purpose: there is NO background loop forcing stopped desktops back
// on, so it never fights an admin's deliberate shutdown, a maintenance stop, or the
// recycle/delete flow. A desktop only powers on at the moment someone asks to connect.

// handleEnsureRunning powers a stopped desktop on (if needed) and waits for it to
// boot + grab a DHCP IP, returning rdp-info-shaped JSON. Concurrency is capped by
// powerOnSem so a reconnection flood can't stampede every stopped desktop on at once.
func (a *agent) handleEnsureRunning(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	// Boot-storm cap: take a slot WITHOUT blocking. At capacity ⇒ refuse fast so the
	// caller retries, rather than letting a thundering herd cold-boot in lockstep.
	select {
	case a.powerOnSem <- struct{}{}:
		defer func() { <-a.powerOnSem }()
	default:
		logLine("warn", "[API CALL] POST /api/vms/"+id+"/ensure-running throttled — at power-on capacity", map[string]any{"max": MaxConcurrentPowerOns})
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "Power-on capacity reached, retry shortly"})
		return
	}

	ps, err := psMutate[psPowerState](r.Context(), a.ensureRunningScript(id))
	if err != nil {
		logLine("error", "[API CALL] POST /api/vms/"+id+"/ensure-running failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	// Readiness gate: wait (bounded) for the live IP, the same way the clone worker
	// does after creating a desktop — so the relay never gets a desktop it can't reach.
	a.waitForIp(r.Context(), id, PowerOnIpWaitAttempts, PowerOnIpWaitIntervalSecs)

	// One authoritative read for name/node/live-IP (no loop).
	info, err := psQuery[psRdpInfo](r.Context(), a.rdpInfoScript(id))
	if err != nil {
		logLine("error", "[API CALL] POST /api/vms/"+id+"/ensure-running rdp lookup failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	out := EnsureRunningResult{
		VmId:      info.VmId,
		VmName:    info.VmName,
		IpAddress: info.Ip,
		Port:      3389,
		Node:      info.Node,
		State:     vmStateName(ps.State),
		Powered:   ps.Powered,
	}
	logLine("info", "[API CALL] POST /api/vms/"+id+"/ensure-running", map[string]any{
		"actor": actorOf(r), "powered": ps.Powered, "state": out.State, "hasIp": info.Ip != nil,
	})
	writeJSON(w, http.StatusOK, out)
}

// ensureRunningScript builds the PowerShell that reads a VM's power state and starts
// it only if it isn't already coming up. Start-VM brings an Off or Saved VM up; a
// Paused VM needs Resume-VM; Running/Starting/etc. are left alone so a repeat connect
// is a cheap no-op. It is cluster-aware for the SAME reason rdpInfoScript is: a VM can
// live on any node and live-migrate, so standalone uses a local Get-VM while cluster
// mode fans out a single Get-VM across the up nodes to find the owning host.
func (a *agent) ensureRunningScript(guid string) string {
	g := psEscape(guid)
	const switchBlock = `$did = $false
switch ([int]$vm.State) {
    3 { Start-VM -VM $vm; $did = $true }    # Off
    6 { Start-VM -VM $vm; $did = $true }    # Saved
    9 { Resume-VM -VM $vm; $did = $true }   # Paused
    default { }                              # Running / Starting / etc. — leave it
}`

	if !a.clusterEnabled {
		return fmt.Sprintf(`
$vm = Get-VM -Id '%s'
if (-not $vm) { throw 'VM not found' }
%s
$vm = Get-VM -Id $vm.Id
[PSCustomObject]@{ State = [int]$vm.State; Powered = $did } | ConvertTo-Json -Compress
`, g, switchBlock)
	}

	// Cluster: run the start/resume + fresh state read ON the node that owns the VM via
	// Invoke-Command (Get-VM local to that node) — not DCOM Get-VM -ComputerName from the agent.
	return a.clusterVmInvoke(guid, switchBlock+`
$vm = Get-VM -Id $g
$out = [PSCustomObject]@{ State = [int]$vm.State; Powered = $did }`)
}

// waitForIp polls liveIp until the VM reports a primary IPv4, the attempts run out,
// or ctx is cancelled. Shared by the clone worker (wait-for-boot after cloning) and
// the lazy power-on path (wait-for-boot after starting a stopped desktop). Returns
// the IP, or "" if none appeared in the window.
func (a *agent) waitForIp(ctx context.Context, guid string, attempts, intervalSecs int) string {
	for i := 0; i < attempts; i++ {
		if ip, _ := a.liveIp(ctx, guid); ip != "" {
			return ip
		}
		select {
		case <-ctx.Done():
			return ""
		case <-time.After(time.Duration(intervalSecs) * time.Second):
		}
	}
	return ""
}

// powerVm runs a power action (start|stop|force-stop|restart) against a VM by GUID.
// It's the SHARED engine the worker's high-priority admin-command jobs call (the
// break-glass HTTP handlers keep their own inline one-liners). Cluster-aware like
// ensureRunningScript: in cluster mode it locates the VM's owning node first, so an
// action works regardless of which node currently hosts the VM.
func (a *agent) powerVm(ctx context.Context, vmId, action string) error {
	var verb string
	switch action {
	case "start":
		// State-aware (mirrors lazy power-on): Off/Saved → Start-VM, Paused →
		// Resume-VM. A plain Start-VM does NOT resume a Paused/PausedCritical VM, so
		// the admin start button couldn't recover a paused desktop before this.
		verb = "switch ([int]$vm.State) { 3 { Start-VM -VM $vm } 6 { Start-VM -VM $vm } 9 { Resume-VM -VM $vm } default { } }"
	case "stop":
		verb = "Stop-VM -VM $vm"
	case "force-stop":
		verb = "Stop-VM -VM $vm -Force -TurnOff"
	case "restart":
		// Resume a paused VM first (Restart-VM can't act on Paused), then restart.
		verb = "if ([int]$vm.State -eq 9) { Resume-VM -VM $vm }; Restart-VM -VM $vm -Force"
	default:
		return fmt.Errorf("unknown power action %q", action)
	}
	g := psEscape(vmId)

	var script string
	if !a.clusterEnabled {
		script = fmt.Sprintf("$vm = Get-VM -Id '%s'; if (-not $vm) { throw 'VM not found' }; %s", g, verb)
	} else {
		// Run the power verb ON the owning node via Invoke-Command (not DCOM from the agent).
		script = a.clusterVmInvoke(vmId, verb+"\n$out = [PSCustomObject]@{ ok = $true }")
	}
	return psMutateVoid(ctx, script)
}

// psVmState is the tiny shape powerStateOf reads back.
type psVmState struct {
	State string `json:"state"`
}

// powerStateOf returns a VM's current Hyper-V power-state string ("Running", "Off",
// "PausedCritical", ...). Cluster-aware so it finds the VM on any node. Used to stamp
// the live state onto a desktop the instant a power job finishes (freshness path),
// instead of waiting for the next reconcile snapshot.
func (a *agent) powerStateOf(ctx context.Context, vmId string) (string, error) {
	g := psEscape(vmId)
	var script string
	if !a.clusterEnabled {
		script = fmt.Sprintf("$vm = Get-VM -Id '%s' -ErrorAction SilentlyContinue; if (-not $vm) { throw 'VM not found' }; [PSCustomObject]@{ state = $vm.State.ToString() } | ConvertTo-Json -Compress", g)
	} else {
		script = a.clusterVmInvoke(vmId, "$out = [PSCustomObject]@{ state = $vm.State.ToString() }")
	}
	res, err := psQuery[psVmState](ctx, script)
	if err != nil {
		return "", err
	}
	return res.State, nil
}

// clusterVmInvoke wraps a per-VM operation so it runs ON the up node that OWNS the VM, via
// Invoke-Command — Get-VM executes LOCALLY on that node instead of a DCOM Get-VM -ComputerName
// from the agent host, which needs the Hyper-V module on the agent and HANGS on a sick node
// (the snapshot abandoned DCOM for exactly this — snapshot.go). Get-ClusterNode runs locally
// on the agent (FailoverClustering). `body` runs inside the node's session with $vm in scope
// (the VM located by $g) and MUST assign the result to $out (a PSCustomObject); the owner node
// JSON-encodes + returns it, other nodes find no VM and emit nothing. EAP=Stop inside means an
// op failure (e.g. Start-VM) yields NO $out → the 'VM not found' throw below, so a failed
// action never reports success. SilentlyContinue on Invoke-Command drops an unreachable node.
func (a *agent) clusterVmInvoke(guid, body string) string {
	clusterArg := ""
	if a.clusterName != "" {
		clusterArg = fmt.Sprintf(" -Cluster '%s'", psEscape(a.clusterName))
	}
	return fmt.Sprintf(`$nodes = @(Get-ClusterNode%s | Where-Object { $_.State -eq 'Up' } | Select-Object -ExpandProperty Name)
if (-not $nodes -or $nodes.Count -eq 0) { throw 'No cluster nodes available' }
$r = @(Invoke-Command -ComputerName $nodes -ErrorAction SilentlyContinue -ArgumentList '%s' -ScriptBlock {
    param($g)
    $ErrorActionPreference = 'Stop'
    $vm = Get-VM -Id $g -ErrorAction SilentlyContinue
    if (-not $vm) { return }
    %s
    $out | ConvertTo-Json -Depth 5 -Compress
}) | Where-Object { $_ } | Select-Object -First 1
if (-not $r) { throw 'VM not found on any cluster node' }
$r`, clusterArg, psEscape(guid), body)
}
