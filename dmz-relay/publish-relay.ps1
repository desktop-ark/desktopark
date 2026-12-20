# ============================================================================
# publish-relay.ps1 - build the DMZ relay and push it to Azure Blob.
#
#   go mod tidy -> build linux/amd64 -> tar -> PUT to blob.   No options.
#
# Replaces the old manual flow (go build + scp), because prod has no SSH: we
# push to blob, the box pulls from blob (install-relay.sh).
#
# Bundled: relay (linux ELF), nginx.conf, desktopark-relay.service.
# Secrets and the TLS cert are generated ON the box - never shipped.
#
# Needs RELAY_BLOB_SAS_URL (container SAS, create+write, including the "?...")
# in dmz-relay\.env, or the shared AGENT_BLOB_SAS_URL in hyperv-remote-agent\.env.
#
#   cd dmz-relay
#   .\publish-relay.ps1
# ============================================================================
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# -- load .env (this dir, then the sibling agent's shared secret) --
foreach ($f in @("$PSScriptRoot\.env", "$PSScriptRoot\..\hyperv-remote-agent\.env")) {
  if (Test-Path -LiteralPath $f) {
    Get-Content -LiteralPath $f | ForEach-Object {
      if ($_ -match '^\s*([^#=][^=]*)=(.*)$') {
        $k = $matches[1].Trim(); $v = $matches[2].Trim().Trim('"').Trim("'")
        if (-not [Environment]::GetEnvironmentVariable($k, 'Process')) { Set-Item "env:$k" $v }
      }
    }
  }
}

$sasUrl = if ($env:RELAY_BLOB_SAS_URL) { $env:RELAY_BLOB_SAS_URL } else { $env:AGENT_BLOB_SAS_URL }
if (-not $sasUrl) { throw 'No SAS URL. Set RELAY_BLOB_SAS_URL in dmz-relay\.env.' }
$q = $sasUrl.IndexOf('?')
if ($q -lt 0) { throw 'SAS URL must include a "?<sas>" query string.' }
$containerUrl = $sasUrl.Substring(0, $q).TrimEnd('/')
$sasQuery     = $sasUrl.Substring($q)

# -- 1. build --
Write-Host '[publish] go mod tidy + cross-compiling relay for linux/amd64...' -ForegroundColor Cyan
go mod tidy
if ($LASTEXITCODE -ne 0) { throw "go mod tidy failed (exit $LASTEXITCODE)" }
$oldOS = $env:GOOS; $oldArch = $env:GOARCH
try {
  $env:GOOS = 'linux'; $env:GOARCH = 'amd64'
  go build -trimpath -ldflags '-s -w' -o relay .
  if ($LASTEXITCODE -ne 0) { throw "go build failed (exit $LASTEXITCODE)" }
} finally { $env:GOOS = $oldOS; $env:GOARCH = $oldArch }

# -- 2. refuse to ship a non-Linux binary (the box would just fail to exec it) --
$fs = [IO.File]::OpenRead("$PSScriptRoot\relay")
$magic = New-Object byte[] 4
[void]$fs.Read($magic, 0, 4); $fs.Close()
if (-not ($magic[0] -eq 0x7F -and $magic[1] -eq 0x45 -and $magic[2] -eq 0x4C -and $magic[3] -eq 0x46)) {
  throw 'REFUSING to upload: ./relay is not a Linux ELF binary.'
}

# -- 3. bundle (NTFS has no exec bit; the box chmods after extract) --
$files = @('relay', 'nginx.conf', 'desktopark-relay.service')
foreach ($n in $files) {
  if (-not (Test-Path -LiteralPath "$PSScriptRoot\$n")) { throw "missing bundle file: $n" }
}
$tgz = "$PSScriptRoot\dmz-relay.tgz"
if (Test-Path -LiteralPath $tgz) { Remove-Item -LiteralPath $tgz -Force }
tar -czf $tgz -C $PSScriptRoot $files
if ($LASTEXITCODE -ne 0) { throw "tar failed (exit $LASTEXITCODE)" }
$sizeMiB = (Get-Item -LiteralPath $tgz).Length / 1MB
if ($sizeMiB -gt 256) { throw "bundle is $([math]::Round($sizeMiB))MiB (> 256MiB single-PUT limit)." }

$ver = (& git rev-parse --short HEAD 2>$null)
if (-not $ver) { $ver = 'dev' }
Write-Host "[publish] version=$ver ($([math]::Round($sizeMiB,1))MiB)" -ForegroundColor Cyan

# -- 4. upload. The URI carries the SAS, so errors report status only. --
function Put-Blob([string]$src, [string]$blob, [string]$ctype) {
  $sha = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash.ToLower()
  try {
    Invoke-RestMethod -Uri "$containerUrl/$blob$sasQuery" -Method Put -InFile $src -ContentType $ctype -Headers @{
      'x-ms-blob-type'    = 'BlockBlob'
      'x-ms-meta-sha256'  = $sha          # install-relay.sh verifies against this
      'x-ms-meta-version' = $ver
    } | Out-Null
  } catch {
    $code = $null; try { $code = $_.Exception.Response.StatusCode.value__ } catch {}
    throw "upload of $blob failed (HTTP $code) - check SAS permissions/expiry"
  }
  Write-Host ("    {0,-38} sha256={1}" -f $blob, $sha) -ForegroundColor Green
}

# latest = what the box pulls; the versioned copy exists only for rollback.
Put-Blob $tgz 'dmz-relay/dmz-relay.tgz'          'application/gzip'
Put-Blob $tgz "dmz-relay/dmz-relay-$ver.tgz"     'application/gzip'
Put-Blob "$PSScriptRoot\install-relay.sh"        'dmz-relay/install-relay.sh'   'text/x-shellscript'
Put-Blob "$PSScriptRoot\uninstall-relay.sh"      'dmz-relay/uninstall-relay.sh' 'text/x-shellscript'

Write-Host ''
Write-Host "[publish] done. version=$ver" -ForegroundColor Green
Write-Host 'On the DMZ box:  cd /opt/desktopark-deploy && sudo bash install-relay.sh' -ForegroundColor Yellow
