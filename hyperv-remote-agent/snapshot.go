package main

import (
	"context"
	"fmt"
	"strings"
)

// ──────────────────────────── Host snapshot (web-first admin) ────────────────────────────
//
// The control plane (/web) lives OUTSIDE the DMZ and can never call the agent
// inbound. So instead of /web polling the host, the agent PUSHES a small read-only
// snapshot (host health + every VM's live power state) to /web on each outbound
// check-in. /web stores it so its desktop list / health show LIVE state without any
// inbound reach. This is the read half of the web-first model; actions ride the job
// queue (the write half).
//
// Gathered with ONE powershell spawn. In cluster mode the VM list fans out across
// the up nodes (a VM can live on / live-migrate to any node) via a single
// Get-VM -ComputerName — never a per-node loop in our code. Health is the agent's
// own node (per-host by nature).

type hostSnapshot struct {
	Hostname    string       `json:"hostname"`
	CpuPercent  float64      `json:"cpuPercent"`
	TotalMemMB  int64        `json:"totalMemMB"`
	FreeMemMB   int64        `json:"freeMemMB"`
	TotalDiskGB int64        `json:"totalDiskGB"`
	FreeDiskGB  int64        `json:"freeDiskGB"`
	Nodes       []nodeInfo   `json:"nodes"` // every cluster node + up/down state (self-discovered)
	Vms         []snapshotVm `json:"vms"`
	Volumes     []volumeInfo `json:"volumes"` // storage the clones live on — CSVs (cluster) or fixed volumes (standalone)

	// VmsPartial is set when the per-node VM fan-out did NOT complete for every UP
	// node — a node blew SnapshotVmBudgetSecs, was unreachable, or its child job
	// failed. This is the ONE flag that keeps a partial gather from being read as
	// ground truth: Get-ClusterNode still reports such a node 'Up', so the control
	// plane's "all nodes up" check CANNOT detect it, and every VM on that node would
	// look vanished — mass-retiring live desktops. Fail LOUD, never silently short.
	VmsPartial bool `json:"vmsPartial"`
	// VmNodes lists the nodes whose VM gather actually COMPLETED. Diagnostic companion
	// to VmsPartial: it names WHICH node went missing instead of just "some did".
	VmNodes []string `json:"vmNodes"`
}

type nodeInfo struct {
	Name  string `json:"name"`
	State string `json:"state"` // Up | Down | Paused | Joining | ...
	// Per-node health. Pointers so an unreachable node reports null (not a
	// misleading 0). Gathered via the same WinRM fan-out as the VM inventory.
	CpuPercent  *float64 `json:"cpuPercent"`
	TotalMemMB  *int64   `json:"totalMemMB"`
	FreeMemMB   *int64   `json:"freeMemMB"`
	TotalDiskGB *int64   `json:"totalDiskGB"` // node's system (C:) disk
	FreeDiskGB  *int64   `json:"freeDiskGB"`
}

type snapshotVm struct {
	VmId  string `json:"vmId"`
	Name  string `json:"name"`
	State string `json:"state"` // Running | Off | Saved | Paused | ...
	Node  string `json:"node"`  // the cluster node currently hosting it
	// Enriched fields — all CHEAP/eager config props on the Get-VM object, plus
	// IpAddress from one bulk Get-VMNetworkAdapter per node. We deliberately do NOT
	// project the live/dynamic props (Status, Heartbeat, Uptime, CPUUsage, Memory
	// Assigned/Demand): each triggers a lazy per-VM Msvm_SummaryInformation WMI hit,
	// which across a whole cluster blew the 30s snapshot budget.
	IpAddress      *string `json:"ipAddress"`      // first non-link-local IPv4 (guest IS)
	MemStartupMB   int64   `json:"memStartupMB"`   // CONFIGURED startup RAM (static spec; shown even when off)
	ProcessorCount int     `json:"processorCount"` // configured vCPUs (static spec)
	Generation     int     `json:"generation"`
	Version        string  `json:"version"`
	CreationTime   *string `json:"creationTime"` // ISO 8601
	// Os is the guest OS name (e.g. "Windows 11 Enterprise", "Ubuntu 22.04.3 LTS")
	// read HOST-SIDE from the Integration Services KVP exchange — no connecting into
	// the guest. Unlike the skipped dynamic props above, it's ONE bulk WMI enum per
	// node (osMapPreamble), not a per-VM lazy hit. nil when unknown: an Off VM, or a
	// guest without IS/the KVP daemon (some Linux images), publishes no OSName. Lets
	// the control plane tell Windows from Linux so it never RDPs a Linux desktop.
	Os *string `json:"os"`
}

