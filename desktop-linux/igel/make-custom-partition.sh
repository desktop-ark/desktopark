#!/usr/bin/env bash
# CERT-FREE side door for isolated-lab smoke tests: package the IGEL bundle as
# an OS 12 Custom Partition payload (tar.bz2 + .inf). Custom Partitions bypass
# app signing entirely and are configured in the device's LOCAL Setup — no UMS,
# no certs. NOT the ship path (no session icon / systemd / App integration and
# factory reset wipes it): Build #1 still ships as the signed Custom App.
#
# Output: build-igel/out/desktopark-cp.tar.bz2 + desktopark-cp.inf
# Device Setup: System > System Customization > Custom Partition
#   - Partition: enable, size ~300M, mount point /custom/desktopark
#   - Download: URL to the .inf (host both files on any HTTP server in the lab,
#     e.g. `python3 -m http.server` next to them)
# After boot: open local terminal and run /custom/desktopark/run.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DL="$(cd "$HERE/.." && pwd)"
BUNDLE="$DL/build-igel/bundle"
OUT="$DL/build-igel/out"

# -b/--build: rebuild the bundle first, so a code change -> fresh tar is ONE
# command: ./igel/make-custom-partition.sh -b
if [ "${1:-}" = "-b" ] || [ "${1:-}" = "--build" ]; then
  "$HERE/build-in-docker.sh"
  shift
fi

# Version: explicit arg wins; otherwise auto-bump from the last .inf so the
# device's Custom Partition re-fetches on next boot.
if [ -n "${1:-}" ]; then
  VER="$1"
else
  LAST=0
  [ -f "$OUT/desktopark-cp.inf" ] && LAST="$(grep -oP 'version="\K[0-9]+' "$OUT/desktopark-cp.inf" || echo 0)"
  VER=$((LAST + 1))
fi

[ -d "$BUNDLE" ] || { echo "FATAL: $BUNDLE missing — run igel/build-in-docker.sh first"; exit 1; }
mkdir -p "$OUT"

STAGE="$(mktemp -d)"
cp -a "$BUNDLE/bin" "$BUNDLE/lib" "$STAGE/"
[ -d "$BUNDLE/assets" ] && cp -a "$BUNDLE/assets" "$STAGE/"
cp "$DL/igel/recipe/desktopark/input/all/opt/desktopark/bin/fetch-openh264.sh" "$STAGE/bin/"

# Manual starter for smoke tests (the recipe's session starter equivalent,
# with paths for the /custom mount instead of /services).
cat > "$STAGE/run.sh" <<'EOF'
#!/bin/bash
APP=/custom/desktopark
export LD_LIBRARY_PATH="$APP/lib:$APP/openh264${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export DESKTOPARK_DIRECT_ONLY=1
[ -f "$APP/openh264/libopenh264.so.7" ] || DESKTOPARK_OPENH264_DIR=$APP/openh264 "$APP/bin/fetch-openh264.sh" || true
cd "$APP"
exec "$APP/bin/launcher"
EOF
chmod +x "$STAGE/run.sh"

tar -C "$STAGE" -cjf "$OUT/desktopark-cp.tar.bz2" .
rm -rf "$STAGE"

cat > "$OUT/desktopark-cp.inf" <<EOF
[INFO]
[PART]
file="desktopark-cp.tar.bz2"
version="$VER"
EOF

echo ">> Custom Partition payload:"
ls -l "$OUT/desktopark-cp.tar.bz2" "$OUT/desktopark-cp.inf"
echo ">> Host both files over HTTP in the lab, point the device's Custom Partition"
echo ">> Download URL at .../desktopark-cp.inf, mount /custom/desktopark, reboot."
