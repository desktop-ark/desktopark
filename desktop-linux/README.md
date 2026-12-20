# desktop-linux

> Formerly `freerdp-client/` (renamed 2026-06-21). One cross-platform codebase targeting **IGEL/Ubuntu and Windows**.

A **standalone** RDP client built on **FreeRDP** — independent of the IronRDP-based `/desktop` app (which is left untouched). Goal: a cross-platform (Windows + Linux/IGEL) native client whose **CPU-only path beats guacd-in-browser**, with H.264 added later as an optional layer.

## Why this exists

The web path (guacd) outperforms the IronRDP desktop app even on **no-GPU** hosts. guacd is itself FreeRDP-based, so we converge on FreeRDP. A native FreeRDP client presenting straight to a local window does **strictly less work** than guacd→browser (no re-encode → ship → browser-decode round trip), so it should win on the same hardware.

## Sequencing (do not skip ahead)

1. **CPU baseline first** — match/beat guacd on no-GPU. No H.264, no GPU.
2. **H.264 on top, later** — additive, for GPU-capable clients. (H.265 is *not* in standard RDP — it would require a transcoding proxy; future.)

## Render shell: FreeRDP's SDL3 client

We reuse FreeRDP's own `client/SDL/SDL3` (`sdl3-freerdp`):
- Cross-platform (covers the Windows requirement + Linux/IGEL) from one codebase.
- SDL3's renderer uses **software present on no-GPU** and auto-selects **hardware present when a GPU exists** — capability-adaptive for free.
- Reuses FreeRDP's input + channel + render wiring → minimal new code.
- SDL2 is rejected (FreeRDP marks its SDL2 client unmaintained). X11-only is rejected (no Windows). winit+softbuffer is rejected (more new Rust code, no FreeRDP glue reuse).

## Dependencies (lean by design)

Already present on a typical dev box: `gcc`/`g++`, `make`, `pkg-config`, `zlib`.

Must install (dev machine only — **2 packages**, both mandatory/used fully):
```bash
sudo apt install cmake libssl-dev
```

**SDL3 is NOT apt-installable on Ubuntu 24.04**, so we **vendor + build it from source** (no system package). `build.sh` clones it into `third_party/SDL` and builds it locally. If SDL3's configure reports "no video backend", install the display headers it names (e.g. `libx11-dev`) — only then.

The **IGEL endpoint installs nothing**: we ship a self-contained bundle (FreeRDP + SDL3 linked/bundled).

## Camera H.264 licensing (why OpenH264, and the one rule)

The camera channel (`rdpecam`) encodes webcam video to H.264. We use **OpenH264** for that encode
(`WITH_OPENH264_LOADING`: FreeRDP dlopens `libopenh264.so.7` at runtime, never links it), because the
alternative — libx264 via Ubuntu's GPL FFmpeg build — is not shippable in our binary releases, and
Cisco's prebuilt OpenH264 binary carries Cisco's H.264 patent-pool royalty coverage.

**The one rule: that coverage only applies to binaries downloaded from Cisco's CDN
(`ciscobinary.openh264.org`).** Never compile OpenH264 ourselves for shipping, never commit the binary,
never bundle it in an installer — the endpoint installer must download it from Cisco at install time
(the Firefox model). `build.sh` fetches it for the dev box; header tag and binary version must match
(FreeRDP rejects the encoder on a major.minor mismatch and silently falls back to x264 — the launcher
puts the vendored lib dir on `LD_LIBRARY_PATH` so the fallback stays dead in dev too).

**Decode side (RESOLVED — was the last ship-blocker):** the binary used to *link* Ubuntu's
`libavcodec` (a GPL build that pulls in libx264 even when unused) for the camera's MJPG decode +
swscale. `build.sh` step 2d now vendors an **LGPL-only FFmpeg** built from source (no `--enable-gpl`,
no x264; decode-only: `mjpeg`+`h264` into `avutil`/`avcodec`/`swscale`) and links that instead —
the Linux equivalent of the Windows client's vcpkg LGPL swap. The vendored sonames differ from
Ubuntu's, so a misdeployed bundle fails loud rather than silently loading the system GPL libs.
Bundled-component notices live in `THIRD-PARTY-LICENSES.txt` (ship it next to the binaries).

## M0 — build proof (no custom code yet)

```bash
./build.sh
```
This builds vendored SDL3, then the trimmed FreeRDP `sdl3-freerdp`. Then run it against a test host to confirm NLA + a rendered desktop on a no-GPU box.

## M1 — the go/no-go

Benchmark **stock `sdl3-freerdp` vs guacd** on identical no-GPU hardware. If it wins (it should), proceed to fork/trim the client (M2) and wire our channels + WSS tunnel (M3). Only then add the H.264 layer.

