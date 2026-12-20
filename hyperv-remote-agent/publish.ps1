# ============================================================================
# publish.ps1 - DEV iteration loop: build the agent -> upload to Azure Blob (SAS).
#
#   build.ps1 -> hyperv-remote-agent.exe -> (private) blob via SAS -> webapp proxies it out
#
# NO `az login`, NO SDK: uploads with a direct REST PUT to a SAS URL held in an
# env var. The SAS must grant Create + Write on the container. Run by US (devs).
#
# Usage (from hyperv-remote-agent\):
#   $env:AGENT_BLOB_SAS_URL = 'https://<acct>.blob.core.windows.net/agent?sv=...&sig=...'
#   .\publish.ps1
# ============================================================================
[CmdletBinding()]
param(
  [string]$SasUrl,                               # container SAS URL (create+write); falls back to .env / env
  [string]$BlobName = 'hyperv-remote-agent.exe'
)
$ErrorActionPreference = 'Stop'

# Load .env (same dir as this script) so redeploy is just `.\publish.ps1`. An
# explicit -SasUrl or a pre-set process env var always wins over .env. Keep .env
# gitignored - it holds the SAS secret.
$envFile = Join-Path $PSScriptRoot '.env'
if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    if ($_ -match '^\s*([^#=][^=]*)=(.*)$') {
      $k = $matches[1].Trim(); $v = $matches[2].Trim().Trim('"').Trim("'")
      if (-not [Environment]::GetEnvironmentVariable($k, 'Process')) { Set-Item "env:$k" $v }
    }
  }
}
if (-not $SasUrl) { $SasUrl = $env:AGENT_BLOB_SAS_URL }
if (-not $SasUrl) { throw 'AGENT_BLOB_SAS_URL not found (checked -SasUrl, process env, and .env).' }
$q = $SasUrl.IndexOf('?')
if ($q -lt 0) { throw 'AGENT_BLOB_SAS_URL must include a "?<sas>" query string.' }
$containerUrl = $SasUrl.Substring(0, $q).TrimEnd('/')
$sasQuery     = $SasUrl.Substring($q)

# 1) build
Write-Host '[1/3] building agent...' -ForegroundColor Cyan
.\build.ps1
if (-not (Test-Path .\hyperv-remote-agent.exe)) { throw 'build produced no hyperv-remote-agent.exe' }

# 2) integrity + version stamp (webapp echoes these for verification)
$sha = (Get-FileHash .\hyperv-remote-agent.exe -Algorithm SHA256).Hash.ToLower()
$ver = (& git rev-parse --short HEAD 2>$null)
if (-not $ver) { $ver = 'dev' }
Write-Host "[2/3] version=$ver sha256=$sha" -ForegroundColor Cyan

# 3) upload latest + an immutable versioned copy via REST PUT to the SAS URL
Write-Host '[3/3] uploading via SAS...' -ForegroundColor Cyan
foreach ($name in @($BlobName, "hyperv-remote-agent-$ver.exe")) {
  $url = "$containerUrl/$name$sasQuery"
  try {
    Invoke-RestMethod -Uri $url -Method Put -InFile .\hyperv-remote-agent.exe -ContentType 'application/octet-stream' -Headers @{
      'x-ms-blob-type'    = 'BlockBlob'
      'x-ms-meta-sha256'  = $sha
      'x-ms-meta-version' = $ver
    } | Out-Null
  } catch {
    # Redact: the URI carries the SAS - never surface it. Report only the status.
    $code = $null; try { $code = $_.Exception.Response.StatusCode.value__ } catch {}
    throw "upload of $name failed (HTTP $code) - check the SAS permissions/expiry"
  }
  Write-Host "    uploaded $name" -ForegroundColor Green
}

Write-Host "Published. Webapp serves this at GET /api/agent/download (sha256=$sha)." -ForegroundColor Green
