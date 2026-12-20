# Building the Windows RDP engine (`sdl-freerdp.exe`)

The Windows client (`desktop-windows/`) is a Tauri app that runs the relay tunnel
in-process and, on Connect, **launches the native FreeRDP session** in its own window
(never RDP-in-a-webview). That session engine is FreeRDP's SDL3 client, built from the
repo-root `FreeRDP/` — the same engine the Linux/IGEL client uses.

```
Tauri app (desktop-windows) ──WSS tunnel──► dmz-relay ──► Windows VM
        │
        └─spawn─► sdl-freerdp.exe   (native session window, GPU)
```

Release installers ship the engine built and signed. To build it yourself, run
the script, which does everything on this page (pins, licensing checks, a smoke
test) and is exactly what CI runs:

```powershell
cd desktop-linux
.uild-windows.ps1 -Stage    # -> build\engine\, copied into desktop-windows\src-tauriincd ..\desktop-windows
npm ci
npx tauri build                # NSIS + MSI installers; everything in bin\ is bundled
```

Needs Visual Studio 2022 or its Build Tools ("Desktop development with C++")
and Git. The manual steps below are kept as reference for what the script does.

---

## Prerequisites (on the Windows build box)

- **Rust** — https://rustup.rs (keep the default `msvc` toolchain)
- **Visual Studio Build Tools** — workload "Desktop development with C++" (MSVC + Windows SDK; needed by both Rust-msvc and the FreeRDP/SDL CMake build)
- **CMake** — https://cmake.org
- **Node.js LTS + npm** — https://nodejs.org (Tauri React frontend)
- **WebView2 runtime** — preinstalled on Win10/11; otherwise the Evergreen installer from Microsoft
- **Git**
- **SDL3 source** — `desktop-linux/build.sh` fetches it (pinned `SDL_REF`) into `desktop-linux/third_party/SDL`; on Windows, fetch the same commit there yourself:
  ```powershell
  git init third_party\SDL
  git -C third_party\SDL remote add origin https://github.com/libsdl-org/SDL
  git -C third_party\SDL fetch --depth 1 origin <SDL_REF from build.sh>
  git -C third_party\SDL checkout FETCH_HEAD
  ```

## Build

`build.sh` is Linux/bash; on Windows drive CMake directly from `desktop-linux/`.
SDL3 source lives in `third_party/SDL`; FreeRDP source is the repo-root `..\FreeRDP`.

**First pass = desktop + audio only (NO camera, NO FFmpeg)** — simplest path to a window:
```powershell
# 1) SDL3 -> local prefix
cmake -B build\sdl -S third_party\SDL -DCMAKE_BUILD_TYPE=Release ^
  -DCMAKE_INSTALL_PREFIX=build\sdl3-prefix -DSDL_SHARED=ON -DSDL_STATIC=OFF
cmake --build build\sdl --config Release
cmake --install build\sdl --config Release

# 2) FreeRDP SDL3 client, pointed at our SDL3
cmake -B build\freerdp -S ..\FreeRDP -DCMAKE_BUILD_TYPE=Release ^
  -DUSE_VERSION_FROM_GIT_TAG=OFF -DUSE_GIT_FOR_REVISION=OFF ^
  -DCMAKE_PREFIX_PATH=build\sdl3-prefix ^
  -DWITH_CLIENT_SDL=ON -DWITH_CLIENT_SDL3=ON -DWITH_CLIENT_SDL2=OFF ^
  -DWITH_SERVER=OFF -DWITH_SHADOW=OFF -DWITH_SAMPLE=OFF ^
  -DCHANNEL_RDPECAM_CLIENT=OFF ^
  -DWITH_FFMPEG=OFF ^
  -DWITH_GFX_H264=OFF
cmake --build build\freerdp --config Release --target sdl3-freerdp
# -> build\freerdp\client\SDL\SDL3\Release\sdl-freerdp.exe   (exact path may vary)
```
Notes:
- **Audio just works**: FreeRDP auto-selects the **winmm** backend on Windows (speaker + mic). No pulse/alsa flags.
- Expect some iteration — Windows FreeRDP/SDL builds occasionally need tweaks (SDL3_ttf, DLL copy, output path). Get a desktop on screen first; add channels after.

