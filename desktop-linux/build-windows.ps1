# Copyright (C) 2026 RDD Software Inc.
# SPDX-License-Identifier: AGPL-3.0-only
#
# build-windows.ps1 - build the Windows RDP engine (sdl-freerdp.exe + its DLLs)
# from source: FreeRDP's SDL3 client with the camera channel, an LGPL-only
# FFmpeg, and OpenH264 LOADED at runtime (never linked or bundled).
#
# The exact steps CI runs (.github/workflows/clients.yml calls this script), so
# a local build and a release build can't drift apart. Background and the
# licensing rules: WINDOWS.md.
#
#   .\build-windows.ps1            # -> build\engine\  (sdl-freerdp.exe + DLLs)
#   .\build-windows.ps1 -Stage     # also copies it into desktop-windows\src-tauri\bin
#
# Prereqs: Visual Studio 2022 or its Build Tools with "Desktop development with
# C++" (its bundled CMake is used if cmake isn't on PATH), and Git. vcpkg comes
# from $env:VCPKG_ROOT if set, otherwise it's cloned at the manifest's pinned
# baseline into build\vcpkg-root. Re-runs are incremental.
#
# Works in Windows PowerShell 5.1 and PowerShell 7.

param(
  [string]$OutDir = (Join-Path $PSScriptRoot 'build\engine'),
  [switch]$Stage
)

$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot
$Root = Split-Path -Parent $Here
$Build = Join-Path $Here 'build'

function Invoke-Checked {
  param([Parameter(Mandatory = $true)][string]$Exe, [Parameter(ValueFromRemainingArguments = $true)][string[]]$ArgList)
  & $Exe @ArgList
  if ($LASTEXITCODE -ne 0) { throw "$Exe failed (exit $LASTEXITCODE): $($ArgList -join ' ')" }
}

function Write-Step([string]$Text) { Write-Host "`n>> $Text" -ForegroundColor Cyan }

function Find-CMake {
  $onPath = Get-Command cmake -ErrorAction SilentlyContinue
  if ($onPath) { return $onPath.Source }
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
  if (Test-Path $vswhere) {
    $vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($vs) {
      $bundled = Join-Path $vs 'Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe'
      if (Test-Path $bundled) { return $bundled }
    }
  }
  throw 'CMake not found: install Visual Studio 2022 (or Build Tools) with "Desktop development with C++", or put cmake on PATH'
}

function Get-Pin([string]$File, [string]$Pattern, [string]$Name) {
  $m = [regex]::Match((Get-Content $File -Raw), $Pattern)
  if (-not $m.Success) { throw "Couldn't read the $Name pin from $File" }
  return $m.Groups[1].Value
}

# Shallow-fetch one pinned commit/tag into $Dir (skipped when already there).
function Get-Source([string]$Url, [string]$Ref, [string]$Dir, [switch]$Submodules) {
  if (Test-Path (Join-Path $Dir 'CMakeLists.txt')) { return }
  Invoke-Checked git init -q $Dir
  Invoke-Checked git -C $Dir remote add origin $Url
  Invoke-Checked git -C $Dir fetch -q --depth 1 origin $Ref
  Invoke-Checked git -C $Dir -c advice.detachedHead=false checkout -q FETCH_HEAD
  if ($Submodules) { Invoke-Checked git -C $Dir submodule update -q --init --recursive --depth 1 }
}

$cmake = Find-CMake
Write-Host "CMake: $cmake"

# ---- pins (single sources of truth shared with the Linux build) ------------
$sdlRef = Get-Pin (Join-Path $Here 'build.sh') 'SDL_REF="\$\{SDL_REF:-([0-9a-f]{40})\}"' 'SDL3'
$ttfRef = Get-Pin (Join-Path $Here 'build.sh') 'SDL_TTF_REF="\$\{SDL_TTF_REF:-([0-9a-f]{40})\}"' 'SDL3_ttf'
$h264Ver = Get-Pin (Join-Path $Root 'desktop-windows\src-tauri\src\openh264.rs') 'OPENH264_VERSION: &str = "([0-9.]+)"' 'OpenH264'
$baseline = (Get-Content (Join-Path $Here 'windows-deps\vcpkg.json') -Raw | ConvertFrom-Json).'builtin-baseline'
Write-Host "Pins: SDL3 $sdlRef, SDL3_ttf $ttfRef, OpenH264 $h264Ver, vcpkg $baseline"

