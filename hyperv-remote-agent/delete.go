package main

import (
	"context"
	"fmt"
)

// ──────────────────────────── Hard delete (resource reclaim) ────────────────────────────
//
// A pooled VDI desktop is a differencing clone off a read-only golden. It holds NO
// unique user data — the profile lives in FSLogix and files on shared drives — so
// deleting it must FULLY reclaim resources: Stop-VM, Remove-VM, delete the child
// VHD(s), and remove the AD computer account. The "recoverable record" your policy
// wants is a cheap audit row in the control-plane DB (who/what/when), NOT the bytes.
//
// SAFETY: only the VM's ATTACHED disk paths are removed (the differencing children
// or full copies). The golden is referenced as a ParentPath, never an attached path,
// so it is never touched. hardDeleteVm is the SHARED engine for both the admin DELETE
// handler and the pool worker's recycle job.

// psDeleteResult is what the delete PS block returns for logging/audit.
type psDeleteResult struct {
	Name      string `json:"name"`
	DiskCount int    `json:"diskCount"`
	// Unclustered = how many stale cluster groups (roles) this delete removed by VmID.
	// >0 on a normal clustered-VM delete; also >0 when it reaps a "Failed" ORPHAN role
	// whose VM was already gone. UnclusterErr surfaces a cluster hiccup WITHOUT blocking
	// the VM/disk reclaim (we log it rather than swallowing it silently).
	Unclustered  int    `json:"unclustered"`
	UnclusterErr string `json:"unclusterErr"`
}