// volumeInfo is one storage volume's capacity. In cluster mode these are the CSVs
// (the ONLY free-space number that's truthful for clustered VMs — Get-Volume lies
// about CSV space); standalone they're the fixed local volumes. Feeds the Cluster
// view's capacity bars AND (next) the reconciler's free-space placement guard.
type volumeInfo struct {
	Name    string  `json:"name"`    // CSV name (e.g. "Volume1") or drive (e.g. "D:")
	Path    string  `json:"path"`    // friendly mount path (e.g. C:\ClusterStorage\Volume1)
	FreeGB  float64 `json:"freeGB"`
	SizeGB  float64 `json:"sizeGB"`
	PctFree float64 `json:"pctFree"`
}

// vmProjection turns each Get-VM object into the enriched snapshotVm shape. Every
// field except ipAddress is already on the VM object (no extra cmdlet call);
// $ipMap (built by ipMapPreamble) supplies the guest IP. Shared by all three
// enumeration sites so the shape can never drift between them.
const vmProjection = "[PSCustomObject]@{ vmId = $_.Id.ToString(); name = $_.Name; state = $_.State.ToString(); node = $env:COMPUTERNAME; ipAddress = $ipMap[$_.Id.ToString()]; memStartupMB = [int64][math]::Round($_.MemoryStartup/1MB); processorCount = [int]$_.ProcessorCount; generation = [int]$_.Generation; version = \"$($_.Version)\"; creationTime = $(if ($_.CreationTime) { $_.CreationTime.ToString('o') } else { $null }); os = $osMap[$_.Id.ToString().ToLower()] }"

// ipMapPreamble builds $ipMap (VMId -> first non-link-local IPv4) with ONE
// Get-VMNetworkAdapter call, so enrichment is not per-VM N+1. It MUST run wherever
// the VMs are enumerated — locally in standalone mode, and INSIDE the per-node
// Invoke-Command in cluster mode, since a VM's adapters are only readable on the
// node that owns it.
const ipMapPreamble = `$ipMap = @{}
foreach ($na in @(Get-VMNetworkAdapter -VMName * -ErrorAction SilentlyContinue)) {
  $k = $na.VMId.ToString()
  if (-not $ipMap.ContainsKey($k)) {
    $ip = @($na.IPAddresses | Where-Object { $_ -match '^\d{1,3}(\.\d{1,3}){3}$' -and $_ -notmatch '^169\.254\.' })[0]
    if ($ip) { $ipMap[$k] = $ip }
  }
}`

// ipMapPreambleScoped is the TARGETED-refresh version: it builds $ipMap only for
// the VMs in $ids (the refresh_state set) instead of every VM on the node. A full
// Get-VMNetworkAdapter -VMName * takes ~30s on a busy cluster and blew the 30s
// refresh_state budget; scoping it to a handful keeps that refresh ~1s. Requires
// $ids to be defined first (the caller prepends it).
const ipMapPreambleScoped = `$ipMap = @{}
foreach ($na in @(Get-VM | Where-Object { $ids -contains $_.Id.ToString() } | Get-VMNetworkAdapter -ErrorAction SilentlyContinue)) {
  $k = $na.VMId.ToString()
  if (-not $ipMap.ContainsKey($k)) {
    $ip = @($na.IPAddresses | Where-Object { $_ -match '^\d{1,3}(\.\d{1,3}){3}$' -and $_ -notmatch '^169\.254\.' })[0]
    if ($ip) { $ipMap[$k] = $ip }
  }
}`

