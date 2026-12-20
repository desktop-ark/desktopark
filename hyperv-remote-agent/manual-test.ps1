# ============================================================================
# manual-test.ps1 - hand-test EVERY PowerShell operation the Go hyperv-remote-agent runs.
#
# This is the Goal-0 harness: each function below is a faithful copy of the exact
# PS the agent executes (handlers.go / desktops.go), so running these by hand and
# watching the output == proving the agent's commands before we deploy it.
#
# RUNS LOCALLY ON THE HYPER-V HOST (e.g. HV-NODE01) - same as the agent, which shells
# out to powershell.exe on the host. It does NOT use Invoke-Command.
#
# SAFETY: point -Golden at a throwaway read-only golden and -Root at a sandbox
# folder - never a production master. Every mutating
# step is gated behind an explicit function call - nothing runs on dot-source.
#
# Usage (on the host, elevated PowerShell):
#   . .\manual-test.ps1 -Golden <golden.vhdx> -Root <sandbox dir>   # dot-source to load
#   Test-Health                         # read-only host snapshot
#   Test-VmList                         # read-only VM projection
#   Test-CloneDesktop -Name ZZTEST-01   # THE critical path: diff-clone + offline rename + start
#   Test-RdpInfo      -Name ZZTEST-01   # resolve the live DHCP IP
#   Test-Snapshot     -Name ZZTEST-01   # checkpoint round-trip
#   Remove-TestDesktop -Name ZZTEST-01  # clean up (stop + remove VM + delete child disk)
#
# Add -DryRun to any mutating function to PRINT the commands instead of running them.
# ============================================================================

[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Golden,
  [Parameter(Mandatory)][string]$Root,
  [string]$Switch  = 'HV-SWITCH',
  [int]   $Vlan    = 0,      # 0 = untagged
  [int]   $MemoryMB = 4096,
  [int]   $CpuCount = 2,
  # Optional AD offline-join - leave Domain empty for the workgroup path.
  [string]$Domain    = '',
  [string]$MachineOu = ''
)

$ErrorActionPreference = 'Stop'

function Write-Step($msg) { Write-Host "`n=== $msg ===" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "  [ok] $msg"   -ForegroundColor Green }
function Write-Info($msg) { Write-Host "  $msg"        -ForegroundColor Gray }

# -- Pre-flight: confirm the box is actually a Hyper-V host --------------------
function Test-Prereqs {
  Write-Step "Pre-flight"
  $hv = (Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V).State
  Write-Info "Hyper-V feature: $hv"
  if ($hv -ne 'Enabled') { throw 'Hyper-V is NOT enabled on this box - run these on the actual Hyper-V host.' }
  if (-not (Test-Path -LiteralPath $Golden)) { throw "Golden not found: $Golden" }
  Write-Ok "golden present: $Golden"
  if (-not (Get-VMSwitch -Name $Switch -ErrorAction SilentlyContinue)) {
    Write-Warning "vSwitch '$Switch' not found - clone will fail at New-VM. Fix -Switch."
  } else { Write-Ok "vSwitch present: $Switch" }
  New-Item -ItemType Directory -Path $Root -Force | Out-Null
  Write-Ok "sandbox root: $Root"
}

# -- handlers.go: GET /api/health ---------------------------------------------
function Test-Health {
  Write-Step "Health (handlers.go handleHealth)"
  $os = Get-CimInstance Win32_OperatingSystem
  $cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
  $disk = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object -First 1
  $hyperv = (Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V).State -eq 'Enabled'
  $vmCount = (Get-VM).Count
  [PSCustomObject]@{
    CpuPercent  = [math]::Round($cpu, 1)
    TotalMemMB  = [math]::Round($os.TotalVisibleMemorySize / 1024)
    FreeMemMB   = [math]::Round($os.FreePhysicalMemory / 1024)
    TotalDiskGB = [math]::Round($disk.Size / 1GB)
    FreeDiskGB  = [math]::Round($disk.FreeSpace / 1GB)
    HyperVOn    = $hyperv
    VmCount     = $vmCount
  } | ConvertTo-Json -Depth 5 -Compress | Write-Host
  Write-Ok "health projected"
}

# -- handlers.go: GET /api/vms ------------------------------------------------
function Test-VmList {
  Write-Step "VM list (handlers.go handleListVms)"
  Get-VM | ForEach-Object {
    [PSCustomObject]@{
      Id             = $_.Id.ToString()
      Name           = $_.Name
      State          = [int]$_.State
      ProcessorCount = $_.ProcessorCount
      MemoryStartup  = $_.MemoryStartup
      Uptime         = $_.Uptime.ToString()
      CreationTime   = $_.CreationTime.ToUniversalTime().ToString('o')
    }
  } | Format-Table -AutoSize
  Write-Ok "$((Get-VM).Count) VMs projected"
}