**Second pass = enable the camera (Media Foundation backend).** Once the desktop renders,
rebuild with the camera channel + FFmpeg on. Our `rdpecam` Media Foundation subsystem
(`FreeRDP/channels/rdpecam/client/mf/`) is the Windows sibling of the Linux `v4l` backend and
is auto-selected on Windows — no extra flags beyond turning the channel on:
First the third-party libraries (LGPL-only FFmpeg, OpenSSL, zlib, uriparser), pinned by
`windows-deps\vcpkg.json` — **never** install FFmpeg with vcpkg's `gpl` / `x264` features, the
Windows client's THIRD-PARTY-LICENSES.txt promises an LGPL build. Then the OpenH264 **headers**
from Cisco's source, at the same version the client downloads (`OPENH264_VERSION` in
`desktop-windows/src-tauri/src/openh264.rs`, currently 2.5.0 — the encoder refuses a runtime DLL
whose major.minor differs from the headers):
```powershell
vcpkg install --triplet x64-windows --x-manifest-root=windows-deps --x-install-root=build\vcpkg
git clone --depth 1 --branch v2.5.0 https://github.com/cisco/openh264 third_party\openh264
```
Then FreeRDP with the camera channel (MF *capture* backend), FFmpeg (MJPEG decode + swscale),
and OpenH264 for camera H.264 *encode* loaded at **runtime** (nothing linked or shipped;
`OPENH264_LIBRARY` is only a placeholder that satisfies `find_package` in loading mode).
Comments can't sit inside `^` continuations, so they're all up here:
```powershell
cmake -B build\freerdp -S ..\FreeRDP -DCMAKE_BUILD_TYPE=Release ^
  -DUSE_VERSION_FROM_GIT_TAG=OFF -DUSE_GIT_FOR_REVISION=OFF ^
  -DCMAKE_PREFIX_PATH="build\sdl3-prefix;build\vcpkg\x64-windows" ^
  -DWITH_CLIENT_SDL=ON -DWITH_CLIENT_SDL3=ON -DWITH_CLIENT_SDL2=OFF ^
  -DWITH_SERVER=OFF -DWITH_SHADOW=OFF -DWITH_SAMPLE=OFF ^
  -DCHANNEL_RDPECAM_CLIENT=ON ^
  -DWITH_FFMPEG=ON ^
  -DWITH_OPENH264=ON ^
  -DWITH_OPENH264_LOADING=ON ^
  -DOPENH264_INCLUDE_DIR=%CD%\third_party\openh264\codec\api ^
  -DOPENH264_LIBRARY=%CD%\third_party\openh264\LICENSE
cmake --build build\freerdp --config Release --target sdl3-freerdp
```
- The MF **capture** backend links only system libs (`mfplat/mf/mfreadwrite/mfuuid/ole32`) — no third-party deps.
  NOTE: MF only *captures* here. FreeRDP's MF H.264 **encoder is a stub** (`h264_mf.c` mf_compress → `return 1`),
  so the H.264 encode must go through **OpenH264** (`-DWITH_OPENH264=ON`), never Media Foundation.
- **FFmpeg is required** but ONLY for **MJPEG decode + swscale** — an **LGPL** build with **no x264** (GPL),
  exactly what `windows-deps\vcpkg.json` pins (avcodec, swscale, swresample; FFmpeg 8.1.2). The H.264 *encode*
  is OpenH264's job, so FFmpeg needs no H.264 encoder at all.
- **OpenH264 is never bundled.** Cisco's H.264 patent coverage only applies to Cisco's prebuilt binary
  downloaded by the end user's machine, so the Windows client fetches `openh264.dll` from Cisco at runtime
  (pinned version + SHA-256, per-user cache, user can switch it off) and puts it on sdl-freerdp's PATH —
  see `desktop-windows/src-tauri/src/openh264.rs`. **Do not copy any `openh264*.dll` into
  `src-tauri/bin/`**; `release-windows.ps1` refuses to build if one is there. **Delete `libx264-164.dll`**
  if your FFmpeg build produced one.
- Enable at runtime with the camera CLI arg (e.g. `/camera:device:mf-cam-0`); the MF backend
  enumerates devices as `mf-cam-0`, `mf-cam-1`, …

## Verify

Run `sdl-freerdp.exe /v:<host> /u:<user>` against a test VM on your LAN. If the native
session window renders the desktop, the engine is good — copy it plus its DLLs
(SDL3, FreeRDP/WinPR, FFmpeg if enabled) into `desktop-windows/src-tauri/bin/`.
For development without copying, `SDL_FREERDP_BIN` points the client at an engine
anywhere on disk.

---

## Camera on Windows
Upstream `rdpecam` shipped only the Linux **v4l** backend. We added a **Media Foundation**
backend (`FreeRDP/channels/rdpecam/client/mf/camera_mf.c`) so webcam redirection works on
Windows too — same `ICamHal` interface as v4l, MF instead of V4L2. Build wiring is platform-
guarded (`if(WIN32)` in `channels/rdpecam/client/CMakeLists.txt`), so the **Linux/IGEL build is
byte-identical** to upstream.

- Capture only: the shared `encoding.c` does the H.264 transcode (hence **FFmpeg required** —
  see the second-pass build above).
- No third-party deps (system Media Foundation libs only).
- Devices enumerate as `mf-cam-0`, `mf-cam-1`, … (short ids because the DVC channel name is
  capped at 31 chars; the long MF symbolic link is kept internally).
- Speaker + mic (winmm) are independent and work without any of this.
- The MF backend is C with `COBJMACROS` (COM-in-C) — no C++ TU, so it slots into FreeRDP's
  C-only channel build with the standard `mf_freerdp_rdpecam_client_subsystem_entry` symbol.
