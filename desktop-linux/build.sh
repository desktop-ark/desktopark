#!/usr/bin/env bash
# Build the trimmed FreeRDP SDL3 client for desktop-linux (cross-platform: IGEL/Ubuntu + Windows).
# Audio note: FFmpeg is on for the *camera* (video) only — WITH_DSP_FFMPEG=OFF keeps audio on FreeRDP's
# built-in codecs; the FFmpeg AAC path churned (NaN/Inf) and clipped the ~0.5s sound onset.
# WITH_VAAPI_H264_ENCODING=OFF: camera encode runs software OpenH264 (HW_ACCEL is FALSE in code anyway),
# so the experimental VAAPI path was unused noise — revisit if IGEL CPU headroom during calls gets tight.
# Reuses the cmake/gcc/make toolchain — installs NO system packages.
# Prereqs on the dev machine:
#   sudo apt install cmake libssl-dev                       # render baseline (M0)
#   sudo apt install libpulse-dev libasound2-dev libv4l-dev libusb-1.0-0-dev   # speaker+mic (rdpsnd/audin) + camera capture (rdpecam v4l/libusb)
#   sudo apt install nasm                                    # OPTIONAL: SIMD asm in the vendored FFmpeg (2d); without it decode is plain C
# (No libopenh264-dev needed: step 2c vendors the OpenH264 headers + Cisco CDN binary — see licensing note above.)
# (No FFmpeg dev packages needed — and Ubuntu's MUST NOT be linked: step 2d vendors an LGPL-only FFmpeg.)
# Camera codec note: rdpecam transcodes the webcam MJPG -> H.264 (~1-2 Mbps, fits the tunnel) instead of raw
# MJPG (~10-20 Mbps, saturates it). The MJPG *decode* + pixel conversion use FreeRDP's FFmpeg video pipeline
# (freerdp_video_*, gated on swscale+avutil); the H.264 *encode* goes through h264_context_new, whose subsystem
# priority is OpenH264 > libavcodec — so with WITH_OPENH264 on, the camera encodes via OpenH264 (BSD-2), NOT
# libx264 (GPL). LICENSING: this is deliberate. libx264 via Ubuntu's GPL libavcodec is not shippable in a
# client we distribute in binary form, and Cisco's prebuilt OpenH264 binary carries Cisco's H.264 patent-pool coverage — but
# ONLY when the binary is downloaded from Cisco's CDN (ciscobinary.openh264.org), never compiled or bundled
# by us. WITH_OPENH264_LOADING=ON keeps it out of our link: FreeRDP dlopens libopenh264.so.7 at runtime
# (falls back to libavcodec/x264 if absent — fine for dev, NOT for shipping). The vendored headers version
# must match the runtime binary's major.minor (FreeRDP rejects the encoder on mismatch).
# The former ship-blocker (linking Ubuntu's GPL libavcodec) is RESOLVED by step 2d: we build FFmpeg from
# source WITHOUT --enable-gpl (decode-only: avutil+avcodec+swscale, no x264 anywhere) and link that —
# mirroring the Windows client's vcpkg LGPL FFmpeg swap. See THIRD-PARTY-LICENSES.txt for the notices.
# (gcc/make/pkg-config/zlib assumed present.)
# Without the A/V packages the build still succeeds but rdpsnd/audin fall back to OSS (dead on Ubuntu 24.04)
# and the rdpecam camera channel is compiled out entirely — i.e. no speaker, mic, or camera.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
FREERDP_SRC="$ROOT/FreeRDP"                 # already vendored at repo root
SDL_SRC="$HERE/third_party/SDL"             # SDL3 vendored here (not in apt on Ubuntu 24.04)
SDL_PREFIX="$HERE/build/sdl3-prefix"        # local SDL3 install prefix (no system install)
JOBS="$(nproc 2>/dev/null || echo 4)"

# Pinned to the exact commit the shipping bundle was validated with (SDL 3.2.31-dev,
# release-3.2.x branch @ 2026-07). No release tag exists for this micro version —
# pin the SHA, not the moving branch. Bump deliberately, then re-run the smoke test.
SDL_REF="${SDL_REF:-402fc52af4e731184ad6a704068b5ccd27d8f1b8}"

# 1) Vendor SDL3 from source (no system package).
if [ ! -d "$SDL_SRC/.git" ] && [ ! -f "$SDL_SRC/CMakeLists.txt" ]; then
  echo ">> Fetching SDL3 @ $SDL_REF into $SDL_SRC"
  git init -q "$SDL_SRC"
  git -C "$SDL_SRC" remote add origin https://github.com/libsdl-org/SDL
  git -C "$SDL_SRC" fetch --depth 1 origin "$SDL_REF"
  git -C "$SDL_SRC" checkout -q FETCH_HEAD