// osMapPreamble USED to build $osMap (VMId -> guest OS name) from the Integration Services
// KVP exchange (a bulk Msvm_KvpExchangeComponent WMI enum + XML parse per node). That enum
// scaled with VM count and added seconds to every gather for low value — so it's REMOVED and
// reduced to an EMPTY map. vmProjection's `os` lookup still resolves (always null now), so
// nothing downstream breaks; the control plane just no longer learns guest OS from the
// snapshot. NOTE: this drops host-side Windows-vs-Linux detection — restore the enum here if
// a mixed-OS estate ever needs the "never RDP a Linux desktop" guard back. Kept as a named
// const so all three enumeration sites stay identical.
const osMapPreamble = `$osMap = @{}`

// gatherSnapshot reads host health + the live power state of every VM. Best-effort
// by the caller — a failure here must NOT block the check-in (jobs still flow).
func (a *agent) gatherSnapshot(ctx context.Context) (*hostSnapshot, error) {
	// VM list + node list. Standalone: this host is the only "node". Volumes are the
	// FIXED local volumes with a drive letter (pctFree via a $() subexpression so the
	// if/else is a valid hashtable value; guard divide-by-zero).
	vmGather := `$clusterNodes = @([PSCustomObject]@{ name = $env:COMPUTERNAME; state = 'Up'; cpuPercent = [math]::Round($cpu,1); totalMemMB = [math]::Round($os.TotalVisibleMemorySize/1024); freeMemMB = [math]::Round($os.FreePhysicalMemory/1024); totalDiskGB = [math]::Round($disk.Size/1GB); freeDiskGB = [math]::Round($disk.FreeSpace/1GB) })
` + ipMapPreamble + `
` + osMapPreamble + `
$vms = @(Get-VM | ForEach-Object { ` + vmProjection + ` })
# Standalone: one local Get-VM. It either returns the whole list or the gather throws,
# so the list is never SILENTLY short.
$vmNodes = @($env:COMPUTERNAME)
$vmsPartial = $false
$volumes = @(Get-Volume | Where-Object { $_.DriveType -eq 'Fixed' -and $_.DriveLetter } | ForEach-Object {
  [PSCustomObject]@{ name = ($_.DriveLetter + ':'); path = ($_.DriveLetter + ':\'); freeGB = [math]::Round($_.SizeRemaining/1GB,1); sizeGB = [math]::Round($_.Size/1GB,1); pctFree = $(if ($_.Size -gt 0) { [math]::Round(($_.SizeRemaining/$_.Size)*100,1) } else { 0 }) }
})`
	if a.clusterEnabled {
		clusterArg := ""
		if a.clusterName != "" {
			clusterArg = fmt.Sprintf(" -Cluster '%s'", psEscape(a.clusterName))
		}
		// Query each node INDEPENDENTLY with a per-node timeout. A single fan-out
		// `Get-VM -ComputerName $nodes` lets ONE sick node (broken VMMS, dead DCOM,
		// mid-reboot) fail or 30s-HANG the whole snapshot. Per-node with an 8s budget
		// means a bad node is abandoned and the healthy nodes still report — a partial
		// snapshot is far better than none, and the check-in never stalls on it.
		// Fan out over WinRM (Invoke-Command) instead of WMI/DCOM (Get-VM -ComputerName):
		// Get-VM then runs LOCALLY on each node and streams results back — fast even at
		// 60+ VMs, and no DCOM hang. SilentlyContinue drops an unreachable node (partial
		// snapshot) rather than failing the whole gather. This is the "run it on the node"
		// pattern, so we never install a per-node agent.
		// Volumes in cluster mode = the CSVs. Get-ClusterSharedVolume is the ONLY
		// source that reports CSV free space truthfully (Get-Volume shows ~0/blank for
		// CSVs). This is exactly the number that decides PausedCritical and placement.
		vmGather = fmt.Sprintf(`$rawNodes = @(Get-ClusterNode%[1]s | ForEach-Object { [PSCustomObject]@{ name = $_.Name; state = $_.State.ToString() } })
$nodes = @($rawNodes | Where-Object { $_.state -eq 'Up' } | Select-Object -ExpandProperty name)
# Per-node health via the same WinRM fan-out (runs locally on each node, streams back).
# SilentlyContinue drops an unreachable node → it just reports null health rather than
# failing the whole snapshot. Keyed by node name so we can merge onto the node list.
$health = @{}
if ($nodes.Count -gt 0) {
  Invoke-Command -ComputerName $nodes -ErrorAction SilentlyContinue -ScriptBlock {
    $o = Get-CimInstance Win32_OperatingSystem
    $c = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
    $d = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object -First 1
    [PSCustomObject]@{ name = $env:COMPUTERNAME; cpuPercent = [math]::Round($c,1); totalMemMB = [math]::Round($o.TotalVisibleMemorySize/1024); freeMemMB = [math]::Round($o.FreePhysicalMemory/1024); totalDiskGB = [math]::Round($d.Size/1GB); freeDiskGB = [math]::Round($d.FreeSpace/1GB) }
  } | ForEach-Object { $health[$_.name] = $_ }
}
$clusterNodes = @($rawNodes | ForEach-Object {
  $h = $health[$_.name]
  [PSCustomObject]@{ name = $_.name; state = $_.state
    cpuPercent  = $(if ($h) { $h.cpuPercent }  else { $null })
    totalMemMB  = $(if ($h) { $h.totalMemMB }  else { $null })
    freeMemMB   = $(if ($h) { $h.freeMemMB }   else { $null })
    totalDiskGB = $(if ($h) { $h.totalDiskGB } else { $null })
    freeDiskGB  = $(if ($h) { $h.freeDiskGB }  else { $null }) }
})
# Per-node budget: run the VM/IP fan-out AS A JOB and Wait-Job with a timeout, so a
# slow-but-alive node (Integration Services backed up, big VM count) is ABANDONED with a
# PARTIAL snapshot instead of dragging the whole gather past the ceiling. Receive-Job
# collects every node that finished within the budget; Stop-Job drops the stragglers.
#
# CRITICAL: an abandoned or unreachable node contributes ZERO VMs while Get-ClusterNode
# still reports it 'Up'. So we also report WHICH nodes finished ($vmNodes) and whether
# any are missing ($vmsPartial). Without that flag the control plane reads a short list
# as ground truth and retires every desktop on the missing node. Child-job states are
# captured BEFORE Stop-Job, which rewrites them to 'Stopped'.
$vms = @()
$vmNodes = @()
$vmsPartial = $true
if ($nodes.Count -gt 0) {
  $vmJob = Invoke-Command -ComputerName $nodes -AsJob -ErrorAction SilentlyContinue -ScriptBlock {
` + ipMapPreamble + `
` + osMapPreamble + `
    Get-VM | ForEach-Object { ` + vmProjection + ` }
  }
  if ($vmJob) {
    Wait-Job -Job $vmJob -Timeout %[2]d | Out-Null
    $vms = @(Receive-Job -Job $vmJob -ErrorAction SilentlyContinue)
    $vmNodes = @($vmJob.ChildJobs | Where-Object { $_.State -eq 'Completed' } | ForEach-Object { $_.Location })
    $vmsPartial = ($vmNodes.Count -lt $nodes.Count)
    Stop-Job -Job $vmJob -ErrorAction SilentlyContinue
    Remove-Job -Job $vmJob -Force -ErrorAction SilentlyContinue
  }
}
$volumes = @(Get-ClusterSharedVolume%[1]s | ForEach-Object {
  $i = $_.SharedVolumeInfo
  [PSCustomObject]@{ name = $_.Name; path = $i.FriendlyVolumeName; freeGB = [math]::Round($i.Partition.FreeSpace/1GB,1); sizeGB = [math]::Round($i.Partition.Size/1GB,1); pctFree = [math]::Round($i.Partition.PercentFree,1) }
})`, clusterArg, SnapshotVmBudgetSecs)
	}

	script := fmt.Sprintf(`
$os = Get-CimInstance Win32_OperatingSystem
$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
$disk = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object -First 1
%s
[PSCustomObject]@{
    hostname    = $env:COMPUTERNAME
    cpuPercent  = [math]::Round($cpu, 1)
    totalMemMB  = [math]::Round($os.TotalVisibleMemorySize / 1024)
    freeMemMB   = [math]::Round($os.FreePhysicalMemory / 1024)
    totalDiskGB = [math]::Round($disk.Size / 1GB)
    freeDiskGB  = [math]::Round($disk.FreeSpace / 1GB)
    nodes       = @($clusterNodes)
    vms         = @($vms)
    volumes     = @($volumes)
    vmsPartial  = [bool]$vmsPartial
    vmNodes     = @($vmNodes)
} | ConvertTo-Json -Depth 5 -Compress
`, vmGather)

	snap, err := psQueryTimeout[hostSnapshot](ctx, script, PSSnapshotTimeout)
	if err != nil {
		return nil, err
	}
	// Say it FAILED, loudly, at the source. A partial gather is a broken check-in, not a
	// smaller cluster — the control plane refuses to prune on it, and this line is what
	// tells an operator WHICH node stopped answering.
	if snap.VmsPartial {
		up := 0
		for _, n := range snap.Nodes {
			if strings.EqualFold(n.State, "Up") {
				up++
			}
		}
		logLine("error", "snapshot INCOMPLETE: VM gather did not return for every up node — reporting it as partial (control plane will NOT treat this list as ground truth)", map[string]any{
			"upNodes":       up,
			"nodesReported": len(snap.VmNodes),
			"reportedBy":    strings.Join(snap.VmNodes, ","),
			"vmCount":       len(snap.Vms),
			"budgetSecs":    SnapshotVmBudgetSecs,
		})
	}
	return &snap, nil
}

