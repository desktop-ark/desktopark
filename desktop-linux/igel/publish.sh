#!/usr/bin/env bash
# publish.sh — DEV iteration loop for the IGEL lab, straight from the build box:
#
#   code change -> ./igel/publish.sh -> bookworm rebuild -> CP tar (version
#   auto-bump) -> Azure Blob via SAS (REST PUT, no az login) -> reboot IGEL
#
# One-time setup: create igel/.env (gitignored) with the container SAS
# (Create+Write):
#   IGEL_LAB_BLOB_SAS_URL='https://<acct>.blob.core.windows.net/<container>?sv=...&sig=...'
#
# The device's Custom Partition Download URL points at .../desktopark-cp.inf.
# NOTE: the .inf references the tar by relative name (no SAS carried over), so
# for device-direct fetch the container needs public READ; otherwise mirror the
# two blobs onto the lab HTTP host.
#
#   ./igel/publish.sh              # build + package + upload
#   ./igel/publish.sh --no-upload  # stop after the tar
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"   # desktop-linux/igel
DL="$(cd "$HERE/.." && pwd)"
OUT="$DL/build-igel/out"

echo "[1/2] build + package (version auto-bump)..."
"$HERE/make-custom-partition.sh" -b
VER="$(grep -oP 'version="\K[0-9]+' "$OUT/desktopark-cp.inf")"

if [ "${1:-}" = "--no-upload" ]; then
  echo "Done (no upload). cp-version $VER in $OUT"
  exit 0
fi

# Load .env (a pre-set env var wins). The SAS is a secret: never echo the URL;
# on failure report only the file and likely cause.
if [ -f "$HERE/.env" ]; then set -a; . "$HERE/.env"; set +a; fi
: "${IGEL_LAB_BLOB_SAS_URL:?IGEL_LAB_BLOB_SAS_URL not set (env or igel/.env)}"
BASE="${IGEL_LAB_BLOB_SAS_URL%%\?*}"; BASE="${BASE%/}"
QS="?${IGEL_LAB_BLOB_SAS_URL#*\?}"

SHA="$(sha256sum "$OUT/desktopark-cp.tar.bz2" | cut -d' ' -f1)"
GITV="$(git -C "$DL" rev-parse --short HEAD 2>/dev/null || echo dev)"
echo "[2/2] uploading (cp-version=$VER git=$GITV sha256=$SHA)..."

# Order matters: tar FIRST, inf LAST — the inf's version bump is the re-fetch
# trigger and must never point at a tar that isn't uploaded yet.
for f in desktopark-cp.tar.bz2 desktopark-cp.inf; do
  curl -sf -X PUT \
    -H "x-ms-blob-type: BlockBlob" \
    -H "x-ms-meta-sha256: $SHA" \
    -H "x-ms-meta-version: $GITV" \
    --data-binary @"$OUT/$f" \
    "$BASE/igel/$f$QS" \
    || { echo "upload of $f failed - check SAS permissions/expiry"; exit 1; }
  echo "    uploaded $f"
done
echo "Published cp-version $VER. Reboot the IGEL to pick it up."