fi

# 2) Build SDL3 -> local prefix (shared lib; switch to -DSDL_STATIC=ON for IGEL bundling later).
echo ">> Building SDL3"
cmake -B "$HERE/build/sdl" -S "$SDL_SRC" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$SDL_PREFIX" \
  -DSDL_SHARED=ON -DSDL_STATIC=OFF
cmake --build "$HERE/build/sdl" -j "$JOBS"
cmake --install "$HERE/build/sdl"

# 2b) Vendor SDL3_ttf into the SAME prefix. The SDL3 client's dialogs
#     (credentials / certificate trust) hard-require it. Self-contained:
#     bundle freetype, skip harfbuzz + plutosvg (dialog text is basic Latin,
#     no complex shaping) so we don't drag in system libs.
SDL_TTF_SRC="$HERE/third_party/SDL_ttf"
# Pinned commit (SDL_ttf 3.2.3-dev, past release-3.2.2) — same rationale as SDL_REF.
# Submodule revisions (freetype etc.) are pinned by this commit's gitlinks.
SDL_TTF_REF="${SDL_TTF_REF:-f408ee63f89dd3483d5f2d974854d13c96366a2a}"
if [ ! -e "$SDL_TTF_SRC/CMakeLists.txt" ]; then
  echo ">> Fetching SDL3_ttf @ $SDL_TTF_REF into $SDL_TTF_SRC"
  git init -q "$SDL_TTF_SRC"
  git -C "$SDL_TTF_SRC" remote add origin https://github.com/libsdl-org/SDL_ttf
  git -C "$SDL_TTF_SRC" fetch --depth 1 origin "$SDL_TTF_REF"
  git -C "$SDL_TTF_SRC" checkout -q FETCH_HEAD
  git -C "$SDL_TTF_SRC" submodule update --init --recursive --depth 1
fi
echo ">> Building SDL3_ttf (vendored freetype, no harfbuzz)"
cmake -B "$HERE/build/sdl_ttf" -S "$SDL_TTF_SRC" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$SDL_PREFIX" \
  -DCMAKE_PREFIX_PATH="$SDL_PREFIX" \
  -DBUILD_SHARED_LIBS=ON \
  -DSDLTTF_VENDORED=ON -DSDLTTF_HARFBUZZ=OFF -DSDLTTF_PLUTOSVG=OFF -DSDLTTF_SAMPLES=OFF
cmake --build "$HERE/build/sdl_ttf" -j "$JOBS"
cmake --install "$HERE/build/sdl_ttf"

# 2c) Vendor OpenH264: headers (BSD-2, from source at a pinned tag) + Cisco's prebuilt binary for the
#     SAME version (dev/runtime only — dlopen'd, never linked). Header tag and binary version MUST stay
#     in lockstep: FreeRDP's encoder refuses a runtime lib whose major.minor differs from the headers.
#     The Cisco binary must come from ciscobinary.openh264.org for the patent grant to apply — do NOT
#     compile openh264 ourselves and do NOT redistribute the binary in any installer; endpoints fetch it
#     from Cisco at install time.
OPENH264_VER="${OPENH264_VER:-2.5.0}"
OPENH264_SONAME="${OPENH264_SONAME:-7}"          # soname suffix of Cisco's linux64 build for this version
# SHA-256 of Cisco's DECOMPRESSED linux64 .so for this version (cross-checked against Cisco's
# signed MD5). Overriding OPENH264_VER requires a matching OPENH264_SHA256 - never an unpinned fetch.
if [ "$OPENH264_VER" = "2.5.0" ] && [ "$OPENH264_SONAME" = "7" ]; then
  OPENH264_SHA256="${OPENH264_SHA256:-e17f533b41dae28682e118273e368d4c11bff945207a22363188102c28877b3d}"
fi
: "${OPENH264_SHA256:?set OPENH264_SHA256 to the SHA-256 of the Cisco libopenh264-$OPENH264_VER-linux64.$OPENH264_SONAME.so}"
OPENH264_DIR="$HERE/third_party/openh264"
if [ ! -f "$OPENH264_DIR/include/wels/codec_api.h" ]; then
  echo ">> Vendoring OpenH264 v$OPENH264_VER headers"
  OPENH264_SRC="$(mktemp -d)"
  git clone --depth 1 --branch "v$OPENH264_VER" https://github.com/cisco/openh264 "$OPENH264_SRC"
  mkdir -p "$OPENH264_DIR/include/wels"
  cp "$OPENH264_SRC"/codec/api/wels/codec_api.h "$OPENH264_SRC"/codec/api/wels/codec_app_def.h \
     "$OPENH264_SRC"/codec/api/wels/codec_def.h "$OPENH264_SRC"/codec/api/wels/codec_ver.h \
     "$OPENH264_DIR/include/wels/"
  cp "$OPENH264_SRC/LICENSE" "$OPENH264_DIR/include/LICENSE"
  rm -rf "$OPENH264_SRC"
