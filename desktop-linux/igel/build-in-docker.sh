#!/usr/bin/env bash
# Build desktop-linux for IGEL OS 12 inside a Debian bookworm container
# (see Dockerfile.build for why bookworm). The host dev build (build/, target/)
# is untouched: sources are copied into a named docker volume, built there, and
# only artifacts come back out to desktop-linux/build-igel/.
#
#   ./igel/build-in-docker.sh          # incremental (volume persists)
#   ./igel/build-in-docker.sh --fresh  # wipe the work volume first
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"   # desktop-linux/igel
DL="$(cd "$HERE/.." && pwd)"            # desktop-linux
ROOT="$(cd "$DL/.." && pwd)"            # repo root
IMG=desktopark-igel-build
VOL=desktopark-igel-work
OUT="$DL/build-igel"
mkdir -p "$OUT"

if [ "${1:-}" = "--fresh" ]; then
  docker volume rm -f "$VOL" >/dev/null 2>&1 || true
fi

echo ">> Building toolchain image ($IMG)"
docker build -t "$IMG" -f "$HERE/Dockerfile.build" "$HERE"
docker volume create "$VOL" >/dev/null

echo ">> Building in container (work volume: $VOL)"
docker run --rm -v "$VOL":/work -v "$ROOT":/src:ro -v "$OUT":/out \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "$IMG" bash -euo pipefail -c '
  export CARGO_HOME=/work/.cargo   # persist crate cache across runs
  mkdir -p "$CARGO_HOME"

  echo ">> Syncing sources into work volume"
  rsync -a --delete /src/FreeRDP/ /work/FreeRDP/
  # build/, target/, and the vendored-artifact dirs (ffmpeg, openh264) are
  # host-arch outputs — excluded here and rebuilt inside the container.
  rsync -a --delete \
    --exclude /build --exclude /build-igel --exclude /target \
    --exclude /third_party/ffmpeg --exclude /third_party/openh264 \
    --exclude /igel \
    /src/desktop-linux/ /work/desktop-linux/

  echo ">> build.sh (SDL3 + SDL_ttf + OpenH264 + LGPL FFmpeg + FreeRDP)"
  bash /work/desktop-linux/build.sh

  echo ">> cargo build (launcher + conn)"
  cd /work/desktop-linux && cargo build --release --bins

  echo ">> Assembling bundle -> /out/bundle"
  DEST=/out/bundle
  rm -rf "$DEST"; mkdir -p "$DEST/bin" "$DEST/lib"
  SDL_BIN="$(find /work/desktop-linux/build/freerdp -name "sdl*-freerdp" -type f -print -quit)"
  cp "$SDL_BIN" "$DEST/bin/"
  find /work/desktop-linux/target/release -maxdepth 1 -type f -executable \
    ! -name "*.so" ! -name "*.d" -exec cp {} "$DEST/bin/" \;
  cp -a /work/desktop-linux/build/sdl3-prefix/lib/libSDL3*.so* "$DEST/lib/" 2>/dev/null || true
  cp -a /work/desktop-linux/third_party/ffmpeg/lib/lib*.so* "$DEST/lib/"
  # FreeRDP builds shared libs (winpr/freerdp/client); ship them next to the binary
  find /work/desktop-linux/build/freerdp -name "lib*.so*" \( -type f -o -type l \) \
    -exec cp -a {} "$DEST/lib/" \;
  [ -d /work/desktop-linux/assets ] && cp -a /work/desktop-linux/assets "$DEST/assets"
  cp /work/desktop-linux/THIRD-PARTY-LICENSES.txt "$DEST/"

  echo ">> Stripping bundle binaries (prod artifact; unstripped copies stay in the work volume)"
  strip "$DEST"/bin/*
  find "$DEST/lib" -maxdepth 1 -name "*.so*" -type f -exec strip --strip-unneeded {} +

  echo ">> ldd report -> /out/ldd-report.txt"
  { for b in "$DEST"/bin/*; do
      echo "=== $b"; ldd "$b" || true; echo
    done } > /out/ldd-report.txt

  echo ">> glibc/OpenSSL versions in this rootfs (device must be >= these):"
  # sed (not head) — head closing the pipe early SIGPIPEs ldd under pipefail
  ldd --version | sed -n 1p
  dpkg -s libssl3 2>/dev/null | grep ^Version || true

  chown -R "$HOST_UID:$HOST_GID" /out
'
echo ">> Done. Artifacts in $OUT/bundle, dependency report in $OUT/ldd-report.txt"
