<#
.SYNOPSIS
    One-time sweep to clean up ORPHANED / DUPLICATE Hyper-V cluster ROLES (the ghosts
    you see in Failover Cluster Manager: "Failed" rows and cluster-appended "NAME (2)" /
    "NAME (3)" duplicates) left behind by incomplete VM deletes.

.DESCRIPTION
    A clustered VDI desktop is TWO objects: the Hyper-V VM, and the cluster ROLE (group)
    that wraps it for HA. Deleting the VM without removing the role leaves an orphan group
    that can't come online -> it shows "Failed". A later clone with the same name then
    collides on the role name -> the cluster mints "NAME (2)".

    This sweep removes ONLY roles that have NO LIVE VM behind them. A cluster role is HA
    metadata, not user data: no VM, no VHD, and no disk bytes are ever touched here. A role
    is fully re-creatable with Add-ClusterVirtualMachineRole, so this is recoverable.

    SAFETY RAILS:
      * DRY-RUN by default. Nothing is removed unless you pass -Apply.
      * Never removes a role that still has a LIVE VM (a running/real desktop is left alone).
      * Only touches roles whose name starts with -Prefix (default ARK-).
      * Never touches roles whose name starts with -ProtectedPrefix (default: none).

.PARAMETER ClusterName
    Target cluster. Omit to use the local cluster (run on a node or a box with the
    FailoverClusters module + WinRM reach to the nodes).

.PARAMETER Prefix
    Only in-scope if the role name starts with one of these (default: ARK-).

.PARAMETER ProtectedPrefix
    Never touch a role whose name starts with one of these (default: none).

.PARAMETER Apply
    Actually remove the orphan roles. Without it the script only REPORTS.

.PARAMETER RenameSurvivors
    Optional second pass: after orphans are gone, rename a live "NAME (N)" role back to
    "NAME" when the base name is now free. Purely cosmetic; skip if unsure.

.EXAMPLE
    # 1) See what WOULD be removed (safe, read-only):
    .\cleanup-orphan-roles.ps1 -ClusterName HV-CLUSTER01

.EXAMPLE
    # 2) Remove the orphans for real:
    .\cleanup-orphan-roles.ps1 -ClusterName HV-CLUSTER01 -Apply

.EXAMPLE
    # 3) Also tidy up the "(2)" names on surviving live desktops:
    .\cleanup-orphan-roles.ps1 -ClusterName HV-CLUSTER01 -Apply -RenameSurvivors
#>
[CmdletBinding()]
param(
    [string]$ClusterName = '',
    [string[]]$Prefix = @('ARK-'),
    [string[]]$ProtectedPrefix = @(),
    [switch]$Apply,
    [switch]$RenameSurvivors
)

$ErrorActionPreference = 'Stop'
Import-Module FailoverClusters -ErrorAction Stop

$clusterArgs = @{}
if ($ClusterName) { $clusterArgs['Cluster'] = $ClusterName }

Write-Host "== Orphan cluster-role sweep ==" -ForegroundColor Cyan
Write-Host ("Cluster        : {0}" -f ($(if ($ClusterName) { $ClusterName } else { '(local)' })))
Write-Host ("In-scope prefix: {0}" -f ($Prefix -join ', '))
Write-Host ("Protected      : {0}" -f ($ProtectedPrefix -join ', '))
Write-Host ("Mode           : {0}" -f ($(if ($Apply) { 'APPLY (will remove)' } else { 'DRY-RUN (report only)' }))) -ForegroundColor $(if ($Apply) { 'Yellow' } else { 'Green' })
Write-Host ""

# Up nodes - used to check whether a role's VM is actually live anywhere in the cluster.
$nodes = @(Get-ClusterNode @clusterArgs | Where-Object { $_.State -eq 'Up' } | Select-Object -ExpandProperty Name)
if ($nodes.Count -eq 0) { throw "No 'Up' cluster nodes found." }

$startsWithAny = {
    param($name, $prefixes)
    foreach ($p in $prefixes) { if ($name -like ($p + '*')) { return $true } }
    return $false
}

