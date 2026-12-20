# release-windows.ps1 - one command for a Windows release: build -> sign -> publish.
# Thin orchestrator over the single-purpose scripts (keeps each reusable on its own).
#
# After a code change, from desktop-windows\:
#   az login --tenant <your-tenant-id>   # once per session (signing needs it)
#   (plus the DESKTOPARK_SIGN_* variables from sign-file.ps1, and a blob SAS for
#   publish-windows.ps1). For an unsigned local build just run: npm run tauri build
#   .\release-windows.ps1
#
# Steps (stops on first failure):
#   [1] npm run tauri build     compile + bundle NSIS + MSI
#   [2] .\sign-windows.ps1      Azure Trusted Signing on the installers
#   [3] .\publish-windows.ps1   REST PUT to blob via SAS
#
# Partial runs: -SkipBuild (re-sign/publish existing), -SkipPublish (build+sign only).

[CmdletBinding()]
param(
  [ValidateSet('nsis', 'msi', 'both')] [string]$Kind = 'both',
  [switch]$SkipBuild,
  [switch]$SkipPublish
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# Fail fast if not logged in - avoids a long build that then dies at the sign step.
$acct = az account show 2>$null | ConvertFrom-Json
if (-not $acct) { throw 'Not logged in to Azure. Run: az login --tenant <your-tenant-id>' }
Write-Host "Azure: $($acct.user.name)" -ForegroundColor DarkGray

if (-not $SkipBuild) {
  # LICENSING TRIPWIRE: Cisco's OpenH264 must never ship in the installer - the client
  # downloads it from Cisco at runtime (src-tauri\src\openh264.rs), which is the only
  # way Cisco's H.264 patent coverage applies. Everything in bin\ gets bundled.
  $bundledH264 = Get-ChildItem -Path (Join-Path $PSScriptRoot 'src-tauri\bin') -Filter '*openh264*' -File -ErrorAction SilentlyContinue
  if ($bundledH264) {
    throw "OpenH264 binary found in src-tauri\bin ($($bundledH264.Name -join ', ')) - remove it; the client fetches it from Cisco at runtime"
  }

  # The FreeRDP engine ships as a bundle RESOURCE (bin\*), which tauri's signCommand
  # never touches - it only signs binaries tauri itself produces. Sign the staged exe
  # in place BEFORE the build so the bundled copy is the signed one; skipped when
  # already signed (restaging a rebuilt exe resets it to unsigned).
  $engine = Join-Path $PSScriptRoot 'src-tauri\bin\sdl-freerdp.exe'
  if ((Get-AuthenticodeSignature -LiteralPath $engine).Status -ne 'Valid') {
    Write-Host "`n[pre] Signing staged engine exe (sdl-freerdp.exe)..." -ForegroundColor Cyan
    & (Join-Path $PSScriptRoot 'sign-file.ps1') -Path $engine
  }

  Write-Host "`n[1/3] Building (npm run tauri build)..." -ForegroundColor Cyan
  npm run tauri build
  if ($LASTEXITCODE -ne 0) { throw "build failed (exit $LASTEXITCODE)" }
}
else { Write-Host "`n[1/3] build skipped" -ForegroundColor DarkGray }

Write-Host "`n[2/3] Signing..." -ForegroundColor Cyan
& (Join-Path $PSScriptRoot 'sign-windows.ps1') -Kind $Kind

if (-not $SkipPublish) {
  Write-Host "`n[3/3] Publishing..." -ForegroundColor Cyan
  & (Join-Path $PSScriptRoot 'publish-windows.ps1') -Kind $Kind
}
else { Write-Host "`n[3/3] publish skipped" -ForegroundColor DarkGray }

Write-Host "`nRelease complete." -ForegroundColor Green
