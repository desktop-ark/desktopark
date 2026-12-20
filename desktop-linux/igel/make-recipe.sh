#!/usr/bin/env bash
# Stage the igelpkg recipe: static recipe files (igel/recipe/desktopark/) +
# the bookworm-built bundle (build-igel/bundle/, from build-in-docker.sh)
# -> build-igel/recipe/desktopark-<version>/ ready for `igelpkg build`.
#
#   ./igel/make-recipe.sh [version]      # default 0.1.0
#
# igelpkg comes from the IGEL SDK (App Creator Portal download: either the
# igelpkg.tar docker image, or the igel-build-tools-static + igelpkg .debs).
# If it's on PATH the package is built and signed here; otherwise the staged
# directory and the command to run are printed.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"   # desktop-linux/igel
DL="$(cd "$HERE/.." && pwd)"            # desktop-linux
VER="${1:-0.1.0}"
SRC="$HERE/recipe/desktopark"
BUNDLE="$DL/build-igel/bundle"
STAGE="$DL/build-igel/recipe/desktopark-$VER"

[ -d "$BUNDLE" ] || { echo "FATAL: $BUNDLE missing — run igel/build-in-docker.sh first"; exit 1; }

rm -rf "$STAGE"
mkdir -p "$STAGE"
cp -a "$SRC/." "$STAGE/"
mkdir -p "$STAGE/input/all/opt/desktopark"
cp -a "$BUNDLE/bin" "$BUNDLE/lib" "$STAGE/input/all/opt/desktopark/"
[ -d "$BUNDLE/assets" ] && cp -a "$BUNDLE/assets" "$STAGE/input/all/opt/desktopark/assets"
chmod +x "$STAGE/input/all/config/sessions/desktopark0" \
         "$STAGE/input/all/opt/desktopark/bin/"*

# LICENSE FILES: ship our AGPL text, the third-party notices and every full
# license text they reference (Apache-2.0, LGPL-2.1, Cisco OpenH264, egui fonts)
# inside the package, next to the binaries they cover.
mkdir -p "$STAGE/input/all/opt/desktopark/licenses"
cp "$DL/THIRD-PARTY-LICENSES.txt" "$STAGE/input/all/opt/desktopark/"
cp "$DL"/licenses/* "$STAGE/input/all/opt/desktopark/licenses/"

# LICENSING TRIPWIRE: the Cisco OpenH264 binary must never enter the package —
# endpoints fetch it from Cisco's CDN (fetch-openh264.sh), or the patent grant
# is void. build-in-docker.sh doesn't copy it, but never trust, always verify.
if find "$STAGE/input" -name "libopenh264*" | grep -q .; then
  echo "FATAL: Cisco OpenH264 binary found in the recipe payload — refusing to package"
  exit 1
fi

# SECRET TRIPWIRE: relay is server-brokered, so the fleet HMAC minting secret and
# RDP passwords must NEVER ship in the .ipkg. The device holds only a scoped
# DESKTOPARK_DEVICE_TOKEN, pushed to the writable partition by UMS. grep -I skips
# the ELF binaries (which reference the env-var NAMES as string literals) and
# only flags a text config file that carries an actual value.
# Match ASSIGNMENTS with a value on non-comment lines (`X=...`, `export X=...`)
# — mere mentions of the names in comments/docs are fine and expected.
SECRET_RE='^[[:space:]]*(export[[:space:]]+)?(TUNNEL_HMAC_SECRET|RDP_PASS)[[:space:]]*=.+'
if grep -rIlE "$SECRET_RE" "$STAGE/input" 2>/dev/null | grep -q .; then
  echo "FATAL: a secret (TUNNEL_HMAC_SECRET / RDP_PASS) is ASSIGNED in a text file in the recipe payload — refusing to package:"
  grep -rIlE "$SECRET_RE" "$STAGE/input"
  exit 1
fi

echo ">> Recipe staged at $STAGE"
# igelpkg ships as a docker image from the IGEL App Creator Portal (loaded as
# igelpkg:latest). GOTCHA: its entrypoint word-splits argv — pass the whole
# command as ONE string. Signed output lands in $STAGE/igelpkg.output/ and is
# copied up to build-igel/out/ (the staged dir is wiped on every re-stage).
if docker image inspect igelpkg:latest >/dev/null 2>&1; then
  docker run --rm -v "$STAGE":/data igelpkg:latest \
    "igelpkg build -r bookworm -a x64 -sp -sa"
  mkdir -p "$DL/build-igel/out"
  cp "$STAGE"/igelpkg.output/*.ipkg "$DL/build-igel/out/"
  echo ">> Signed package(s) in build-igel/out/:"
  ls -l "$DL/build-igel/out/"*.ipkg
elif command -v igelpkg >/dev/null; then
  (cd "$STAGE" && igelpkg build -r bookworm -a x64 -sp -sa)
else
  echo ">> igelpkg not available (need docker image igelpkg:latest or a local install). Build manually:"
  echo "     cd $STAGE && igelpkg build -r bookworm -a x64 -sp -sa"
fi
