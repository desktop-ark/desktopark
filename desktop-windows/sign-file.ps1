# sign-file.ps1 - OPTIONAL Azure Trusted Signing for one or more files.
# Unsigned builds work out of the box; signing is opt-in. This is the single place
# that knows HOW to sign (signtool + dlib + account). Everything else funnels here:
#   - sign-windows.ps1 (installer paths + verify report)
#   - release-windows.ps1 (staged engine exe, see note there)
#   - optionally tauri's bundle.windows.signCommand, to sign every inner exe/dll
#     at build time. It is NOT set in tauri.conf.json; pass it as an overlay:
#       npm run tauri build -- --config '{"bundle":{"windows":{"signCommand":{"cmd":"powershell","args":["-NoProfile","-ExecutionPolicy","Bypass","-File","<ABSOLUTE path to this script>","%1"]}}}}'
#
# Prereq: az login --tenant <your-tenant-id>  (the signing dlib uses your az
# credential; the identity needs "Artifact Signing Certificate Profile Signer").
#
# Required environment (no defaults - every value is specific to YOUR account):
#   DESKTOPARK_SIGN_ACCOUNT   Trusted Signing account name
#   DESKTOPARK_SIGN_PROFILE   certificate profile name (or pass -CertProfile)
#   DESKTOPARK_SIGN_ENDPOINT  regional endpoint, e.g. https://eus.codesigning.azure.net/
#   DESKTOPARK_SIGNTOOL       full path to signtool.exe (Windows SDK)
#   DESKTOPARK_SIGN_DLIB      full path to Azure.CodeSigning.Dlib.dll
#
# Usage:
#   .\sign-file.ps1 path\to\file.exe
#   .\sign-file.ps1 -Path a.exe, b.msi -CertProfile MyProfile

[CmdletBinding()]
param(
  [Parameter(Mandatory, Position = 0)] [string[]]$Path,
  [string]$CertProfile = $env:DESKTOPARK_SIGN_PROFILE
)
$ErrorActionPreference = 'Stop'

function Get-Required([string]$name, [string]$value) {
  if (-not $value) { throw "$name is not set (see the header of sign-file.ps1)." }
  return $value
}
$SignTool     = Get-Required 'DESKTOPARK_SIGNTOOL'      $env:DESKTOPARK_SIGNTOOL
$Dlib         = Get-Required 'DESKTOPARK_SIGN_DLIB'     $env:DESKTOPARK_SIGN_DLIB
$Account      = Get-Required 'DESKTOPARK_SIGN_ACCOUNT'  $env:DESKTOPARK_SIGN_ACCOUNT
$Endpoint     = Get-Required 'DESKTOPARK_SIGN_ENDPOINT' $env:DESKTOPARK_SIGN_ENDPOINT
$CertProfile  = Get-Required 'DESKTOPARK_SIGN_PROFILE (or -CertProfile)' $CertProfile
$TimestampUrl = 'http://timestamp.acs.microsoft.com'

foreach ($p in @($SignTool, $Dlib)) { if (-not (Test-Path -LiteralPath $p)) { throw "not found: $p" } }
foreach ($f in $Path) { if (-not (Test-Path -LiteralPath $f)) { throw "missing: $f" } }

# metadata.json built from account+profile (self-contained; no external file dependency)
$metaFile = Join-Path $env:TEMP "da-sign-$CertProfile.json"
[pscustomobject]@{ Endpoint = $Endpoint; CodeSigningAccountName = $Account; CertificateProfileName = $CertProfile } |
  ConvertTo-Json | Set-Content -LiteralPath $metaFile -Encoding ascii

& $SignTool sign /fd SHA256 /tr $TimestampUrl /td SHA256 /dlib $Dlib /dmdf $metaFile @Path
if ($LASTEXITCODE -ne 0) { throw "signtool failed (exit $LASTEXITCODE). Did you run az login? Is the profile active + role granted?" }

# Belt and braces: signtool exit 0 with a broken chain has happened; refuse quietly passing it on.
foreach ($sig in (Get-AuthenticodeSignature -LiteralPath $Path)) {
  if ($sig.Status -ne 'Valid') { throw "signature INVALID after signing: $($sig.Path) ($($sig.Status))" }
}
