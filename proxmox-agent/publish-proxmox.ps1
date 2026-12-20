# ============================================================================
# publish-proxmox.ps1 - push the proxmox-agent Linux binary to Azure Blob (SAS).
#
#   go build (linux/amd64) -> proxmox-agent-linux -> blob (SAS PUT) -> box pulls it
#
# Mirrors dmz-relay\publish-relay.ps1 + hyperv-remote-agent\publish.ps1: NO `az login`,
# NO SDK - a direct REST PUT to a SAS URL held in an env var. The SAS must grant
# Create + Write on the container. Run by US (devs). The box pulls with pull-proxmox.sh.
#
# SAS resolution: -SasUrl, then the shared AGENT_BLOB_SAS_URL - the SAME SAS the other
# agents already use (no new URL to manage). Loaded from proxmox-agent\.env then the
# sibling hyperv-remote-agent\.env (keep .env gitignored - it holds the SAS secret).
# Everything lands in the blob's proxmox-agent/ folder.
#
# Usage (from proxmox-agent\):
#   .\publish-proxmox.ps1              # cross-compile + push to proxmox-agent/
#   .\publish-proxmox.ps1 -NoBuild     # reuse the existing ./proxmox-agent-linux
# ============================================================================
[CmdletBinding()]
param(
  [switch]$NoBuild,   # reuse an existing ./proxmox-agent-linux instead of rebuilding
  [string]$Version,   # defaults to git short sha
  [string]$SasUrl     # container SAS URL (create+write); falls back to env/.env
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# -- load .env (this dir, then the sibling agent's shared secret) --
$envFiles = @(
  (Join-Path $PSScriptRoot '.env'),
  (Join-Path $PSScriptRoot '..\hyperv-remote-agent\.env')
)
foreach ($f in $envFiles) {
  if (Test-Path -LiteralPath $f) {
    Get-Content -LiteralPath $f | ForEach-Object {
      if ($_ -match '^\s*([^#=][^=]*)=(.*)$') {
        $k = $matches[1].Trim(); $v = $matches[2].Trim().Trim('"').Trim("'")
        if (-not [Environment]::GetEnvironmentVariable($k, 'Process')) { Set-Item "env:$k" $v }
      }
    }
  }
}

# -- SAS resolution: reuse the SAME shared SAS the other agents use (no new URL) --
if (-not $SasUrl) { $SasUrl = $env:AGENT_BLOB_SAS_URL }
if (-not $SasUrl) { throw 'No SAS URL (checked -SasUrl, AGENT_BLOB_SAS_URL, proxmox-agent\.env, hyperv-remote-agent\.env).' }
$q = $SasUrl.IndexOf('?')
if ($q -lt 0) { throw 'SAS URL must include a "?<sas>" query string.' }
$containerUrl = $SasUrl.Substring(0, $q).TrimEnd('/')
$sasQuery     = $SasUrl.Substring($q)

# -- cross-compile for linux/amd64 (default: reuse ./proxmox-agent-linux with -NoBuild) --
$bin = Join-Path $PSScriptRoot 'proxmox-agent-linux'
if (-not $NoBuild) {
  Write-Host '[build] cross-compiling proxmox-agent for linux/amd64...' -ForegroundColor Cyan
  $oldOS = $env:GOOS; $oldArch = $env:GOARCH
  # Stamp the binary with git-sha + build time so a redeploy that didn't take is obvious
  # (uncommitted changes reuse the sha, so the TIMESTAMP is what actually distinguishes builds).
  $sha = (& git rev-parse --short HEAD 2>$null); if (-not $sha) { $sha = 'dev' }
  $buildStamp = "$sha-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Write-Host "[build] stamp=$buildStamp" -ForegroundColor Cyan
  try {
    $env:GOOS = 'linux'; $env:GOARCH = 'amd64'
    go build -ldflags "-X main.buildStamp=$buildStamp" -o proxmox-agent-linux .
    if ($LASTEXITCODE -ne 0) { throw "go build failed (exit $LASTEXITCODE)" }
  } finally { $env:GOOS = $oldOS; $env:GOARCH = $oldArch }
}
if (-not (Test-Path -LiteralPath $bin)) { throw 'no proxmox-agent-linux (drop -NoBuild to build it)' }

# -- SAFETY: refuse to ship a Windows .exe by mistake; the binary must be a Linux ELF --
$fs = [System.IO.File]::OpenRead($bin)
$magic = New-Object byte[] 4
[void]$fs.Read($magic, 0, 4); $fs.Close()
if (-not ($magic[0] -eq 0x7F -and $magic[1] -eq 0x45 -and $magic[2] -eq 0x4C -and $magic[3] -eq 0x46)) {
  throw 'REFUSING to upload: proxmox-agent-linux is not a Linux ELF binary. Rebuild (drop -NoBuild).'
}

# -- single Put Blob works up to 256 MiB --
$sizeMiB = (Get-Item -LiteralPath $bin).Length / 1MB
if ($sizeMiB -gt 256) { throw "binary is $([math]::Round($sizeMiB))MiB (> 256MiB single-PUT limit) - needs block upload." }

# -- integrity + version stamp (the box verifies sha256 after download) --
$sha = (Get-FileHash -LiteralPath $bin -Algorithm SHA256).Hash.ToLower()
$ver = if ($Version) { $Version } else { (& git rev-parse --short HEAD 2>$null) }
if (-not $ver) { $ver = 'dev' }
Write-Host "Publishing proxmox-agent version=$ver sha256=$sha ($([math]::Round($sizeMiB,1))MiB)..." -ForegroundColor Cyan

# -- upload a stable 'latest' name + an immutable versioned copy --
foreach ($blob in @('proxmox-agent/proxmox-agent-linux', "proxmox-agent/proxmox-agent-$ver")) {
  $url = "$containerUrl/$blob$sasQuery"
  try {
    Invoke-RestMethod -Uri $url -Method Put -InFile $bin -ContentType 'application/octet-stream' -Headers @{
      'x-ms-blob-type'    = 'BlockBlob'
      'x-ms-meta-sha256'  = $sha
      'x-ms-meta-version' = $ver
    } | Out-Null
  } catch {
    # The URI carries the SAS - never surface it. Report only the HTTP status.
    $code = $null; try { $code = $_.Exception.Response.StatusCode.value__ } catch {}
    throw "upload of $blob failed (HTTP $code) - check SAS permissions/expiry"
  }
  Write-Host ("    uploaded {0,-38} sha256={1}" -f $blob, $sha) -ForegroundColor Green
}

# -- also upload the box-side scripts so the box can bootstrap itself from blob --
# Normalize CRLF -> LF so the shebang works on Linux (a stray `\r` = "bad interpreter").
foreach ($scriptName in @('pull-proxmox.sh', 'install-proxmox-service.sh', 'restart-proxmox.sh')) {
  $src = Join-Path $PSScriptRoot $scriptName
  if (-not (Test-Path -LiteralPath $src)) { continue }
  $lf  = [System.Text.Encoding]::UTF8.GetBytes(([System.IO.File]::ReadAllText($src) -replace "`r`n", "`n"))
  $url = "$containerUrl/proxmox-agent/$scriptName$sasQuery"
  try {
    Invoke-RestMethod -Uri $url -Method Put -Body $lf -ContentType 'text/plain; charset=utf-8' -Headers @{ 'x-ms-blob-type' = 'BlockBlob' } | Out-Null
  } catch {
    $code = $null; try { $code = $_.Exception.Response.StatusCode.value__ } catch {}
    throw "upload of $scriptName failed (HTTP $code) - check SAS permissions/expiry"
  }
  Write-Host "    uploaded proxmox-agent/$scriptName (LF-normalized)" -ForegroundColor Green
}

Write-Host "Published to proxmox-agent/ (binary latest+versioned + box-side scripts)." -ForegroundColor Green
