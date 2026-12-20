# publish-windows.ps1 - push the SIGNED DesktopArk Windows installers (NSIS + MSI)
# to Azure Blob via a container SAS URL, so the web UI can serve them for download.
#
# Mirrors hyperv-remote-agent\publish.ps1:
# NO `az login`, NO SDK - a direct REST PUT to a SAS URL held in an env var.
# The SAS must grant Create + Write on the container.
#
# SAS resolution order (explicit wins, no silent default): -SasUrl, then
# WINCLIENT_BLOB_SAS_URL, then the shared AGENT_BLOB_SAS_URL (already set + used
# by the other publishers). .env is loaded from desktop-windows\.env and the
# sibling hyperv-remote-agent\.env.
#
# Usage (from desktop-windows\):
#   .\publish-windows.ps1                 # both installers, version from tauri.conf.json
#   .\publish-windows.ps1 -Kind nsis
#   $env:WINCLIENT_BLOB_SAS_URL = 'https://<acct>.blob.core.windows.net/<container>?sv=...&sig=...'
#   .\publish-windows.ps1

[CmdletBinding()]
param(
  [ValidateSet('nsis', 'msi', 'both')] [string]$Kind = 'both',
  [string]$Version,   # defaults to version in src-tauri\tauri.conf.json
  [string]$SasUrl     # container SAS URL (create+write); falls back to env/.env
)
$ErrorActionPreference = 'Stop'

# -- load .env (this app's, then the sibling agent's shared secret) --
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

# -- SAS resolution --
if (-not $SasUrl) { $SasUrl = $env:WINCLIENT_BLOB_SAS_URL }
if (-not $SasUrl) { $SasUrl = $env:AGENT_BLOB_SAS_URL }
if (-not $SasUrl) { throw 'No SAS URL (checked -SasUrl, WINCLIENT_BLOB_SAS_URL, AGENT_BLOB_SAS_URL, desktop-windows\.env, hyperv-remote-agent\.env).' }
$q = $SasUrl.IndexOf('?')
if ($q -lt 0) { throw 'SAS URL must include a "?<sas>" query string.' }
$containerUrl = $SasUrl.Substring(0, $q).TrimEnd('/')
$sasQuery     = $SasUrl.Substring($q)

# -- version (from tauri.conf.json unless overridden) --
if (-not $Version) {
  $conf = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
  $Version = $conf.version
}
if (-not $Version) { throw 'Could not resolve version (pass -Version).' }

$bundle = Join-Path $PSScriptRoot 'src-tauri\target\release\bundle'
function Get-Installer([string]$k) {
  switch ($k) {
    # Stable download names inside windows/ - each publish overwrites in place (no version history).
    'nsis' { [pscustomobject]@{ Path = (Join-Path $bundle "nsis\DesktopArk_${Version}_x64-setup.exe"); Blob = 'windows/DesktopArk-Setup.exe' } }
    'msi'  { [pscustomobject]@{ Path = (Join-Path $bundle "msi\DesktopArk_${Version}_x64_en-US.msi");  Blob = 'windows/DesktopArk.msi' } }
  }
}
$targets = if ($Kind -eq 'both') { @((Get-Installer 'nsis'), (Get-Installer 'msi')) } else { @(Get-Installer $Kind) }

$git = (& git rev-parse --short HEAD 2>$null); if (-not $git) { $git = 'nogit' }
Write-Host "Publishing DesktopArk $Version (git=$git) via SAS..." -ForegroundColor Cyan

foreach ($t in $targets) {
  $leaf = Split-Path $t.Path -Leaf
  $blobLeaf = Split-Path $t.Blob -Leaf
  if (-not (Test-Path -LiteralPath $t.Path)) { throw "missing installer: $($t.Path) (build it first)" }

  # SAFETY: never publish an unsigned/invalid installer.
  $sig = Get-AuthenticodeSignature -LiteralPath $t.Path
  if ($sig.Status -ne 'Valid') { throw "REFUSING to upload, signature is '$($sig.Status)': $leaf" }

  # Single Put Blob works up to 256 MiB; warn if an installer ever grows past that.
  $sizeMiB = (Get-Item -LiteralPath $t.Path).Length / 1MB
  if ($sizeMiB -gt 256) { throw "$leaf is $([math]::Round($sizeMiB))MiB (> 256MiB single-PUT limit) - needs block upload." }

  $sha = (Get-FileHash -LiteralPath $t.Path -Algorithm SHA256).Hash.ToLower()
  $url = "$containerUrl/$($t.Blob)$sasQuery"
  try {
    Invoke-RestMethod -Uri $url -Method Put -InFile $t.Path -ContentType 'application/octet-stream' -Headers @{
      'x-ms-blob-type'                = 'BlockBlob'
      'x-ms-blob-content-disposition' = "attachment; filename=$blobLeaf"
      'x-ms-meta-sha256'              = $sha
      'x-ms-meta-version'             = $Version
      'x-ms-meta-gitsha'              = $git
    } | Out-Null
  }
  catch {
    # The URI carries the SAS - never surface it. Report only the HTTP status.
    $code = $null; try { $code = $_.Exception.Response.StatusCode.value__ } catch {}
    throw "upload of $leaf failed (HTTP $code) - check SAS permissions/expiry"
  }
  Write-Host ("    uploaded {0,-42} -> {1}  sha256={2}" -f $leaf, $t.Blob, $sha) -ForegroundColor Green
}
Write-Host "Published to windows/ (stable names, overwrites in place)." -ForegroundColor Green