# ---- 1) third-party libraries via vcpkg (LGPL-only FFmpeg, OpenSSL, zlib, uriparser)
Write-Step 'vcpkg'
$vcpkgRoot = $env:VCPKG_ROOT
if (-not $vcpkgRoot) {
  $vcpkgRoot = Join-Path $Build 'vcpkg-root'
  if (-not (Test-Path (Join-Path $vcpkgRoot '.git'))) {
    Invoke-Checked git clone -q https://github.com/microsoft/vcpkg $vcpkgRoot
  }
  Invoke-Checked git -C $vcpkgRoot -c advice.detachedHead=false checkout -q $baseline
}
# vcpkg itself reads VCPKG_ROOT; an empty or foreign value breaks it, so point
# it at the root this script resolved.
$env:VCPKG_ROOT = $vcpkgRoot
if ($env:VCPKG_DEFAULT_BINARY_CACHE) { New-Item -ItemType Directory -Force $env:VCPKG_DEFAULT_BINARY_CACHE | Out-Null }
$vcpkgExe = Join-Path $vcpkgRoot 'vcpkg.exe'
if (-not (Test-Path $vcpkgExe)) { Invoke-Checked (Join-Path $vcpkgRoot 'bootstrap-vcpkg.bat') -disableMetrics }
$vcpkgInstall = Join-Path $Build 'vcpkg'
Invoke-Checked $vcpkgExe install --triplet x64-windows "--x-manifest-root=$(Join-Path $Here 'windows-deps')" "--x-install-root=$vcpkgInstall" --disable-metrics
$vcpkgPrefix = Join-Path $vcpkgInstall 'x64-windows'
$vcpkgBin = Join-Path $vcpkgPrefix 'bin'
# LICENSING TRIPWIRE: an LGPL FFmpeg has no x264 and never says --enable-gpl.
if (Get-ChildItem $vcpkgBin -Filter '*x264*' -ErrorAction SilentlyContinue) { throw 'x264 found: FFmpeg must be the LGPL build pinned in windows-deps\vcpkg.json' }
if (Select-String -Path (Join-Path $vcpkgBin 'avcodec-*.dll') -Pattern '--enable-gpl' -SimpleMatch -Quiet) { throw 'FFmpeg was configured with --enable-gpl' }

# ---- 2) SDL3 + SDL3_ttf (the SDL3 client's dialogs need SDL3_ttf) -----------
$sdlPrefix = Join-Path $Build 'sdl3-prefix'
Write-Step 'SDL3'
Get-Source 'https://github.com/libsdl-org/SDL' $sdlRef (Join-Path $Here 'third_party\SDL')
Invoke-Checked $cmake -B (Join-Path $Build 'sdl') -S (Join-Path $Here 'third_party\SDL') "-DCMAKE_INSTALL_PREFIX=$sdlPrefix" -DSDL_SHARED=ON -DSDL_STATIC=OFF -DSDL_TEST_LIBRARY=OFF
Invoke-Checked $cmake --build (Join-Path $Build 'sdl') --config Release --parallel
Invoke-Checked $cmake --install (Join-Path $Build 'sdl') --config Release

