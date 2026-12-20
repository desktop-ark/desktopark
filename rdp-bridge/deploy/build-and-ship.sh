#!/usr/bin/env bash
# Build the bridge image on THIS box and save it to a portable file you can move
# to a clean prod / prod-sim box (which needs ONLY Docker — no repo, no toolchain).
#
#   ./build-and-ship.sh                # build + save to a .tar.gz file
#   ./build-and-ship.sh user@host      # ...and also pipe it there over SSH (if reachable)
#
# Uses `sg docker` so it works even if the docker group isn't active in your shell.
set -euo pipefail
IMAGE=${IMAGE:-rdp-bridge-wasm:latest}
REPO=${REPO:-$(cd "$(dirname "$0")/../.." && pwd)}
OUT=${OUT:-$REPO/rdp-bridge/deploy/rdp-bridge-wasm.tar.gz}
TARGET=${1:-}
D="sg docker -c"   # runs docker with the group applied; harmless if already active

echo "==> building $IMAGE (FreeRDP compile is cached after the first run)"
$D "docker build -f $REPO/rdp-bridge/deploy/Dockerfile -t $IMAGE $REPO"

if [ -n "$TARGET" ] && ssh -o BatchMode=yes -o ConnectTimeout=5 "$TARGET" true 2>/dev/null; then
  echo "==> $TARGET reachable — piping image over SSH (docker save | ssh | docker load)"
  $D "docker save $IMAGE | gzip" | ssh "$TARGET" 'gunzip | docker load'
  echo "==> loaded on $TARGET."
else
  [ -n "$TARGET" ] && echo "!! $TARGET not reachable from here — falling back to a file."
  echo "==> saving image -> $OUT"
  $D "docker save $IMAGE | gzip" > "$OUT"
  ls -lh "$OUT" | awk '{print "    "$5"  "$NF}'
  echo "==> move $OUT to your prod box (your usual way, e.g. via Windows), then there:"
  echo "      gunzip -c rdp-bridge-wasm.tar.gz | docker load"
fi

cat <<'EOF'
==> on the prod box (only Docker needed), from the deploy/ files:
      cp bridge.env.example bridge.env            # set RDP_HOST/USER/PASS
      docker compose -f docker-compose.dmz.yml up -d
EOF