fi
if [ ! -f "$OPENH264_DIR/lib/libopenh264.so.$OPENH264_SONAME" ]; then
  echo ">> Fetching Cisco OpenH264 v$OPENH264_VER binary (dev runtime; NOT redistributable by us)"
  mkdir -p "$OPENH264_DIR/lib"
  OH264_TMP="$OPENH264_DIR/lib/libopenh264.so.$OPENH264_SONAME.tmp"
  curl -sfL --proto '=https' --proto-redir '=https' \
    "https://ciscobinary.openh264.org/libopenh264-$OPENH264_VER-linux64.$OPENH264_SONAME.so.bz2" \
    | bunzip2 > "$OH264_TMP"
  if ! echo "$OPENH264_SHA256  $OH264_TMP" | sha256sum -c --status; then
    rm -f "$OH264_TMP"
    echo "FATAL: Cisco OpenH264 v$OPENH264_VER failed the pinned SHA-256 (OPENH264_SHA256) - refusing it" >&2
    exit 1
  fi
  mv "$OH264_TMP" "$OPENH264_DIR/lib/libopenh264.so.$OPENH264_SONAME"
  chmod +x "$OPENH264_DIR/lib/libopenh264.so.$OPENH264_SONAME"
  ln -sf "libopenh264.so.$OPENH264_SONAME" "$OPENH264_DIR/lib/libopenh264.so"  # satisfies cmake find_library; never linked
fi

# 2d) Vendor FFmpeg (LGPL-ONLY build) — the licensing counterpart to 2c. Ubuntu's libavcodec is a GPL
#     build (bundles libx264), and linking a GPL-built library GPL-taints the whole client even though
#     our encode path never calls x264. So we compile FFmpeg from source WITHOUT --enable-gpl (FFmpeg
#     defaults to LGPL-2.1) and link THAT — the Linux equivalent of the Windows client's vcpkg swap.
#     Decode-only and trimmed to exactly what FreeRDP links (FindFFmpeg: avutil + avcodec + swscale):
#     mjpeg (camera MJPG decode) + h264 (desktop AVC/GFX decode fallback — primary decode/encode is
#     OpenH264, see 2c; FFmpeg has NO LGPL H.264 encoder, so a missing openh264.so now fails loud
#     instead of silently regressing to x264).
#     Without nasm/yasm this builds --disable-x86asm (plain C, no SIMD) — fine for a 720p webcam;
#     `sudo apt install nasm` and delete third_party/ffmpeg to rebuild with asm if CPU gets tight.
FFMPEG_TAG="${FFMPEG_TAG:-n7.1.1}"
FFMPEG_DIR="$HERE/third_party/ffmpeg"
if [ ! -f "$FFMPEG_DIR/lib/pkgconfig/libavcodec.pc" ]; then
  echo ">> Vendoring FFmpeg $FFMPEG_TAG (LGPL-only, decode-only: mjpeg + h264)"
  X86ASM_FLAG=""
  if ! command -v nasm >/dev/null && ! command -v yasm >/dev/null; then
    echo "   (nasm/yasm not found -> --disable-x86asm: C-only decode; install nasm for SIMD)"
    X86ASM_FLAG="--disable-x86asm"
  fi
  FFMPEG_SRC="$(mktemp -d)"
  git clone --depth 1 --branch "$FFMPEG_TAG" https://github.com/FFmpeg/FFmpeg "$FFMPEG_SRC"
  (
    cd "$FFMPEG_SRC"
    # Decoders stay ALL-ON, everything else off. A stricter --disable-everything
    # + --enable-decoder=mjpeg,h264 build LINKS but leaves libavcodec with
    # undefined symbols (the h264 decoder's film-grain helpers are only compiled
    # in when av1/hevc are enabled — configure's dependency graph has gaps for
    # minimal builds; seen: ff_aom_uninit_film_grain_params). --disable-autodetect
    # keeps external libs out entirely, so decoders needing them drop out and the
    # bundle stays self-contained; this mirrors vcpkg's full-decoder LGPL build.
    ./configure \
      --prefix="$FFMPEG_DIR" \
      --enable-shared --disable-static \
      --disable-programs --disable-doc --disable-debug \
      --disable-avdevice --disable-avformat --disable-avfilter \
      --disable-swresample --disable-postproc --disable-network \
      --disable-encoders --disable-muxers --disable-demuxers \
      --disable-protocols --disable-devices --disable-filters \
      --disable-bsfs --disable-hwaccels --disable-autodetect \
      $X86ASM_FLAG
    make -j "$JOBS"
    make install
  )
  rm -rf "$FFMPEG_SRC"
  # Paranoia: an LGPL build must never reference x264 or admit to --enable-gpl.
  if ldd "$FFMPEG_DIR"/lib/libavcodec.so* 2>/dev/null | grep -q x264 || \
     strings "$FFMPEG_DIR"/lib/libavcodec.so.* | grep -q -- --enable-gpl; then
    echo "FATAL: vendored FFmpeg looks GPL-tainted — refusing to continue"
    exit 1
  fi
