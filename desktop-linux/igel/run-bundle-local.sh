#!/usr/bin/env bash
# Smoke-test the IGEL bundle (build-igel/bundle) on the dev machine, mimicking
# the on-device starter script (recipe/desktopark/input/all/config/sessions/
# desktopark0): bundle libs + OpenH264 on the loader path, conn.env from cwd.
# Bookworm binaries run fine on newer-glibc hosts, so this validates the actual
# ship artifact locally — GL/Wayland-vs-X11/camera still need the real device.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DL="$(cd "$HERE/.." && pwd)"
BUNDLE="$DL/build-igel/bundle"
[ -x "$BUNDLE/bin/launcher" ] || { echo "FATAL: no bundle — run igel/build-in-docker.sh"; exit 1; }

# Dev stand-in for /services_rw/desktopark/openh264 (Cisco CDN fetch): the dev
# tree's copy, already downloaded by build.sh.
OPENH264="$DL/third_party/openh264/lib"
[ -f "$OPENH264/libopenh264.so.7" ] || echo "WARN: no local OpenH264 — camera encode will fail loud"

export LD_LIBRARY_PATH="$BUNDLE/lib:$OPENH264${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
cd "$DL"   # launcher finds conn.env in $PWD, same trick as the device starter
exec "$BUNDLE/bin/launcher"
