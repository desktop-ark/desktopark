#!/bin/bash
# Fetch Cisco's prebuilt OpenH264 onto the endpoint's writable partition.
# LICENSING: Cisco's H.264 patent-pool grant applies ONLY when this exact binary
# is downloaded from Cisco's CDN by the endpoint — it must never ship inside the
# .ipkg or any installer. Version must match the vendored headers' major.minor
# (OPENH264_VER in build.sh) or FreeRDP rejects the encoder.
#
# INTEGRITY: downloaded over HTTPS and checked against a PINNED SHA-256 before it
# is moved into place. A mismatch is refused (fail closed), so a MITM or a
# tampered CDN object never reaches the RDP client. An already-present library is
# re-verified on every run and replaced if it doesn't match.
#
# OPT-OUT (Cisco's binary license: the user must be able to disable it):
# DESKTOPARK_OPENH264=0 in the environment, or in conn.env (/wfs or /services_rw),
# skips the fetch. The session starter and the launcher then also keep it off the
# loader path, so FreeRDP runs without OpenH264 (no camera H.264 encode).
set -euo pipefail
VER=2.5.0
SONAME=7
# SHA-256 of the DECOMPRESSED libopenh264-$VER-linux64.$SONAME.so. Cross-checked
# 2026-12-19 against Cisco's signed MD5 (libopenh264-2.5.0-linux64.7.so.signed.md5.txt
# = 71b6fbfe4878db611bf5785543c389fd). Bump together with VER.
SHA256=e17f533b41dae28682e118273e368d4c11bff945207a22363188102c28877b3d
URL="https://ciscobinary.openh264.org/libopenh264-$VER-linux64.$SONAME.so.bz2"
MAX_DOWNLOAD_BYTES=4194304   # compressed cap (Cisco's .bz2 is ~630 KB)
MAX_LIB_BYTES=8388608        # decompressed cap (Cisco's .so is ~1.7 MB)
# Default = Custom App rw partition; DESKTOPARK_OPENH264_DIR overrides (the
# cert-free Custom Partition smoke-test path uses /custom/desktopark/openh264).
DEST="${DESKTOPARK_OPENH264_DIR:-/services_rw/desktopark/openh264}"
LIB="$DEST/libopenh264.so.$SONAME"

openh264_disabled() {
  [ "${DESKTOPARK_OPENH264:-}" = "0" ] && return 0
  local f
  for f in /wfs/desktopark/conn.env /services_rw/desktopark/conn.env; do
    [ -f "$f" ] && grep -Eq "^[[:space:]]*(export[[:space:]]+)?DESKTOPARK_OPENH264=[\"']?0[\"']?[[:space:]]*$" "$f" && return 0
  done
  return 1
}

if openh264_disabled; then
  logger -t desktopark "OpenH264 disabled (DESKTOPARK_OPENH264=0): not fetching"
  exit 0
fi

lib_ok() { echo "$SHA256  $1" | sha256sum -c --status; }

if [ -f "$LIB" ]; then
  lib_ok "$LIB" && exit 0
  logger -t desktopark "OpenH264 at $LIB failed the SHA-256 pin: removing and re-fetching"
  rm -f "$LIB"
fi

mkdir -p "$DEST"
TMP="$LIB.tmp.$$"
trap 'rm -f "$TMP"' EXIT
curl -sfL --proto '=https' --proto-redir '=https' --max-time 120 --max-filesize "$MAX_DOWNLOAD_BYTES" "$URL" \
  | bunzip2 | head -c "$((MAX_LIB_BYTES + 1))" > "$TMP"
if [ "$(stat -c %s "$TMP")" -gt "$MAX_LIB_BYTES" ] || ! lib_ok "$TMP"; then
  logger -t desktopark "OpenH264 $VER REFUSED: SHA-256 mismatch or oversized download (expected $SHA256)"
  echo "OpenH264 $VER failed the SHA-256 pin; refusing to install it" >&2
  exit 1
fi
chmod 755 "$TMP"
mv "$TMP" "$LIB"
trap - EXIT
logger -t desktopark "OpenH264 $VER fetched from Cisco CDN (SHA-256 verified)"