fi
# Steer FreeRDP's FindFFmpeg (pkg-config driven) at the vendored build. A build dir
# that was ever configured against the system FFmpeg has those paths CACHED — wipe
# it so the LGPL build is actually picked up.
export PKG_CONFIG_PATH="$FFMPEG_DIR/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
if [ -f "$HERE/build/freerdp/CMakeCache.txt" ] && \
   grep -q "AVCODEC_LIBRARIES.*=/usr/" "$HERE/build/freerdp/CMakeCache.txt"; then
  echo ">> build/freerdp was configured against the system (GPL) FFmpeg — reconfiguring clean"
  rm -rf "$HERE/build/freerdp"
fi

# 3) Build trimmed FreeRDP + the SDL3 client, pointed at our local SDL3.
#    Everything we don't need is OFF. GFX H.264 is ON: the launcher's H.264 codec
#    option advertises AVC444, decoded via OpenH264/our LGPL FFmpeg (server falls
#    back to progressive when it can't do AVC, so the default path is unchanged).
#    A/V PoC channels ON: rdpsnd+audin via PulseAudio/ALSA (speaker+mic), rdpecam via V4L (camera).
#    These default to whatever the auto-detect finds, so we force them ON to fail loudly if a dev
#    package is missing rather than silently shipping a binary with no working audio/camera.
echo ">> Configuring FreeRDP (trimmed + A/V)"
cmake -B "$HERE/build/freerdp" -S "$FREERDP_SRC" \
  -DCMAKE_BUILD_TYPE=Release \
  -DUSE_VERSION_FROM_GIT_TAG=OFF -DUSE_GIT_FOR_REVISION=OFF \
  -DWITH_VERBOSE_WINPR_ASSERT=OFF \
  -DCMAKE_PREFIX_PATH="$SDL_PREFIX" \
  -DWITH_CLIENT_SDL=ON -DWITH_CLIENT_SDL3=ON -DWITH_CLIENT_SDL2=OFF \
  -DWITH_SERVER=OFF -DWITH_SHADOW=OFF -DWITH_SAMPLE=OFF \
  -DWITH_X11=OFF -DWITH_WAYLAND=OFF \
  -DWITH_GFX_H264=ON \
  -DWITH_PULSE=ON -DWITH_ALSA=ON \
  -DCHANNEL_RDPECAM_CLIENT=ON \
  -DWITH_FFMPEG=ON -DWITH_VIDEO_FFMPEG=ON -DWITH_SWSCALE=ON \
  -DWITH_DSP_FFMPEG=OFF -DWITH_VAAPI_H264_ENCODING=OFF \
  -DWITH_OPENH264=ON -DWITH_OPENH264_LOADING=ON -DOPENH264_ROOT="$OPENH264_DIR" \
  -DWITH_KRB5=OFF \
  -DWITH_UNICODE_BUILTIN=ON \
  -DCHANNEL_PRINTER=OFF -DWITH_CUPS=OFF -DWITH_FUSE=OFF \
  -DCHANNEL_URBDRC=OFF

echo ">> Building sdl3-freerdp"
cmake --build "$HERE/build/freerdp" --target sdl3-freerdp -j "$JOBS"

echo ">> Done. Binary:"
# NOTE: the cmake TARGET is sdl3-freerdp but the output FILE is sdl-freerdp.
find "$HERE/build/freerdp" -name 'sdl*-freerdp' -type f 2>/dev/null || \
  echo "   (search build/freerdp for the sdl-freerdp binary)"
echo ">> Licensing check (must print the vendored third_party/ffmpeg paths, and no x264):"
SDL_BIN="$(find "$HERE/build/freerdp" -name 'sdl*-freerdp' -type f 2>/dev/null | head -1)"
if [ -n "$SDL_BIN" ]; then
  ldd "$SDL_BIN" | grep -E "avcodec|avutil|swscale|x264" || true
fi
echo ">> NOTE: manual runs need the vendored libs on the loader path (the launcher sets this itself):"
echo "     LD_LIBRARY_PATH=$FFMPEG_DIR/lib:$OPENH264_DIR/lib"