# Enumerate every VM role (group), resolve its VM resource -> VmID -> live VM (any node).
$vmGroups = @(Get-ClusterGroup @clusterArgs | Where-Object { $_.GroupType -eq 'VirtualMachine' })
$report = New-Object System.Collections.Generic.List[object]

foreach ($g in $vmGroups) {
    $protected = & $startsWithAny $g.Name $ProtectedPrefix
    $inScope   = & $startsWithAny $g.Name $Prefix

    $res = @(Get-ClusterResource @clusterArgs |
        Where-Object { $_.OwnerGroup -eq $g.Name -and $_.ResourceType -eq 'Virtual Machine' })
    $vmId = $null
    if ($res.Count -gt 0) {
        $vmId = (Get-ClusterParameter -InputObject $res[0] -Name VmID -ErrorAction SilentlyContinue).Value
    }

    $live = $false
    if ($vmId) {
        $live = [bool](Get-VM -ComputerName $nodes -Id $vmId -ErrorAction SilentlyContinue)
    }

    $isDuplicate = $g.Name -match ' \(\d+\)$'   # cluster-appended "NAME (N)"

    $action = 'keep'
    if     ($protected)            { $action = 'skip-protected' }
    elseif (-not $inScope)         { $action = 'skip-out-of-scope' }
    elseif (-not $live)            { $action = 'REMOVE-orphan' }   # no live VM behind it
    elseif ($isDuplicate)          { $action = 'keep-live-duplicate' }

    $report.Add([PSCustomObject]@{
        Name      = $g.Name
        State     = $g.State
        HasVmRes  = ($res.Count -gt 0)
        VmId      = $vmId
        LiveVM    = $live
        Duplicate = $isDuplicate
        Action    = $action
    })
}

$report | Sort-Object Action, Name |
    Format-Table Name, State, LiveVM, Duplicate, Action -AutoSize | Out-String | Write-Host

$toRemove = @($report | Where-Object { $_.Action -eq 'REMOVE-orphan' })
Write-Host ("Orphan roles to remove: {0}" -f $toRemove.Count) -ForegroundColor $(if ($toRemove.Count) { 'Yellow' } else { 'Green' })

if (-not $Apply) {
    Write-Host ""
    Write-Host "DRY-RUN complete. Re-run with -Apply to remove the orphan roles above." -ForegroundColor Green
    return
}

# --- APPLY: remove orphan roles (no live VM) ---
$removed = 0
foreach ($r in $toRemove) {
    try {
        Remove-ClusterGroup @clusterArgs -Name $r.Name -RemoveResources -Force
        $removed++
        Write-Host ("removed orphan role: {0}" -f $r.Name) -ForegroundColor Yellow
    } catch {
        Write-Warning ("failed to remove {0}: {1}" -f $r.Name, $_.Exception.Message)
    }
}
Write-Host ("Removed {0}/{1} orphan roles." -f $removed, $toRemove.Count) -ForegroundColor Cyan

if (-not $RenameSurvivors) { return }

# --- Optional pass 2: rename live "NAME (N)" back to "NAME" when the base is now free ---
$existing = @{}
foreach ($n in (Get-ClusterGroup @clusterArgs | Select-Object -ExpandProperty Name)) { $existing[$n] = $true }

$renamed = 0
foreach ($r in ($report | Where-Object { $_.Action -eq 'keep-live-duplicate' })) {
    $base = ($r.Name -replace ' \(\d+\)$', '')
    if (($base) -and (& $startsWithAny $base $Prefix) -and -not $existing.ContainsKey($base)) {
        try {
            (Get-ClusterGroup @clusterArgs -Name $r.Name).Name = $base
            $existing[$base] = $true
            $renamed++
            Write-Host ("renamed '{0}' -> '{1}'" -f $r.Name, $base) -ForegroundColor Yellow
        } catch {
            Write-Warning ("failed to rename {0}: {1}" -f $r.Name, $_.Exception.Message)
        }
    }
}
Write-Host ("Renamed {0} survivor role(s)." -f $renamed) -ForegroundColor Cyan
