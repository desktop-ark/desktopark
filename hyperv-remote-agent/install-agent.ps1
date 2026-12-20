# ============================================================================
# install-agent.ps1 - install the Go hyperv-remote-agent as a Windows Service.
#
# Run ELEVATED on the Hyper-V host (e.g. HV-NODE01). Idempotent: re-running stops +
# reconfigures the existing service.
#
# The service account MUST have, on this host:
#   - local Administrators (Hyper-V cmdlets) OR the "Hyper-V Administrators" group
#   - "Log on as a service" right
#   - for offline domain-join: "Create Computer Objects" on the target OU + DC line of sight
#
# Env vars are written to the service's own Environment key (REG_MULTI_SZ) so they
# are NOT visible machine-wide. The API key is a secret - pass it via -ApiKey at
# install time; it is never echoed back. (Fail loud, don't hardcode.)
#
# Example:
#   .\install-agent.ps1 -ApiKey (Read-Host 'API key' -AsSecureString) `
#     -VhdBasePath 'C:\ClusterStorage\Volume1\VMs\Disks' `
#     -TemplateBasePath 'C:\ClusterStorage\Volume1\VMs\Templates' `
#     -DefaultSwitch 'HV-SWITCH' -Bind 0.0.0.0 -Port 5500 `
#     -TlsCert 'C:\agent\agent.crt' -TlsKey 'C:\agent\agent.key' `
#     -ClusterEnabled -RunAsAccount 'CORP\svc-vdi-agent'
# ============================================================================
[CmdletBinding()]
param(
  [string]$ServiceName = 'HyperVRemoteAgent',
  [string]$ExePath     = (Join-Path $PSScriptRoot 'hyperv-remote-agent.exe'),

  [Parameter(Mandatory)] [securestring]$ApiKey,
  [Parameter(Mandatory)] [string]$VhdBasePath,
  [Parameter(Mandatory)] [string]$TemplateBasePath,
  [Parameter(Mandatory)] [string]$DefaultSwitch,

  [string]$Bind = '127.0.0.1',
  [int]   $Port = 5500,

  # TLS - required for any non-loopback bind (the agent refuses to start otherwise).
  [string]$TlsCert = '',
  [string]$TlsKey  = '',

  [switch]$ClusterEnabled,
  [string]$ClusterName = '',

  # Service Bus wake doorbell (optional) - near-instant job pickup instead of the
  # poll loop. The queue name is derived from this host's cluster id, so the SAME
  # value works on every cluster's installer. Needs Manage rights (agent auto-
  # creates its own queue). Omit to run poll-only.
  [string]$ServiceBusConn = '',

  # Run-as service account. Omit to use LocalSystem (works for local Hyper-V, but
  # CANNOT do offline domain-join - djoin needs a domain identity with OU rights).
  [string]$RunAsAccount = '',
  [securestring]$RunAsPassword
)

$ErrorActionPreference = 'Stop'
if (-not [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()
    ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this elevated (Administrator).'
}
if (-not (Test-Path -LiteralPath $ExePath)) { throw "Agent exe not found: $ExePath  (run .\build.ps1 first)" }

# Decode the secret only into the local var that builds the Environment block.
$apiKeyPlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR(
  [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ApiKey))

# -- Stop + remove any existing service (idempotent) --
$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "Stopping existing service '$ServiceName'..." -ForegroundColor Yellow
  if ($existing.Status -ne 'Stopped') { Stop-Service -Name $ServiceName -Force }
  sc.exe delete $ServiceName | Out-Null
  Start-Sleep -Seconds 2
}

# -- Create the service --
Write-Host "Creating service '$ServiceName' -> $ExePath" -ForegroundColor Cyan
$scArgs = @('create', $ServiceName, "binPath=", "`"$ExePath`"", 'start=', 'auto', 'DisplayName=', 'DesktopArk Hyper-V Remote Agent')
if ($RunAsAccount) {
  if (-not $RunAsPassword) { throw '-RunAsPassword is required when -RunAsAccount is set.' }
  $pwPlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($RunAsPassword))
  $scArgs += @('obj=', $RunAsAccount, 'password=', $pwPlain)
}
& sc.exe @scArgs | Out-Null
if ($LASTEXITCODE -ne 0) { throw "sc.exe create failed ($LASTEXITCODE)" }

# Restart on failure (1s, 5s, then every 60s); reset count daily.
& sc.exe failure $ServiceName reset= 86400 actions= restart/1000/restart/5000/restart/60000 | Out-Null

# -- Per-service environment (REG_MULTI_SZ) - secrets stay scoped to the service --
$envLines = @(
  "AGENT_API_KEY=$apiKeyPlain",
  "AGENT_VHD_BASE_PATH=$VhdBasePath",
  "AGENT_TEMPLATE_BASE_PATH=$TemplateBasePath",
  "AGENT_DEFAULT_SWITCH=$DefaultSwitch",
  "AGENT_BIND=$Bind",
  "AGENT_PORT=$Port"
)
if ($TlsCert)        { $envLines += "AGENT_TLS_CERT=$TlsCert" }
if ($TlsKey)         { $envLines += "AGENT_TLS_KEY=$TlsKey" }
if ($ClusterEnabled) { $envLines += 'AGENT_CLUSTER_ENABLED=true' }
if ($ClusterName)    { $envLines += "AGENT_CLUSTER_NAME=$ClusterName" }
if ($ServiceBusConn) { $envLines += "AGENT_SB_CONN=$ServiceBusConn" }

$svcKey = "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName"
New-ItemProperty -Path $svcKey -Name 'Environment' -PropertyType MultiString -Value $envLines -Force | Out-Null
Write-Host "  wrote $($envLines.Count) env vars to the service (API key not echoed)" -ForegroundColor Gray

# -- Firewall: only open the port when the agent is network-reachable --
$loopback = $Bind -in @('127.0.0.1', '::1', 'localhost')
$ruleName = "DesktopArk Hyper-V Remote Agent ($Port)"
Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if (-not $loopback) {
  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow `
    -Protocol TCP -LocalPort $Port -Profile Domain | Out-Null
  Write-Host "  firewall: opened TCP $Port (Domain profile)" -ForegroundColor Gray
  if (-not $TlsCert) { Write-Warning 'Non-loopback bind WITHOUT TLS - the agent will refuse to start unless AGENT_ALLOW_INSECURE=true.' }
} else {
  Write-Host '  firewall: loopback bind, no rule needed' -ForegroundColor Gray
}

Start-Service -Name $ServiceName
Write-Host "Service '$ServiceName' installed + started. Verify:  Invoke-RestMethod http://${Bind}:${Port}/api/health -Headers @{'X-Api-Key'='...'}" -ForegroundColor Green
