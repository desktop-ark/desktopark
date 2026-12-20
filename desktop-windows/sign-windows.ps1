# sign-windows.ps1 - OPTIONAL Azure Trusted Signing for the DesktopArk installers.
#
# Prereq: az login --tenant <your-tenant-id>, plus the DESKTOPARK_SIGN_* variables
# described in sign-file.ps1 (all signing config lives there).
#
# Usage (from desktop-windows\):
#   .\sign-windows.ps1                # signs both installers
#   .\sign-windows.ps1 -Kind nsis

[CmdletBinding()]
param(
  [ValidateSet('nsis', 'msi', 'both')] [string]$Kind = 'both',
  [string]$Version,
  [string]$CertProfile = $env:DESKTOPARK_SIGN_PROFILE
)
$ErrorActionPreference = 'Stop'

# All signing mechanics (signtool/dlib/account config) live in sign-file.ps1;
# this script only resolves WHICH installer files a version maps to.

if (-not $Version) {
  $conf = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
  $Version = $conf.version
}
if (-not $Version) { throw 'Could not resolve version (pass -Version).' }

$bundle = Join-Path $PSScriptRoot 'src-tauri\target\release\bundle'
function Get-File([string]$k) {
  switch ($k) {
    'nsis' { Join-Path $bundle "nsis\DesktopArk_${Version}_x64-setup.exe" }
    'msi'  { Join-Path $bundle "msi\DesktopArk_${Version}_x64_en-US.msi" }
  }
}
$files = if ($Kind -eq 'both') { @((Get-File 'nsis'), (Get-File 'msi')) } else { @(Get-File $Kind) }
foreach ($f in $files) { if (-not (Test-Path -LiteralPath $f)) { throw "missing: $f (build it first)" } }

Write-Host "Signing $($files.Count) file(s) with profile '$CertProfile'..." -ForegroundColor Cyan
& (Join-Path $PSScriptRoot 'sign-file.ps1') -Path $files -CertProfile $CertProfile

Write-Host "=== verify ===" -ForegroundColor Cyan
Get-AuthenticodeSignature $files | ForEach-Object {
  Write-Host ("  {0,-10} {1}" -f $_.Status, (Split-Path $_.Path -Leaf))
}
