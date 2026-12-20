<#
  New-VdiDesktop.ps1 - manual end-to-end VDI clone test, orchestrated FROM YOUR VDI.

  What it does (the exact flow the Go agent will run):
    [1] djoin /provision        -> LOCAL on your VDI (real domain-admin token, no double-hop)
    [2] clone + offline rename + inject join + make/start VM -> on the host via Invoke-Command
        (none of step 2 touches the DC, so Invoke-Command is safe)

  Run from your admin VDI (NOT the Hyper-V host), elevated, as a domain account that has
  "Create Computer Objects" on the target OU.

  Usage:
    powershell -ExecutionPolicy Bypass -File .\New-VdiDesktop.ps1 `
      -Domain CORP.EXAMPLE.COM -CompOU 'OU=Desktops,DC=corp,DC=example,DC=com' `
      -HvHost HV-NODE01 -Golden 'C:\ClusterStorage\Volume1\golden\GOLDEN.vhdx' `
      -Root 'C:\ClusterStorage\Volume1\vdi' [-DesktopName ZZTEST-02] [-Vlan 100]

  Re-running is safe: the host side self-cleans prior debris and /provision uses /reuse.

  NOTE: every reg/djoin call goes through Native{} which captures stderr as DATA. In a remote
  scriptblock under $ErrorActionPreference='Stop', raw native stderr (e.g. "reg unload" of a
  hive that isn't loaded) becomes a TERMINATING error - capturing it prevents that.
#>
[CmdletBinding()]
param(
  [string]$DesktopName = 'ZZTEST-01',
  [Parameter(Mandatory)][string]$Domain,
  [Parameter(Mandatory)][string]$CompOU,
  [Parameter(Mandatory)][string]$HvHost,
  [Parameter(Mandatory)][string]$Golden,
  [Parameter(Mandatory)][string]$Root,
  [string]$Switch      = 'HV-SWITCH',
  [int]   $Vlan        = 0,    # 0 = untagged
  [int]   $MemoryMB    = 4096,
  [int]   $CpuCount    = 2
)
$ErrorActionPreference = 'Stop'

# -- [1] provision the computer account + ODJ blob (LOCAL on the VDI) --
$BlobPath = Join-Path $env:TEMP "$DesktopName.odj"
Write-Host "[1] provisioning $DesktopName in $Domain" -ForegroundColor Cyan
Write-Host "    OU = $CompOU"
$pArgs = @('/provision','/domain',$Domain,'/machine',$DesktopName,'/machineou',$CompOU,'/savefile',$BlobPath,'/reuse')
& djoin.exe @pArgs
if ($LASTEXITCODE -ne 0) { throw "djoin /provision failed ($LASTEXITCODE)" }
$blob = [IO.File]::ReadAllBytes($BlobPath)
Write-Host "    ok: provisioned, blob = $($blob.Length) bytes" -ForegroundColor Green

# -- [2] clone + personalize + inject join + start VM (on the HOST) --
Write-Host "[2] cloning on $HvHost ..." -ForegroundColor Cyan
$sb = {
  param($name,$golden,$root,$sw,$vlan,$memMB,$cpu,$blob)
  $ErrorActionPreference = 'Stop'

  # Run a native exe, capturing BOTH streams as data so stray stderr can't terminate
  # the remote scriptblock. -IgnoreError = best-effort (cleanup), don't throw / don't log.
  function Native($label,[scriptblock]$cmd,[switch]$IgnoreError){
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & $cmd 2>&1; $code = $LASTEXITCODE } finally { $ErrorActionPreference = $eap }
    if ($code -ne 0 -and -not $IgnoreError) { throw "[$label] exit=$code :: $out" }
    if (-not $IgnoreError) { Write-Host "    ok: $label" }
  }

  $dir   = Join-Path $root $name
  $child = Join-Path $dir "$name.vhdx"
  $tag   = $name -replace '-',''
  $sys   = "HKLM\ZZSYS_$tag"
  $soft  = "HKLM\ZZSOFT_$tag"

  # idempotent self-clean (debris from a prior failed run) - all best-effort
  $ex = Get-VM -Name $name -ErrorAction SilentlyContinue
  if ($ex) {
    if ($ex.State -ne 'Off') { Stop-VM -VM $ex -Force -TurnOff }
    Remove-VM -VM $ex -Force
  }
  Native 'clean unload SYSTEM'   { reg unload $sys }  -IgnoreError
  Native 'clean unload SOFTWARE' { reg unload $soft } -IgnoreError
  if (Test-Path -LiteralPath $child) {
    Dismount-VHD -Path $child -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $child -Force
  }

  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  New-VHD -Path $child -ParentPath $golden -Differencing | Out-Null
  Write-Host "    ok: New-VHD (differencing clone)"

  Mount-VHD -Path $child
  Write-Host "    ok: Mount-VHD"
  try {
    $vol = Get-VHD -Path $child | Get-Disk | Get-Partition | Get-Volume |
           Where-Object DriveLetter |
           Where-Object { Test-Path ($_.DriveLetter + ':\Windows\System32\config\SYSTEM') } |
           Select-Object -First 1
    if (-not $vol) { throw 'windows volume not found on clone' }
    $dl = [string]$vol.DriveLetter
    Write-Host "    ok: windows volume = ${dl}:"

    Native 'reg load SYSTEM' { reg load $sys ($dl + ':\Windows\System32\config\SYSTEM') }
    try {
      $sel = $sys.Replace('HKLM\','HKLM:\') + '\Select'
      $cur = (Get-ItemProperty -Path $sel -Name Current).Current
      $cs  = ('{0}\ControlSet{1:D3}' -f $sys, $cur)
      Native 'reg ComputerName' { reg add ($cs + '\Control\ComputerName\ComputerName') /v ComputerName /t REG_SZ /d $name /f }
      Native 'reg Hostname'     { reg add ($cs + '\Services\Tcpip\Parameters') /v Hostname /t REG_SZ /d $name /f }
      Native 'reg NV Hostname'  { reg add ($cs + '\Services\Tcpip\Parameters') /v 'NV Hostname' /t REG_SZ /d $name /f }
    } finally {
      [gc]::Collect(); [gc]::WaitForPendingFinalizers()
      Native 'unload SYSTEM' { reg unload $sys } -IgnoreError
    }

    Native 'reg load SOFTWARE' { reg load $soft ($dl + ':\Windows\System32\config\SOFTWARE') }
    try {
      $wu = $soft + '\Microsoft\Windows\CurrentVersion\WindowsUpdate'
      Native 'clear SusClientId'  { reg delete $wu /v SusClientId /f }           -IgnoreError
      Native 'clear SusClientVal' { reg delete $wu /v SusClientIDValidation /f } -IgnoreError
    } finally {
      [gc]::Collect(); [gc]::WaitForPendingFinalizers()
      Native 'unload SOFTWARE' { reg unload $soft } -IgnoreError
    }

    # inject the offline domain join (blob from /provision on the VDI)
    $bf = Join-Path $dir 'odj.txt'
    [IO.File]::WriteAllBytes($bf, $blob)
    Write-Host "    ok: blob written ($($blob.Length) bytes)"
    Native 'djoin requestODJ' { djoin /requestODJ /loadfile $bf /windowspath ($dl + ':\Windows') }
    Remove-Item -LiteralPath $bf -Force -ErrorAction SilentlyContinue
  } finally {
    Dismount-VHD -Path $child -ErrorAction SilentlyContinue
  }

  $vm = New-VM -Name $name -MemoryStartupBytes ($memMB * 1MB) -Generation 2 -VHDPath $child -SwitchName $sw
  Set-VM -VM $vm -ProcessorCount $cpu -AutomaticStartAction Nothing
  Set-VMFirmware -VM $vm -FirstBootDevice (Get-VMHardDiskDrive -VM $vm)
  if ($vlan -gt 0) { Set-VMNetworkAdapterVlan -VM $vm -Access -VlanId $vlan }
  Start-VM -VM $vm
  [PSCustomObject]@{ Id = $vm.Id.ToString(); Name = $vm.Name; State = "$($vm.State)" }
}
$result = Invoke-Command -ComputerName $HvHost -ScriptBlock $sb -ArgumentList @($DesktopName,$Golden,$Root,$Switch,$Vlan,$MemoryMB,$CpuCount,$blob)
Write-Host "[done] VM created + started:" -ForegroundColor Green
$result | Format-List