// hardDeleteVm stops + removes a VM, deletes its attached disks, and (best-effort)
// removes its AD computer account. Returns the VM name and number of disks removed.
func (a *agent) hardDeleteVm(ctx context.Context, vmId string) (string, int, error) {
	g := psEscape(vmId)

	// Cluster-aware VM locate. A VM can live on ANY up node (and live-migrate), so
	// in cluster mode we fan a single Get-VM across the up nodes to find its owner;
	// $cn then pins the owning node for the re-fetch loops. This matters because the
	// "not found → success" branch below would otherwise FALSELY report success for
	// a VM that's simply on another node. CSV disk paths (C:\ClusterStorage\...) are
	// reachable from any node, so disk removal stays local. Mirrors ensureRunningScript.
	// Cluster-role removal + VM locate differ by deploy mode:
	//   • Off-node (remoteExec): FC cmdlets don't work in the WinRM remote runspace (a
	//     Remove-ClusterGroup there throws the ClusterGroup→String cast + leaves a ghost
	//     role). So remove the role FIRST from the AGENT HOST via -Cluster (capturing the
	//     owner node), then ship the VM+disk teardown to that OWNER node — a single hop that
	//     locates the VM LOCALLY (the old seed-side Get-VM fan-out was a second hop that only
	//     found VMs on the seed). remoteExec implies clusterEnabled (validated at startup).
	//   • On-node cluster: run both in the LOCAL runspace as before — fan-out locate + inline
	//     role removal (still runs UNCONDITIONALLY, by VmID, so a "Failed" orphan group is
	//     reaped even when the VM is already gone).
	//   • Standalone: local locate, no clustering.
	var locate, unclusterBlock, targetNode string
	var role psClusterRoleResult
	switch {
	case a.remoteExec:
		role = a.removeClusterRole(ctx, vmId)
		targetNode = role.OwnerNode
		if targetNode == "" {
			// Role already gone/not found → ship the teardown to any Up node (the disk lives on
			// shared CSV, reachable from all of them). Dynamic — no dependency on one seed node.
			if n, err := a.resolveWriteNode(ctx); err == nil {
				targetNode = n
			}
		}
		locate = fmt.Sprintf("$vmId = '%s'\n$vm = Get-VM -Id $vmId -ErrorAction SilentlyContinue", g)
	case a.clusterEnabled:
		clusterArg := ""
		if a.clusterName != "" {
			clusterArg = fmt.Sprintf(" -Cluster '%s'", psEscape(a.clusterName))
		}
		locate = fmt.Sprintf("$vmId = '%s'\n$nodes = @(Get-ClusterNode%s | Where-Object { $_.State -eq 'Up' } | Select-Object -ExpandProperty Name)\n$vm = Get-VM -ComputerName $nodes -Id $vmId -ErrorAction SilentlyContinue | Select-Object -First 1", g, clusterArg)
		// Cast fix: pass the ClusterGroup OBJECT (-InputObject), never $cr.OwnerGroup as a
		// -Name string — .OwnerGroup is a ClusterGroup object and -Name can't cast it.
		unclusterBlock = `try {
    $cres = @(Get-ClusterResource -ErrorAction Stop | Where-Object { $_.ResourceType -eq 'Virtual Machine' -and ((Get-ClusterParameter -InputObject $_ -Name VmID -ErrorAction SilentlyContinue).Value -eq $vmId) })
    foreach ($cr in $cres) {
        Remove-ClusterGroup -InputObject $cr.OwnerGroup -RemoveResources -Force -ErrorAction Stop
        $unclustered++
    }
} catch { $unclusterErr = "$($_.Exception.Message)" }
`
	default:
		locate = fmt.Sprintf("$vmId = '%s'\n$vm = Get-VM -Id $vmId -ErrorAction SilentlyContinue", g)
	}

	script := fmt.Sprintf(`
%s
$unclustered = 0
$unclusterErr = ''
%s
if (-not $vm) {
    # VM already gone → the deletion goal for the VM is met. We STILL ran the uncluster
    # pass above (by VmID), so any orphaned/Failed role for it is reaped. Return SUCCESS
    # so a retry / stale row cleans up idempotently instead of failing forever.
    [PSCustomObject]@{ name = ''; diskCount = 0; unclustered = $unclustered; unclusterErr = $unclusterErr } | ConvertTo-Json -Compress
} else {
    $cn = $vm.ComputerName
    $nm = $vm.Name
    $vhds = @($vm | Get-VMHardDiskDrive | Select-Object -ExpandProperty Path)

    # Deleting → hard turn-off is fine. Stop-VM -TurnOff returns BEFORE the state
    # machine settles, so WAIT for 'Off' — calling Remove-VM mid-transition is what
    # raises "the operation cannot be performed while the object is in its current
    # state". Bounded wait so a wedged VM can't hang the worker forever.
    if ($vm.State -ne 'Off') { Stop-VM -VM $vm -Force -TurnOff -ErrorAction SilentlyContinue }
    $deadline = (Get-Date).AddSeconds(30)
    while ($vm -and $vm.State -ne 'Off' -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $vm = Get-VM -ComputerName $cn -Id $vmId -ErrorAction SilentlyContinue
    }

    # Remove the VM definition. Retry transient state rejections (a just-settled VM
    # or a concurrent host op — backup/checkpoint merge — can still reject the first
    # call). If the VM has already vanished on re-fetch, treat that as removed.
    $vmGone = $false
    for ($i = 0; $i -lt 5 -and -not $vmGone; $i++) {
        if (-not $vm) { $vmGone = $true; break }
        try { Remove-VM -VM $vm -Force -ErrorAction Stop; $vmGone = $true }
        catch {
            if ($i -eq 4) { throw }
            Start-Sleep -Seconds 2
            $vm = Get-VM -ComputerName $cn -Id $vmId -ErrorAction SilentlyContinue
        }
    }

    # Delete its attached child disks (the golden, an unattached ParentPath, is never
    # in this list and is left untouched). CSV paths are reachable from this node.
    $removed = 0
    foreach ($vhd in $vhds) {
        if (Test-Path -LiteralPath $vhd) {
            Remove-Item -LiteralPath $vhd -Force
            $removed++
        }
    }

    [PSCustomObject]@{ name = $nm; diskCount = $removed; unclustered = $unclustered; unclusterErr = $unclusterErr } | ConvertTo-Json -Compress
}
`, locate, unclusterBlock)

	// Off-node deploy: ship the VM+disk teardown to the OWNER node (resolved above from the
	// agent-host cluster query, falling back to the seed). Remove-Item deletes the child VHD
	// on the CSV, and the VM is located LOCALLY on the owner — no second-hop fan-out. The
	// cluster ROLE was already removed on the agent host (removeClusterRole), so this shipped
	// script only touches node-local Hyper-V + storage.
	if a.remoteExec {
		script = a.wrapRemote(targetNode, script)
	}

	res, err := psMutate[psDeleteResult](ctx, script)
	if err != nil {
		return "", 0, err
	}
	// Off-node: role removal ran on the agent host, so fold its outcome into the result the
	// logging below reports (the teardown script's own uncluster fields stay 0/"").
	if a.remoteExec {
		res.Unclustered = role.Unclustered
		res.UnclusterErr = role.UnclusterErr
	}

	// Surface cluster-role reaping, never swallow it. UnclusterErr means the group
	// removal hit a snag (we still reclaimed the VM); log it LOUD so an accumulating
	// orphan-role problem is visible instead of silent.
	if res.UnclusterErr != "" {
		logLine("warn", "[API CALL] hardDeleteVm: cluster role removal error (VM still reclaimed)", map[string]any{"vmId": vmId, "unclustered": res.Unclustered, "error": res.UnclusterErr})
	} else if res.Unclustered > 0 {
		logLine("info", "hardDeleteVm: removed cluster role(s)", map[string]any{"vmId": vmId, "unclustered": res.Unclustered})
	}

	// Best-effort AD computer-account removal (no-op unless AGENT_AD_CLEANUP_ENABLED).
	a.adRemoveComputer(res.Name)

	return res.Name, res.DiskCount, nil
}

