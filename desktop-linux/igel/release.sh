#!/usr/bin/env bash
# release.sh — cut a versioned, signed .ipkg and upload it to blob. The blob is
# the handoff point: the UMS side pulls it from there (pull-igel.ps1) and imports it into
# UMS (Web App > Apps > Import App).
#
#   ./igel/release.sh 0.2.0        # new base version -> 0.2.0+1
#   ./igel/release.sh              # same base, bump build -> X.Y.Z+(N+1)
#   ./igel/release.sh 0.2.0 --no-upload
#
# Technical version follows the SDK convention X.Y.Z+N (public: "X.Y.Z BUILD N").
# The bump edits recipe/desktopark/app.json — commit it with the release.
# Uses the same SAS as publish.sh: IGEL_LAB_BLOB_SAS_URL in igel/.env.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"   # desktop-linux/igel
DL="$(cd "$HERE/.." && pwd)"
OUT="$DL/build-igel/out"
APPJSON="$HERE/recipe/desktopark/app.json"

BASE="${1:-}"
NO_UPLOAD=0
NO_BUMP=0
for a in "$@"; do
  [ "$a" = "--no-upload" ] && NO_UPLOAD=1
  [ "$a" = "--no-bump" ] && NO_BUMP=1
done
case "$BASE" in --*) BASE="" ;; esac

# ---- 1) bump version in app.json (python3: JSON-safe, no jq dependency) ------
# --no-bump: retry a failed release of the CURRENT app.json version as-is.
if [ "$NO_BUMP" = 1 ]; then
  TECH="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$APPJSON")"
else
TECH="$(python3 - "$APPJSON" "$BASE" <<'EOF'
import json, re, sys
path, base = sys.argv[1], sys.argv[2]
app = json.load(open(path))
m = re.match(r'^(\d+\.\d+\.\d+)\+(\d+)', app["version"]) or re.match(r'^(\d+\.\d+\.\d+)', app["version"])
cur_base = m.group(1)
cur_build = int(m.group(2)) if m.lastindex and m.lastindex >= 2 else 0
if base and base != cur_base:
    new_base, new_build = base, 1
else:
    new_base, new_build = cur_base, cur_build + 1
app["version"] = f"{new_base}+{new_build}"
app["public_version"] = f"{new_base} BUILD {new_build}"
json.dump(app, open(path, "w"), indent=2)
open(path, "a").write("\n")
print(app["version"])
EOF
)"
fi
echo "[1/4] version -> $TECH"

# ---- 2) rebuild bundle from current source -----------------------------------
echo "[2/4] bookworm rebuild..."
"$HERE/build-in-docker.sh"

# ---- 3) stage + igelpkg build (signs; tripwires run inside make-recipe) ------
echo "[3/4] packaging + signing..."
"$HERE/make-recipe.sh" "${TECH%%+*}"
IPKG="$OUT/desktopark-$TECH.ipkg"
[ -f "$IPKG" ] || { echo "FATAL: expected $IPKG after make-recipe"; exit 1; }

# ---- 4) upload versioned .ipkg (+ stable 'latest' alias) ---------------------
if [ "$NO_UPLOAD" = 1 ]; then
  echo "Done (no upload). $IPKG"
  exit 0
fi
if [ -f "$HERE/.env" ]; then set -a; . "$HERE/.env"; set +a; fi
: "${IGEL_LAB_BLOB_SAS_URL:?IGEL_LAB_BLOB_SAS_URL not set (env or igel/.env)}"
BASEURL="${IGEL_LAB_BLOB_SAS_URL%%\?*}"; BASEURL="${BASEURL%/}"
QS="?${IGEL_LAB_BLOB_SAS_URL#*\?}"
SHA="$(sha256sum "$IPKG" | cut -d' ' -f1)"
GITV="$(git -C "$DL" rev-parse --short HEAD 2>/dev/null || echo dev)"
echo "[4/4] uploading (version=$TECH git=$GITV sha256=$SHA)..."
for name in "desktopark-$TECH.ipkg" "desktopark-latest.ipkg"; do
  curl -sf -X PUT \
    -H "x-ms-blob-type: BlockBlob" \
    -H "x-ms-meta-sha256: $SHA" \
    -H "x-ms-meta-version: $TECH" \
    -H "x-ms-meta-git: $GITV" \
    --data-binary @"$IPKG" \
    "$BASEURL/igel/$name$QS" \
    || { echo "upload of $name failed - check SAS permissions/expiry"; exit 1; }
  echo "    uploaded $name"
done
echo "Released $TECH (sha256 $SHA)."
echo "UMS side: pull desktopark-$TECH.ipkg from the blob -> UMS Web App > Apps > Import App -> assign the new version to a device directory."
