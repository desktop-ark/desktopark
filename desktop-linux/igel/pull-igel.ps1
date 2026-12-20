# ============================================================================
# pull-igel.ps1 - UMS side of the IGEL release pipeline: pull the
# signed .ipkg (+ signing certs) from the blob's igel/ folder for import into
# UMS.
#
#   release.sh (Linux build box) -> blob igel/ -> THIS -> UMS Web App > Apps >
#   Import App -> assign to a device directory
#
# Usage:
#   $env:IGEL_LAB_BLOB_SAS_URL = 'https://<acct>.blob.core.windows.net/<container>?sv=...&sig=...'
#   .\pull-igel.ps1                       # pulls desktopark-latest.ipkg + certs
#   .\pull-igel.ps1 -Version '0.2.0+1'    # pulls a specific version
#
# NOTE: this SAS needs READ permission (the build box's upload SAS is
# Create+Write only - generate a read SAS for the pull side). .env fallback in
# this script's folder, same convention as publish.ps1.
# ============================================================================
[CmdletBinding()]
param(
  [string]$SasUrl,
  [string]$Version = 'latest',
  [string]$Dest = '.\desktopark-igel'
)
$ErrorActionPreference = 'Stop'

$envFile = Join-Path $PSScriptRoot '.env'
if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    if ($_ -match '^\s*([^#=][^=]*)=(.*)$') {
      $k = $matches[1].Trim(); $v = $matches[2].Trim().Trim('"').Trim("'")
      if (-not [Environment]::GetEnvironmentVariable($k, 'Process')) { Set-Item "env:$k" $v }
    }
  }
}
if (-not $SasUrl) { $SasUrl = $env:IGEL_LAB_BLOB_SAS_URL }
if (-not $SasUrl) { throw 'IGEL_LAB_BLOB_SAS_URL not found (checked -SasUrl, process env, and .env).' }
$q = $SasUrl.IndexOf('?')
if ($q -lt 0) { throw 'SAS URL must include a "?<sas>" query string.' }
$containerUrl = $SasUrl.Substring(0, $q).TrimEnd('/')
$sasQuery     = $SasUrl.Substring($q)

New-Item -ItemType Directory -Path $Dest -Force | Out-Null

$files = @(
  "desktopark-$Version.ipkg",          # the app
  'IGEL_OS_12_SDK-leaf.crt',           # -> UMS: app signing certificate (first-time setup)
  'IGEL_OS_12_SDK-intermediate.crt'    # -> devices: /wfs/cmty/im-certs/ (first-time setup)
)

foreach ($name in $files) {
  $url  = "$containerUrl/igel/$name$sasQuery"
  $path = Join-Path $Dest $name
  try {
    Invoke-WebRequest -Uri $url -OutFile $path -UseBasicParsing | Out-Null
  } catch {
    $code = $null; try { $code = $_.Exception.Response.StatusCode.value__ } catch {}
    throw "download of $name failed (HTTP $code) - check the SAS has Read permission / file exists"
  }
  # Integrity + identity: release.sh stamps sha256 + version as blob metadata.
  $meta = Invoke-WebRequest -Uri $url -Method Head -UseBasicParsing
  $wantSha = $meta.Headers['x-ms-meta-sha256']
  $blobVer = $meta.Headers['x-ms-meta-version']
  if ($wantSha) {
    $gotSha = (Get-FileHash $path -Algorithm SHA256).Hash.ToLower()
    if ($gotSha -ne "$wantSha") { throw "$name sha256 mismatch (got $gotSha, blob says $wantSha)" }
  }
  $verNote = if ($blobVer) { " (version $blobVer)" } else { '' }
  Write-Host "    pulled $name$verNote" -ForegroundColor Green
}

Write-Host ''
Write-Host "Done -> $Dest" -ForegroundColor Green
Write-Host 'Next: UMS Web App > Apps > Import App -> the .ipkg, then assign to a device directory.'
Write-Host 'Certs are only needed on first-time setup of a UMS/device (leaf = app signing certificate in UMS; intermediate -> /wfs/cmty/im-certs/ on devices, then reboot).'
