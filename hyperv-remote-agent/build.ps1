# build.ps1 - produce the deployable agent binary (hyperv-remote-agent.exe).
# Run from the hyperv-remote-agent\ dir on a box with Go installed:  .\build.ps1
[CmdletBinding()]
param([string]$Output = 'hyperv-remote-agent.exe')

$ErrorActionPreference = 'Stop'
$env:GOOS = 'windows'
$env:GOARCH = 'amd64'
$env:CGO_ENABLED = '0'

Write-Host "Building $Output (windows/amd64)..." -ForegroundColor Cyan
go build -trimpath -ldflags "-s -w" -o $Output .
if ($LASTEXITCODE -ne 0) { throw "go build failed ($LASTEXITCODE)" }
Write-Host "OK -> $((Resolve-Path $Output).Path)" -ForegroundColor Green