// gatherVmStates reports the current state of a SPECIFIC set of VM GUIDs (a refresh_state
// job, run right after an action touched them). Same {vmId,name,state,node} shape as the
// full snapshot's vms so the control plane can patch it straight in — just scoped to a
// handful, so it's ~1s instead of the ~10s cluster-wide sweep. Only VMs that still exist
// are returned; a gone GUID is simply absent. ONE powershell spawn; cluster mode fans out
// across the up nodes via a single Invoke-Command, never a per-node loop in our code.
func (a *agent) gatherVmStates(ctx context.Context, vmIds []string) ([]snapshotVm, error) {
	if len(vmIds) == 0 {
		return nil, nil
	}
	quoted := make([]string, 0, len(vmIds))
	for _, id := range vmIds {
		quoted = append(quoted, "'"+psEscape(id)+"'")
	}
	idLine := "$ids = @(" + strings.Join(quoted, ",") + ")"
	const proj = ipMapPreambleScoped + `
` + osMapPreamble + `
Get-VM | Where-Object { $ids -contains $_.Id.ToString() } | ForEach-Object { ` + vmProjection + ` }`

	var script string
	if a.clusterEnabled {
		clusterArg := ""
		if a.clusterName != "" {
			clusterArg = fmt.Sprintf(" -Cluster '%s'", psEscape(a.clusterName))
		}
		script = fmt.Sprintf(`$nodes = @(Get-ClusterNode%[1]s | Where-Object { $_.State -eq 'Up' } | Select-Object -ExpandProperty Name)
$vms = @()
if ($nodes.Count -gt 0) {
  $vms = @(Invoke-Command -ComputerName $nodes -ErrorAction SilentlyContinue -ScriptBlock {
%[2]s
%[3]s
  })
}
$vms | ConvertTo-Json -Depth 4 -Compress
`, clusterArg, idLine, proj)
	} else {
		script = fmt.Sprintf("%s\n%s | ConvertTo-Json -Depth 4 -Compress\n", idLine, proj)
	}

	return psQueryListTimeout[snapshotVm](ctx, script, PSRefreshStateTimeout)
}