// psClusterRoleResult is what removeClusterRole returns: the node the VM's cluster group was
// on (so the caller ships the VM/disk teardown straight there — one hop), how many roles were
// reaped, and any error.
type psClusterRoleResult struct {
	OwnerNode    string `json:"ownerNode"`
	Unclustered  int    `json:"unclustered"`
	UnclusterErr string `json:"unclusterErr"`
}

// removeClusterRole removes a VM's HA cluster role, run FROM THE AGENT HOST via -Cluster —
// where the FailoverClustering module works (the WinRM remote runspace throws the
// ClusterGroup→String cast and leaves a ghost). Matched by VmID via the cluster resource (NOT
// via Get-VM), so a "Failed" orphan whose VM is already gone is still reaped. Captures the
// owning node BEFORE removal so the caller ships the teardown straight to it. Best-effort: a
// hiccup is returned in UnclusterErr and logged, never blocking the VM/disk reclaim.
func (a *agent) removeClusterRole(ctx context.Context, vmId string) psClusterRoleResult {
	script := fmt.Sprintf(`$vmId = '%s'
$ownerNode = ''
$unclustered = 0
$unclusterErr = ''
try {
    $cres = @(Get-ClusterResource -Cluster '%s' -ErrorAction Stop | Where-Object { $_.ResourceType -eq 'Virtual Machine' -and ((Get-ClusterParameter -InputObject $_ -Name VmID -ErrorAction SilentlyContinue).Value -eq $vmId) })
    foreach ($cr in $cres) {
        if (-not $ownerNode) { $ownerNode = "$($cr.OwnerNode.Name)" }
        Remove-ClusterGroup -InputObject $cr.OwnerGroup -RemoveResources -Force -ErrorAction Stop
        $unclustered++
    }
} catch { $unclusterErr = "$($_.Exception.Message)" }
[PSCustomObject]@{ ownerNode = $ownerNode; unclustered = $unclustered; unclusterErr = $unclusterErr } | ConvertTo-Json -Compress`,
		psEscape(vmId), psEscape(a.clusterName))
	res, err := psMutate[psClusterRoleResult](ctx, script)
	if err != nil {
		return psClusterRoleResult{UnclusterErr: err.Error()}
	}
	return res
}
