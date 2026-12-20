#!/usr/bin/env bash
# run-prod-sim.sh — run the client the way a DEVICE runs it, on this workstation.
#
# Differs from run-bundle-local.sh, which is a dev convenience: that one runs the
# real binaries but with the dev tree's conn.env, dev OpenH264 and $PWD as the
# config dir. This stages the real DEVICE layout and executes the REAL session
# starter (recipe/.../desktopark0, via DESKTOPARK_PREFIX) — so what runs here is
# what runs in a lobby:
#
#   $ROOT/services/desktopark/opt/desktopark/{bin,lib,assets}   read-only payload
#   $ROOT/services_rw/desktopark/conn.env                       UMS-managed config
#   $ROOT/wfs/desktopark/conn.env                               (optional) the /wfs
#                                                               delivery fallback
#
# conn.env here must be PROD-SHAPED: the device token and optional prefills, and
# NOTHING else — no TUNNEL_HMAC_SECRET, no RDP_PASS. That is the whole point: if
# a flow only works because a dev secret is lying around, this catches it.
#
#   ./igel/run-prod-sim.sh            # run
#   ./igel/run-prod-sim.sh --reset    # wipe the staged root first (fresh device)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DL="$(cd "$HERE/.." && pwd)"
BUNDLE="$DL/build-igel/bundle"
ROOT="${DESKTOPARK_SIM_ROOT:-/tmp/desktopark-prodsim}"
STARTER="$HERE/recipe/desktopark/input/all/config/sessions/desktopark0"

[ -x "$BUNDLE/bin/launcher" ] || { echo "FATAL: no bundle — run igel/build-in-docker.sh"; exit 1; }

if [ "${1:-}" = "--reset" ]; then
  echo ">> wiping $ROOT"
  rm -rf "$ROOT"
fi

APP="$ROOT/services/desktopark/opt/desktopark"
RW="$ROOT/services_rw/desktopark"
mkdir -p "$APP" "$RW"

echo ">> staging payload -> $APP"
rm -rf "$APP/bin" "$APP/lib" "$APP/assets"
cp -a "$BUNDLE/bin" "$BUNDLE/lib" "$APP/"
[ -d "$BUNDLE/assets" ] && cp -a "$BUNDLE/assets" "$APP/assets"
# The starter calls this for the Cisco CDN fetch; it lives in the recipe, not the
# bundle, so stage it the way igelpkg would.
cp "$HERE/recipe/desktopark/input/all/opt/desktopark/bin/fetch-openh264.sh" "$APP/bin/"
chmod +x "$APP/bin/fetch-openh264.sh"

if [ ! -f "$RW/conn.env" ]; then
  cat >&2 <<EOF

  No config at $RW/conn.env

  Create it with the DEVICE token only — exactly what UMS pushes to a real
  endpoint (and nothing more):

      DESKTOPARK_DEVICE_TOKEN=<token from Dashboard > Settings > Device tokens>

  Optional prefills: RDP_HOST, RDP_PORT, RDP_USER, and RELAY_URL/MINT_URL/
  WORKSPACE_ID to point at a non-prod control plane.

EOF
  exit 1
fi

# Refuse to run with a dev secret present: that would silently re-enable the
# on-device self-mint path and this run would prove nothing about prod.
if grep -qE '^[[:space:]]*(export[[:space:]]+)?(TUNNEL_HMAC_SECRET|RDP_PASS)[[:space:]]*=.+' "$RW/conn.env"; then
  echo "FATAL: $RW/conn.env carries TUNNEL_HMAC_SECRET or RDP_PASS — a device never has those." >&2
  exit 1
fi
chmod 600 "$RW/conn.env"

echo ">> exec $(basename "$STARTER") with DESKTOPARK_PREFIX=$ROOT"
echo ">> launcher log: /tmp/desktopark-launcher.log   session log: /tmp/desktopark-conn.log"
export DESKTOPARK_PREFIX="$ROOT"
exec bash "$STARTER"
