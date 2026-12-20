package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

// ──────────────────────────── Desktops (VDI clone) ────────────────────────────
//
// POST /api/desktops — the executor's unit of work. Given a read-only golden
// VHDX and a unique name, it:
//   1. New-VHD -Differencing off the golden  → an instant, near-zero-byte clone
//   2. Offline-personalizes the clone disk (the "minimized prep" — NO sysprep):
//        - unique ComputerName (reg) so it's distinct on the network
//        - drops the WSUS client id so each clone re-registers
//        - (optional) offline DOMAIN JOIN via djoin: creates the computer account
//          in the target OU and injects the blob, so it boots already joined with
//          the matching GPOs. Requires the agent to run as a service account with
//          "Create Computer Objects" on the OU (runs locally → no double-hop).
//   3. New-VM on the clone, connect the default switch, (optional) tag the VLAN,
//      Start-VM.
//
// Returns immediately after Start-VM with the VM id (state Running). It does NOT
// wait for boot / DHCP — the caller polls GET /api/vms/{id}/rdp-info for the live
// IP (identity = GUID, address looked up live; no static IP stored). Deletion
// reuses DELETE /api/vms/{id} (removes the VM + child disk; golden untouched).

func (a *agent) handleCreateDesktop(w http.ResponseWriter, r *http.Request) {
	var req CreateDesktopRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request body"})
		return
	}
	if req.MemoryMB == 0 {
		req.MemoryMB = 4096
	}
	if req.CpuCount == 0 {
		req.CpuCount = 2
	}
	if err := validateCreateDesktop(req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	vm, err := a.createDesktop(r.Context(), req)
	if err != nil {
		logLine("error", "[API CALL] POST /api/desktops failed", map[string]any{"error": err.Error(), "name": req.Name})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	logLine("info", "[API CALL] POST /api/desktops", map[string]any{
		"name": req.Name, "golden": req.GoldenPath, "id": vm.Id,
		"domain": req.Domain, "vlan": req.VlanId,
	})
	writeJSON(w, http.StatusCreated, vm)
}

// createDesktop is the SHARED clone engine — called by BOTH the HTTP handler and
// the in-process queue worker (same binary, same goroutine model, no API hop).
// Assumes req is validated + defaulted. Enforces the host VM limit, runs the
// diff-clone + offline personalize/(optional) domain-join + VM create/start, and
// returns the created VM (still booting — the caller resolves the live IP).
func (a *agent) createDesktop(ctx context.Context, req CreateDesktopRequest) (VmInfo, error) {
	// No per-host VM cap here — capacity is a control-plane decision
	// (hyperv_hosts.max_vms, set in the UI) enforced by the reconciler's placement,
	// not a hardcoded executor limit.
	memBytes := int64(req.MemoryMB) * 1024 * 1024
	vhdDir := fmt.Sprintf("%s\\%s", a.vhdBasePath, req.Name)
	childPath := fmt.Sprintf("%s\\%s.vhdx", vhdDir, req.Name)

	// Optional offline domain-join fragment — runs INSIDE the mount block (disk
	// mounted, $dl set). djoin /provision talks to the DC as the agent's service
	// account; /requestODJ injects the join into the offline image. The blob is a
	// machine-account secret, so it's deleted right after.
	djoinBlock := ""
	if req.Domain != "" {
		if a.remoteExec {
			// Split djoin (off-node): /provision runs LOCALLY on the agent (single hop →
			// DC, no WinRM double-hop); only the OFFLINE /requestODJ injection runs on the
			// node, so the clone still boots already domain-joined. The blob is a machine-
			// account secret — written to a per-VM file on the CSV and deleted right after.
			odjB64, err := a.djoinProvision(ctx, req.Domain, req.Name, req.MachineOu)
			if err != nil {
				return VmInfo{}, fmt.Errorf("djoin provision: %w", err)
			}
			djoinBlock = fmt.Sprintf(`    $odjFile = Join-Path $vhdDir 'odj.bin'
    [IO.File]::WriteAllBytes($odjFile, [Convert]::FromBase64String('%s'))
    $wp = $dl + ':\Windows'
    $inj = '/requestODJ','/loadfile',$odjFile,'/windowspath',$wp
    Native 'djoin requestODJ' { & djoin $inj }
    Remove-Item -LiteralPath $odjFile -Force -ErrorAction SilentlyContinue
`, odjB64)
		} else {
			// Local (on-node) mode — identical to the original agent: /provision AND inject
			// on the host inside the mount block (the agent runs as a service account with
			// "Create Computer Objects" on the OU; djoin runs locally → single hop to DC).
			ouArg := ""
			if req.MachineOu != "" {
				ouArg = fmt.Sprintf("    $prov += '/machineou','%s'\n", psEscape(req.MachineOu))
			}
			djoinBlock = fmt.Sprintf(`    $blob = Join-Path $vhdDir 'odj.txt'
    $prov = '/provision','/domain','%s','/machine','%s','/savefile',$blob,'/reuse'
%s    Native 'djoin provision' { & djoin $prov }
    $wp = $dl + ':\Windows'
    $inj = '/requestODJ','/loadfile',$blob,'/windowspath',$wp
    Native 'djoin requestODJ' { & djoin $inj }
    Remove-Item -LiteralPath $blob -Force -ErrorAction SilentlyContinue
`, psEscape(req.Domain), psEscape(req.Name), ouArg)
		}
	}

	// Optional VLAN tag — runs after the VM exists, before Start-VM.
	vlanBlock := ""
	if req.VlanId > 0 {
		vlanBlock = fmt.Sprintf("Set-VMNetworkAdapterVlan -VM $vm -Access -VlanId %d\n", req.VlanId)
	}

	// Cluster mode → register the clone as a HIGHLY-AVAILABLE cluster role, so it
	// survives a node dying and drains (live-migrates) on host maintenance instead of
	// being killed mid-session. Works with differencing clones because both the child
	// disk and the golden parent live on shared CSV. Runs on the running VM (added
	// after Start-VM). Standalone host → plain VM, no clustering.
	clusterRoleBlock := ""
	// Off-node (remoteExec): do NOT register HA in the shipped script — failover-clustering
	// cmdlets don't work in the WinRM remote runspace (warning corrupts the JSON, role
	// silently skipped). We do it from the agent host below (makeVmHighlyAvailable). On-node:
	// run it inline as before.
	if a.clusterEnabled && !a.remoteExec {
		// Purge any STALE cluster group that already owns this VM name (or a cluster-
		// appended "$name (N)" duplicate) BEFORE registering the role. If a group named
		// $name lingers — e.g. a "Failed" orphan a prior delete left behind —
		// Add-ClusterVirtualMachineRole would NOT reuse it; the cluster mints "$name (2)".
		// A group named exactly $name / "$name (N)" can ONLY be debris here: real desktop
		// names are validated to [A-Za-z0-9-] (no space or paren), and our freshly-created
		// VM isn't clustered yet — so purging is safe and precise. Best-effort (a hiccup
		// must not fail the clone); the Add below is the loud step if it still collides.
		clusterRoleBlock = "Stage 'cluster-role'\n" +
			"foreach ($g in @(Get-ClusterGroup -ErrorAction SilentlyContinue | Where-Object { $_.GroupType -eq 'VirtualMachine' -and ($_.Name -eq $name -or $_.Name -like ($name + ' (*')) })) {\n" +
			"    Remove-ClusterGroup -Name $g.Name -RemoveResources -Force -ErrorAction SilentlyContinue\n" +
			"}\n" +
			"Add-ClusterVirtualMachineRole -VMName $name | Out-Null\n"
	}

	// $name is validated to [A-Za-z0-9-] → safe as a PS single-quoted string and
	// as a bare reg.exe/djoin argument. reg/djoin use native exes (no PS-provider
	// handles to block the hive unload); stderr → $null, stdout → Out-Null so only
	// the final JSON reaches the parser.
	// Storage floor pre-check REMOVED from the clone hot-path. Under the agent's SERVICE
	// logon it was silently aborting every clone (exit 0, no output) — even though the
	// SAME account runs Get-ClusterSharedVolume / Get-Volume -FilePath fine under an
	// interactive/network logon, and the snapshot runs the same cmdlet successfully.
	// The control-plane RECONCILER already enforces the same floor server-side from the
	// host snapshot (VDI_STORAGE_FREE_FLOOR_GB), so this in-clone check is redundant.
	// Kept as an empty string so the script template's %s slot stays valid.
	freeGuard := ""

	script := fmt.Sprintf(`
try {
function Stage($m){ [Console]::Error.WriteLine('STAGE: ' + $m) }
Stage 'begin'
%s
Stage 'freeguard-ok'
$golden = '%s'
if (-not (Test-Path -LiteralPath $golden)) { throw 'Golden image not found' }
$name = '%s'
$vhdDir = '%s'
$child = '%s'
# reg/djoin are native exes; under the psExec wrapper (EAP='Stop') their stderr
# becomes a TERMINATING NativeCommandError (even a benign 'reg unload' of a hive
# that isn't loaded), and 2>$null does NOT prevent it. Route every native call
# through Native{}, which flips EAP to Continue and captures both streams as DATA
# (the same fix New-VdiDesktop.ps1 uses). -IgnoreError = best-effort cleanup.
function Native($label,[scriptblock]$cmd,[switch]$IgnoreError){
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & $cmd 2>&1; $code = $LASTEXITCODE } finally { $ErrorActionPreference = $eap }
    if ($code -ne 0 -and -not $IgnoreError) { throw ("[$label] exit=$code :: " + ($out -join ' ')) }
}
# -- Idempotent self-clean: converge after a prior failed/timed-out attempt. --
# vm_name is unique per desktop (the control plane enforces it), so a pre-existing
# VM / disk / loaded hive here can only be debris from a crashed run -> reclaim it
# instead of throwing, so a retry succeeds rather than dying on 'already exists'.
$existing = Get-VM -Name $name -ErrorAction SilentlyContinue
if ($existing) {
    if ($existing.State -ne 'Off') { Stop-VM -VM $existing -Force -TurnOff -ErrorAction SilentlyContinue }
    Remove-VM -VM $existing -Force -ErrorAction SilentlyContinue
}
Native 'clean unload SYSTEM'   { reg unload HKLM\ZZSYS }  -IgnoreError
Native 'clean unload SOFTWARE' { reg unload HKLM\ZZSOFT } -IgnoreError
if (Test-Path -LiteralPath $child) {
    Dismount-VHD -Path $child -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $child -Force -ErrorAction SilentlyContinue
}
New-Item -ItemType Directory -Path $vhdDir -Force | Out-Null
Stage 'new-vhd'
New-VHD -Path $child -ParentPath $golden -Differencing | Out-Null

# ── Minimized prep: offline-personalize the clone disk (no sysprep) ──
# Take the disk STRAIGHT from the mount (-Passthru). A separate "Get-VHD | Get-Disk"
# can hand back a NULL DiskNumber for a beat right after Mount-VHD (CSV + differencing
# timing) — that's the "Cannot validate argument on parameter 'Number'" failure. Poll
# up to ~5s for the disk to surface before giving up.
Stage 'mount'
$mounted = Mount-VHD -Path $child -Passthru -ErrorAction Stop
try {
    $disk = $null
    foreach ($try in 1..10) {
        $disk = $mounted | Get-Disk -ErrorAction SilentlyContinue
        if (-not $disk) { $disk = Get-VHD -Path $child | Get-Disk -ErrorAction SilentlyContinue }
        if ($disk) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $disk) { throw 'Clone disk did not surface after mount' }
    Stage 'find-vol'
    # Locate the Windows volume by scanning partitions for a REAL drive letter. An
    # unlettered partition (EFI System / MSR / Recovery) reports DriveLetter as the null
    # char [char]0, which Where-Object DriveLetter does NOT reliably filter — and
    # feeding [char]0 to Test-Path yields a bogus path that, under -NonInteractive,
    # breaks the whole pipeline (the clone dies BEFORE reaching the OS volume, with no
    # error). So skip [char]0 explicitly and short-circuit on the first Windows volume.
    $dl = $null
    foreach ($p in ($disk | Get-Partition)) {
        $letter = $p.DriveLetter
        if ($letter -and [int][char]$letter -ne 0 -and (Test-Path (([string]$letter) + ':\Windows\System32\config\SYSTEM'))) {
            $dl = [string]$letter; break
        }
    }
    if (-not $dl) { throw 'Could not find the Windows volume on the clone disk' }

    Stage 'regload-system'
    Native 'load SYSTEM hive' { reg load HKLM\ZZSYS ($dl + ':\Windows\System32\config\SYSTEM') }
    try {
        $cur = (Get-ItemProperty 'HKLM:\ZZSYS\Select' -Name Current).Current
        $cs = 'HKLM\ZZSYS\ControlSet{0:D3}' -f $cur
        Native 'set ComputerName' { reg add ($cs + '\Control\ComputerName\ComputerName') /v ComputerName /t REG_SZ /d $name /f }
        Native 'set Hostname'     { reg add ($cs + '\Services\Tcpip\Parameters') /v Hostname /t REG_SZ /d $name /f }
        Native 'set NV Hostname'  { reg add ($cs + '\Services\Tcpip\Parameters') /v 'NV Hostname' /t REG_SZ /d $name /f }
    } finally {
        [gc]::Collect(); [gc]::WaitForPendingFinalizers()
        Native 'unload SYSTEM' { reg unload HKLM\ZZSYS } -IgnoreError
    }

    Native 'load SOFTWARE hive' { reg load HKLM\ZZSOFT ($dl + ':\Windows\System32\config\SOFTWARE') }
    try {
        $wu = 'HKLM\ZZSOFT\Microsoft\Windows\CurrentVersion\WindowsUpdate'
        Native 'clear SusClientId'  { reg delete $wu /v SusClientId /f }           -IgnoreError
        Native 'clear SusClientVal' { reg delete $wu /v SusClientIDValidation /f } -IgnoreError
    } finally {
        [gc]::Collect(); [gc]::WaitForPendingFinalizers()
        Native 'unload SOFTWARE' { reg unload HKLM\ZZSOFT } -IgnoreError
    }

%s} finally {
    Dismount-VHD -Path $child -ErrorAction SilentlyContinue
}

# ── Create + network + (optional VLAN) + start ──
Stage 'new-vm'
# -Path puts the VM CONFIG (+ smart-paging + checkpoints) under the same CSV dir as
# the disk. Without it, config lands in the host's LOCAL default VM path, which makes
# Add-ClusterVirtualMachineRole fail ("none ... made highly available") — every file
# of a clustered VM must be on shared (CSV) storage, not just the VHDX.
$vm = New-VM -Name $name -Path $vhdDir -MemoryStartupBytes %d -Generation 2 -VHDPath $child -SwitchName '%s'
Set-VM -VM $vm -SmartPagingFilePath $vhdDir -SnapshotFileLocation $vhdDir
Set-VM -VM $vm -ProcessorCount %d -AutomaticStartAction Nothing
Set-VMFirmware -VM $vm -FirstBootDevice (Get-VMHardDiskDrive -VM $vm)
%sStart-VM -VM $vm
%s
Stage 'emit'
$vm = Get-VM -Id $vm.Id
[PSCustomObject]@{
    Id             = $vm.Id.ToString()
    Name           = $vm.Name
    State          = [int]$vm.State
    ProcessorCount = $vm.ProcessorCount
    MemoryStartup  = $vm.MemoryStartup
    Uptime         = $vm.Uptime.ToString()
    CreationTime   = $vm.CreationTime.ToUniversalTime().ToString('o')
} | ConvertTo-Json -Depth 5 -Compress
} catch {
    # Any terminating error anywhere above surfaces here as a structured result on
    # STDOUT (exit 0), so a swallowed failure becomes a visible reason in the agent
    # log instead of a blank "powershell returned no output".
    [PSCustomObject]@{ cloneError = ($_ | Out-String).Trim() } | ConvertTo-Json -Compress
}
`,
		freeGuard,
		psEscape(req.GoldenPath),
		psEscape(req.Name),
		psEscape(vhdDir),
		psEscape(childPath),
		djoinBlock,
		memBytes,
		psEscape(a.defaultSwitch),
		req.CpuCount,
		vlanBlock,
		clusterRoleBlock,
	)

	// Per-job unique offline-hive mount names so concurrent clones never collide
	// on a shared HKLM\ZZSYS / HKLM\ZZSOFT key (cheap insurance even while serial).
	hiveTag := strings.ReplaceAll(req.Name, "-", "")
	script = strings.ReplaceAll(script, `HKLM\ZZSYS`, `HKLM\ZZSYS_`+hiveTag)
	script = strings.ReplaceAll(script, `HKLM\ZZSOFT`, `HKLM\ZZSOFT_`+hiveTag)
	// Also tag the PS-provider (colon) form — the SYSTEM 'Select' read uses
	// HKLM:\ZZSYS\... which the backslash replaces above don't touch; without this
	// it would read the WRONG (untagged, non-existent) hive and throw.
	script = strings.ReplaceAll(script, `HKLM:\ZZSYS`, `HKLM:\ZZSYS_`+hiveTag)
	script = strings.ReplaceAll(script, `HKLM:\ZZSOFT`, `HKLM:\ZZSOFT_`+hiveTag)

	// Off-node deploy: ship the whole host-side clone to an Up node via Invoke-Command,
	// since New-VHD / Mount-VHD / offline reg edits / New-VM all need the CSV mounted
	// locally. On-node deploy runs it locally, exactly as the original agent.
	if a.remoteExec {
		node, err := a.resolveWriteNode(ctx)
		if err != nil {
			return VmInfo{}, err
		}
		logLine("info", "createDesktop: remote exec on cluster node", map[string]any{"node": node, "name": req.Name})
		script = a.wrapRemote(node, script)
	}

	raw, err := psExec(ctx, script, PSMutationTimeout)
	if err != nil {
		return VmInfo{}, err
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		// The script now always emits JSON (VM info or {cloneError}), so a truly empty
		// result means powershell itself never ran the body — surface that distinctly.
		return VmInfo{}, fmt.Errorf("clone produced no output (script did not run to completion)")
	}
	// Structured failure path: the script's catch emits {cloneError} on ANY terminating
	// error, so the real reason reaches the caller instead of a blank "no output".
	var cerr struct {
		CloneError string `json:"cloneError"`
	}
	if json.Unmarshal([]byte(raw), &cerr) == nil && cerr.CloneError != "" {
		return VmInfo{}, fmt.Errorf("clone failed: %s", cerr.CloneError)
	}
	var result psVmInfo
	if err := json.Unmarshal([]byte(raw), &result); err != nil {
		return VmInfo{}, fmt.Errorf("failed to parse clone result: %w (raw: %s)", err, truncate(raw, 300))
	}
	vm := mapVm(result)

	// Off-node HA registration. The shipped script created the VM on the node but did NOT
	// make it highly available (the FC cmdlets don't work in the remote runspace — see the
	// clusterRoleBlock note). Register it now from the AGENT HOST via -Cluster, where the
	// FailoverClustering module actually works (same local path gatherSnapshot uses). A
	// non-HA clone is a real failure, not a warning: if it can't be made HA, tear the VM
	// down and report failure rather than hand out a non-HA desktop or leak a ~26GB orphan.
	if a.clusterEnabled && a.remoteExec {
		if err := a.makeVmHighlyAvailable(ctx, req.Name); err != nil {
			logLine("error", "clone: could not make VM highly available — tearing it down", map[string]any{"name": req.Name, "id": vm.Id, "error": err.Error()})
			if _, _, delErr := a.hardDeleteVm(ctx, vm.Id); delErr != nil {
				logLine("warn", "clone: teardown of non-HA VM failed — manual reclaim needed", map[string]any{"name": req.Name, "id": vm.Id, "error": delErr.Error()})
			}
			return VmInfo{}, fmt.Errorf("clone %s created but could not be made highly available: %w", req.Name, err)
		}
		logLine("info", "clone: registered HA cluster role", map[string]any{"name": req.Name, "id": vm.Id})
	}
	return vm, nil
}

// makeVmHighlyAvailable registers an existing VM as an HA cluster role, run FROM THE AGENT
// HOST via -Cluster — NOT shipped to a node. Failover-clustering cmdlets emit a "does not
// work remotely" warning and misbehave inside a WinRM remote runspace, so the off-node clone
// creates the VM on the node but defers HA registration to here, where the agent's local RSAT
// FailoverClustering module + Kerberos to the cluster make it work (the same local -Cluster
// path gatherSnapshot already uses). Mirrors the on-node clusterRoleBlock: purge any stale
// "$name"/"$name (N)" ghost group first so the cluster reuses the name instead of minting a
// duplicate, then add the role. Purge is best-effort; the Add is the loud step.
func (a *agent) makeVmHighlyAvailable(ctx context.Context, vmName string) error {
	c := psEscape(a.clusterName)
	n := psEscape(vmName)
	script := fmt.Sprintf(`foreach ($g in @(Get-ClusterGroup -Cluster '%[1]s' -ErrorAction SilentlyContinue | Where-Object { $_.GroupType -eq 'VirtualMachine' -and ($_.Name -eq '%[2]s' -or $_.Name -like '%[2]s (*') })) {
    Remove-ClusterGroup -Cluster '%[1]s' -Name $g.Name -RemoveResources -Force -ErrorAction SilentlyContinue
}
Add-ClusterVirtualMachineRole -Cluster '%[1]s' -VMName '%[2]s' -ErrorAction Stop | Out-Null`, c, n)
	return psMutateVoid(ctx, script)
}