# -- desktops.go: POST /api/desktops - THE critical clone path ----------------
# Faithful copy of the agent's script: idempotent self-clean -> diff-clone ->
# offline reg rename (SYSTEM + SOFTWARE hives) -> optional djoin -> optional VLAN
# -> New-VM Gen2 -> Start-VM. Per-job unique hive mount names (ZZSYS_<tag>).
function Test-CloneDesktop {
  param([Parameter(Mandatory)] [string]$Name, [switch]$DryRun)
  Write-Step "Clone desktop '$Name' (desktops.go handleCreateDesktop)"

  if ($Name -notmatch '^[A-Za-z0-9\-]{1,15}$') { throw 'Name must be 1-15 chars [A-Za-z0-9-] (Windows computer-name rule).' }
  $vhdDir   = Join-Path $Root $Name
  $child    = Join-Path $vhdDir "$Name.vhdx"
  $memBytes = [int64]$MemoryMB * 1MB
  $tag      = $Name -replace '-', ''
  $sysHive  = "HKLM\ZZSYS_$tag"
  $softHive = "HKLM\ZZSOFT_$tag"

  if ($DryRun) {
    Write-Info "New-VHD -Path $child -ParentPath $Golden -Differencing"
    Write-Info "Mount-VHD -> reg load $sysHive (SYSTEM) -> set ComputerName/Hostname -> unload"
    Write-Info "reg load $softHive (SOFTWARE) -> delete SusClientId -> unload"
    if ($Domain)   { Write-Info "djoin /provision /domain $Domain /machine $Name + /requestODJ (offline)" }
    if ($Vlan -gt 0) { Write-Info "Set-VMNetworkAdapterVlan -Access -VlanId $Vlan" }
    Write-Info "New-VM Gen2 $Name ($MemoryMB MB / $CpuCount vCPU) on $Switch -> Start-VM"
    return
  }

  # -- idempotent self-clean (converge after a prior failed run) --
  $existing = Get-VM -Name $Name -ErrorAction SilentlyContinue
  if ($existing) {
    if ($existing.State -ne 'Off') { Stop-VM -VM $existing -Force -TurnOff -ErrorAction SilentlyContinue }
    Remove-VM -VM $existing -Force -ErrorAction SilentlyContinue
  }
  reg unload $sysHive  2>$null | Out-Null
  reg unload $softHive 2>$null | Out-Null
  if (Test-Path -LiteralPath $child) {
    Dismount-VHD -Path $child -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $child -Force -ErrorAction SilentlyContinue
  }

  New-Item -ItemType Directory -Path $vhdDir -Force | Out-Null
  New-VHD -Path $child -ParentPath $Golden -Differencing | Out-Null
  Write-Ok "differencing clone created: $child"

  Mount-VHD -Path $child -ErrorAction Stop
  try {
    $vol = Get-VHD -Path $child | Get-Disk | Get-Partition | Get-Volume |
      Where-Object DriveLetter |
      Where-Object { Test-Path ($_.DriveLetter + ':\Windows\System32\config\SYSTEM') } |
      Select-Object -First 1
    if (-not $vol) { throw 'Could not find the Windows volume on the clone disk' }
    $dl = [string]$vol.DriveLetter
    Write-Ok "clone mounted at ${dl}:"

    reg load $sysHive ($dl + ':\Windows\System32\config\SYSTEM') 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to load offline SYSTEM hive' }
    try {
      $cur = (Get-ItemProperty ($sysHive.Replace('HKLM\','HKLM:\') + '\Select') -Name Current).Current
      $cs = ($sysHive + '\ControlSet{0:D3}') -f $cur
      reg add ($cs + '\Control\ComputerName\ComputerName') /v ComputerName /t REG_SZ /d $Name /f 2>$null | Out-Null
      reg add ($cs + '\Services\Tcpip\Parameters') /v Hostname /t REG_SZ /d $Name /f 2>$null | Out-Null
      reg add ($cs + '\Services\Tcpip\Parameters') /v 'NV Hostname' /t REG_SZ /d $Name /f 2>$null | Out-Null
      Write-Ok "offline ComputerName set to $Name"
    } finally {
      [gc]::Collect(); [gc]::WaitForPendingFinalizers()
      reg unload $sysHive 2>$null | Out-Null
    }

    reg load $softHive ($dl + ':\Windows\System32\config\SOFTWARE') 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to load offline SOFTWARE hive' }
    try {
      $wu = $softHive + '\Microsoft\Windows\CurrentVersion\WindowsUpdate'
      reg delete $wu /v SusClientId /f 2>$null | Out-Null
      reg delete $wu /v SusClientIDValidation /f 2>$null | Out-Null
      Write-Ok "WSUS client id cleared"
    } finally {
      [gc]::Collect(); [gc]::WaitForPendingFinalizers()
      reg unload $softHive 2>$null | Out-Null
    }

    # -- optional offline domain join (djoin) --
    if ($Domain) {
      $blob = Join-Path $vhdDir 'odj.txt'
      $prov = '/provision','/domain',$Domain,'/machine',$Name,'/savefile',$blob,'/reuse'
      if ($MachineOu) { $prov += '/machineou',$MachineOu }
      & djoin $prov 2>$null | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'djoin provision failed (need Create Computer Objects on the OU + line of sight to a DC)' }
      $wp = $dl + ':\Windows'
      & djoin '/requestODJ','/loadfile',$blob,'/windowspath',$wp,'/offline' 2>$null | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'djoin requestODJ failed' }
      Remove-Item -LiteralPath $blob -Force -ErrorAction SilentlyContinue
      Write-Ok "offline-joined to $Domain"
    }
  } finally {
    Dismount-VHD -Path $child -ErrorAction SilentlyContinue
  }

  $vm = New-VM -Name $Name -MemoryStartupBytes $memBytes -Generation 2 -VHDPath $child -SwitchName $Switch
  Set-VM -VM $vm -ProcessorCount $CpuCount -AutomaticStartAction Nothing
  Set-VMFirmware -VM $vm -FirstBootDevice (Get-VMHardDiskDrive -VM $vm)
  if ($Vlan -gt 0) { Set-VMNetworkAdapterVlan -VM $vm -Access -VlanId $Vlan }
  Start-VM -VM $vm
  Write-Ok "VM created + started: $($vm.Id)  (boots already personalized as $Name)"
}

# -- handlers.go: GET /api/vms/{id}/rdp-info (standalone path) -----------------
function Test-RdpInfo {
  param([Parameter(Mandatory)] [string]$Name)
  Write-Step "RDP info for '$Name' (handlers.go rdpInfoScript)"
  $vm = Get-VM -Name $Name
  $ip = ($vm | Get-VMNetworkAdapter | Select-Object -ExpandProperty IPAddresses |
    Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' }) | Select-Object -First 1
  if (-not $ip) { Write-Warning 'no IPv4 yet - guest may still be booting / waiting on DHCP. Re-run in ~30-60s.' }
  else { Write-Ok "live IP: $ip  (RDP 3389)" }
}

# -- handlers.go: snapshot round-trip -----------------------------------------
function Test-Snapshot {
  param([Parameter(Mandatory)] [string]$Name)
  Write-Step "Snapshot round-trip for '$Name' (handlers.go snapshots)"
  $snap = "manual-test-$((Get-Date).ToString('HHmmss'))"
  Checkpoint-VM -Name $Name -SnapshotName $snap
  Write-Ok "checkpoint created: $snap"
  Get-VMSnapshot -VMName $Name | Format-Table Name, CreationTime -AutoSize
  $s = Get-VMSnapshot -VMName $Name | Where-Object Name -eq $snap
  Restore-VMSnapshot -VMSnapshot $s -Confirm:$false
  Write-Ok "reverted to $snap"
  Remove-VMSnapshot -VMSnapshot $s -Confirm:$false
  Write-Ok "snapshot removed"
}

# -- handlers.go: DELETE /api/vms/{id} (cleanup) ------------------------------
function Remove-TestDesktop {
  param([Parameter(Mandatory)] [string]$Name)
  Write-Step "Remove desktop '$Name' (handlers.go handleDeleteVm)"
  $vm = Get-VM -Name $Name -ErrorAction SilentlyContinue
  if ($vm) {
    if ($vm.State -ne 'Off') { Stop-VM -VM $vm -Force -TurnOff }
    $vhds = $vm | Get-VMHardDiskDrive | Select-Object -ExpandProperty Path
    Remove-VM -VM $vm -Force
    foreach ($vhd in $vhds) { if (Test-Path -LiteralPath $vhd) { Remove-Item -LiteralPath $vhd -Force } }
    Write-Ok "VM + child disk removed (golden untouched)"
  } else { Write-Info 'no such VM - nothing to clean' }
  Remove-Item -LiteralPath (Join-Path $Root $Name) -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "Loaded manual-test functions. Start with:  Test-Prereqs; Test-Health; Test-VmList" -ForegroundColor Yellow
Write-Host "Critical path:  Test-CloneDesktop -Name ZZTEST-01 -DryRun   (drop -DryRun to run for real)" -ForegroundColor Yellow
