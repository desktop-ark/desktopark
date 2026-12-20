#!/usr/bin/env bash
# Copyright (C) 2026 RDD Software Inc.
# SPDX-License-Identifier: AGPL-3.0-only
#
# Build the in-browser RDP decoder (rdp-decoder.js + rdp-decoder.wasm): FreeRDP's
# RemoteFX-Progressive + ClearCodec decoders (decode.c) compiled to WebAssembly.
#
# Chain: OpenSSL 3.0 (FreeRDP's crypto backend) -> FreeRDP static libs from the
# repo's own FreeRDP/ -> decode.c linked into a MODULARIZE'd RdpDecoder module.
# Single-threaded: no SharedArrayBuffer, so the page needs no COOP/COEP headers.
#
# Output is copied to both consumers (both paths are git-ignored — never commit it):
#   web/public/wasm-rdp2/     the web app's in-browser view (connect/[id]/wasm-desktop.tsx)
#   rdp-bridge/deploy/web/    the rdp-bridge image (deploy/Dockerfile copies this dir)
#
# Recommended — the official emsdk image (pinned toolchain, path-neutral binary):
#   docker run --rm -v "$PWD":/src -w /src emscripten/emsdk:6.0.1 \
#     bash rdp-bridge/wasm-decoder/build.sh
# Or natively with emsdk 6.0.1 activated (source emsdk_env.sh). Also needs git,
# cmake, make and perl.
#
# Overrides: OPENSSL_REF (git tag), JOBS, WORK (scratch dir; delete it to rebuild deps).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
WORK=${WORK:-$HERE/build}
OPENSSL_REF=${OPENSSL_REF:-openssl-3.0.21}
JOBS=${JOBS:-$(nproc 2>/dev/null || echo 4)}

command -v emcc >/dev/null || {
  echo "emcc not found: activate emsdk (source emsdk_env.sh) or use the Docker command in this file's header" >&2
  exit 1
}

FREERDP_SRC=$REPO/FreeRDP
OSSL_SRC=$WORK/openssl
OSSL=$WORK/openssl-wasm
FRDP_BLD=$WORK/freerdp
mkdir -p "$WORK"

# Keep build-machine paths out of the binary.
PREFIX_MAP="-ffile-prefix-map=$REPO=. -ffile-prefix-map=$WORK=build"

# 1) OpenSSL 3.0 -> wasm32 static libs. Single-threaded to match the decoder.
if [ ! -f "$OSSL/lib/libcrypto.a" ]; then
  echo ">> OpenSSL $OPENSSL_REF"
  rm -rf "$OSSL_SRC" "$OSSL"
  git clone --depth 1 --branch "$OPENSSL_REF" https://github.com/openssl/openssl "$OSSL_SRC"
  (
    cd "$OSSL_SRC"
    # wasm32 is ILP32 -> linux-generic32.
    emconfigure ./Configure linux-generic32 \
      no-asm no-async no-engine no-dso no-afalgeng no-shared no-tests no-threads \
      no-ui-console -O2 \
      --cross-compile-prefix= --prefix="$OSSL" --openssldir="$OSSL/ssl"
    # Emscripten can't run the perl-built test binaries; build only libs + headers.
    emmake make -j"$JOBS" build_generated
    emmake make -j"$JOBS" libcrypto.a libssl.a
    emmake make install_dev
  )
fi