Write-Step 'SDL3_ttf (vendored freetype, no harfbuzz)'
Get-Source 'https://github.com/libsdl-org/SDL_ttf' $ttfRef (Join-Path $Here 'third_party\SDL_ttf') -Submodules
Invoke-Checked $cmake -B (Join-Path $Build 'sdl_ttf') -S (Join-Path $Here 'third_party\SDL_ttf') "-DCMAKE_INSTALL_PREFIX=$sdlPrefix" "-DCMAKE_PREFIX_PATH=$sdlPrefix" `
  -DBUILD_SHARED_LIBS=ON -DSDLTTF_VENDORED=ON -DSDLTTF_HARFBUZZ=OFF -DSDLTTF_PLUTOSVG=OFF -DSDLTTF_SAMPLES=OFF
Invoke-Checked $cmake --build (Join-Path $Build 'sdl_ttf') --config Release --parallel
Invoke-Checked $cmake --install (Join-Path $Build 'sdl_ttf') --config Release

# ---- 3) OpenH264 headers at the version the client downloads at runtime -----
# (openh264-src, not openh264: build.sh uses third_party\openh264 for its own layout)
Write-Step "OpenH264 $h264Ver headers"
$h264Src = Join-Path $Here 'third_party\openh264-src'
if (-not (Test-Path (Join-Path $h264Src 'codec\api\wels\codec_api.h'))) {
  Invoke-Checked git -c advice.detachedHead=false clone -q --depth 1 --branch "v$h264Ver" https://github.com/cisco/openh264 $h264Src
}

# ---- 4) FreeRDP SDL3 client --------------------------------------------------
# OpenH264 is LOADED at runtime; OPENH264_LIBRARY only satisfies find_package.
Write-Step 'FreeRDP (sdl3-freerdp)'
$frBuild = Join-Path $Build 'freerdp'
Invoke-Checked $cmake -B $frBuild -S (Join-Path $Root 'FreeRDP') `
  -DUSE_VERSION_FROM_GIT_TAG=OFF -DUSE_GIT_FOR_REVISION=OFF -DWITH_VERBOSE_WINPR_ASSERT=OFF `
  "-DCMAKE_PREFIX_PATH=$sdlPrefix;$vcpkgPrefix" `
  -DWITH_CLIENT_SDL=ON -DWITH_CLIENT_SDL3=ON -DWITH_CLIENT_SDL2=OFF `
  -DWITH_SERVER=OFF -DWITH_SHADOW=OFF -DWITH_SAMPLE=OFF `
  -DCHANNEL_RDPECAM_CLIENT=ON -DCHANNEL_URBDRC=OFF `
  -DWITH_FFMPEG=ON -DWITH_SWSCALE=ON -DWITH_DSP_FFMPEG=OFF `
  -DWITH_OPENH264=ON -DWITH_OPENH264_LOADING=ON `
  "-DOPENH264_INCLUDE_DIR=$(Join-Path $h264Src 'codec\api')" `
  "-DOPENH264_LIBRARY=$(Join-Path $h264Src 'LICENSE')"
Invoke-Checked $cmake --build $frBuild --config Release --target sdl3-freerdp --parallel

# ---- 5) collect the engine + every DLL it needs ------------------------------
Write-Step "Collecting into $OutDir"
if (Test-Path $OutDir) { Remove-Item -Recurse -Force $OutDir }
New-Item -ItemType Directory -Force $OutDir | Out-Null
$exe = Get-ChildItem $frBuild -Recurse -Filter sdl-freerdp.exe | Where-Object { $_.FullName -match '\\Release\\' } | Select-Object -First 1
if (-not $exe) { throw "sdl-freerdp.exe not found under $frBuild" }
Copy-Item $exe.FullName $OutDir
$dlls = @(Get-ChildItem $frBuild -Recurse -Filter *.dll | Where-Object { $_.FullName -match '\\Release\\' }) +
        @(Get-ChildItem (Join-Path $sdlPrefix 'bin') -Filter *.dll) +
        @(Get-ChildItem $vcpkgBin -Filter *.dll)
# pkgconf is a vcpkg build tool that lands in bin\, not a runtime dependency.
foreach ($d in $dlls) { if ($d.Name -notmatch '^pkgconf') { Copy-Item $d.FullName $OutDir -Force } }
# LICENSING TRIPWIRE: Cisco's OpenH264 and GPL x264 never ship.
$bad = Get-ChildItem $OutDir | Where-Object { $_.Name -match 'openh264|x264' }
if ($bad) { throw "Must not be bundled: $(($bad | ForEach-Object Name) -join ', ')" }
Get-ChildItem $OutDir | Sort-Object Name | Format-Table Name, Length -AutoSize | Out-String | Write-Host

# ---- 6) smoke test: it starts and every DLL resolves -------------------------
Write-Step 'Smoke test (sdl-freerdp /version)'
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = Join-Path $OutDir 'sdl-freerdp.exe'
$psi.Arguments = '/version'
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$proc = [System.Diagnostics.Process]::Start($psi)
$text = $proc.StandardOutput.ReadToEnd() + $proc.StandardError.ReadToEnd()
$proc.WaitForExit()
Write-Host $text
if ($proc.ExitCode -eq -1073741515) { throw 'A DLL is missing from the engine folder (0xC0000135)' }
if ($text -notmatch 'FreeRDP') { throw "The engine didn't report its version (exit $($proc.ExitCode))" }

if ($Stage) {
  $bin = Join-Path $Root 'desktop-windows\src-tauri\bin'
  New-Item -ItemType Directory -Force $bin | Out-Null
  Copy-Item (Join-Path $OutDir '*') $bin -Force
  Write-Host "Staged into $bin"
}
Write-Host "`nEngine ready: $OutDir" -ForegroundColor Green