# 2) FreeRDP -> static libfreerdp3.a + libwinpr3.a (codecs only: no clients, no I/O backends).
echo ">> FreeRDP (wasm32, static, no threads)"
# Version comes from FreeRDP's own CMake default, not from git: this repo's .git
# (and its release tags) belong to DesktopArk, not FreeRDP.
emcmake cmake -S "$FREERDP_SRC" -B "$FRDP_BLD" -G "Unix Makefiles" \
  -DCMAKE_BUILD_TYPE=Release \
  -DUSE_VERSION_FROM_GIT_TAG=OFF -DUSE_GIT_FOR_REVISION=OFF \
  -DCMAKE_C_FLAGS="-DEMSCRIPTEN -msimd128 -O3 $PREFIX_MAP" \
  -DCMAKE_CXX_FLAGS="-DEMSCRIPTEN -msimd128 -O3 $PREFIX_MAP" \
  -DWITH_SIMD=OFF \
  -DBUILD_SHARED_LIBS=OFF \
  -DBUILD_TESTING=OFF \
  -DWITH_SERVER=OFF \
  -DWITH_SAMPLE=OFF \
  -DWITH_PLATFORM_SERVER=OFF \
  -DWITH_CLIENT_SDL=OFF -DWITH_CLIENT_SDL2=OFF -DWITH_CLIENT_SDL3=OFF \
  -DWITH_X11=OFF -DWITH_WAYLAND=OFF \
  -DWITH_FFMPEG=OFF -DWITH_SWSCALE=OFF -DWITH_CAIRO=OFF \
  -DWITH_ALSA=OFF -DWITH_PULSE=OFF -DWITH_OSS=OFF -DWITH_SNDIO=OFF \
  -DWITH_PCSC=OFF -DWITH_SMARTCARD_EMULATE=OFF \
  -DWITH_KRB5=OFF -DWITH_AAD=OFF -DWITH_WEBVIEW=OFF \
  -DWITH_FUSE=OFF -DWITH_LIBSYSTEMD=OFF \
  -DWITH_CUPS=OFF -DWITH_URBDRC=OFF -DCHANNEL_URBDRC=OFF \
  -DWITH_MANPAGES=OFF -DWITH_CCACHE=OFF -DWITH_CLANG_FORMAT=OFF \
  -DUSE_UNWIND=OFF \
  -DWITH_UNICODE_BUILTIN=ON \
  -DWITH_OPENSSL=ON -DWITH_MBEDTLS=OFF \
  -DOPENSSL_USE_STATIC_LIBS=ON \
  -DOPENSSL_INCLUDE_DIR="$OSSL/include" \
  -DOPENSSL_CRYPTO_LIBRARY="$OSSL/lib/libcrypto.a" \
  -DOPENSSL_SSL_LIBRARY="$OSSL/lib/libssl.a" \
  -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=BOTH
cmake --build "$FRDP_BLD" -j "$JOBS" --target freerdp winpr

# 3) Decoder module.
echo ">> rdp-decoder"
emcc -O3 -msimd128 $PREFIX_MAP -c "$HERE/wasm_compat.c" -o "$WORK/wasm_compat.o"
emcc -O3 -msimd128 $PREFIX_MAP "$HERE/decode.c" \
  -I"$FREERDP_SRC/include" -I"$FREERDP_SRC/winpr/include" \
  -I"$FRDP_BLD" -I"$FRDP_BLD/include" -I"$FRDP_BLD/winpr/include" \
  "$FRDP_BLD/libfreerdp/libfreerdp3.a" "$FRDP_BLD/winpr/libwinpr/libwinpr3.a" \
  "$OSSL/lib/libcrypto.a" \
  "$WORK/wasm_compat.o" \
  -sINITIAL_MEMORY=134217728 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=536870912 \
  -sEXPORTED_FUNCTIONS='["_decode_progressive","_decode_clear","_dec_malloc","_dec_free","_malloc","_free","_dec_surface_new","_dec_surface_fb","_dec_surface_w","_dec_surface_h","_dec_surface_progressive","_dec_surface_clear","_dec_surface_free","_dec_surface_dx0","_dec_surface_dy0","_dec_surface_dx1","_dec_surface_dy1","_dec_surface_uncompressed"]' \
  -sEXPORTED_RUNTIME_METHODS='["ccall","cwrap","HEAPU8","getValue"]' \
  -sMODULARIZE=1 -sEXPORT_NAME=RdpDecoder \
  -o "$WORK/rdp-decoder.js"

# Warn if a personal path still made it into the output (native builds under $HOME).
# /home/web_user is Emscripten's virtual-FS home directory, not a build-machine path.
if grep -aohE '/home/[A-Za-z0-9_.-]+|/Users/[A-Za-z0-9_.-]+' "$WORK/rdp-decoder.wasm" "$WORK/rdp-decoder.js" \
    | grep -qv '^/home/web_user$'; then
  echo "WARNING: a home-directory path is embedded in the output — prefer the Docker build" >&2
fi

# 4) Hand the output to both consumers.
for dest in "$REPO/web/public/wasm-rdp2" "$REPO/rdp-bridge/deploy/web"; do
  mkdir -p "$dest"
  cp "$WORK/rdp-decoder.js" "$WORK/rdp-decoder.wasm" "$dest/"
done
echo "rdp-decoder built -> web/public/wasm-rdp2/ and rdp-bridge/deploy/web/"
ls -la "$WORK/rdp-decoder.js" "$WORK/rdp-decoder.wasm" | awk '{print $5, $9}'
