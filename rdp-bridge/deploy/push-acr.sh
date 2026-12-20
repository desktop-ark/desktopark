#!/usr/bin/env bash
# ============================================================================
# push-acr.sh — build the rdp-bridge-wasm image and push it to ACR.
#
# This is the "push half" of the fleet deploy. The DMZ boxes have no repo and no
# toolchain: they only ever run `docker compose pull && up -d` against the
# registry (see README-deploy.md). Nothing is copied over ssh.
#
#   ./push-acr.sh              # build + push :latest and a dated rollback tag
#   ./push-acr.sh --no-build   # push tags that are already built locally
#   ./push-acr.sh --tag 2026-07-25   # override the rollback tag
#
# The first build compiles FreeRDP and takes ~5-10 min; Docker layer-caches it,
# so later bridge-only changes rebuild in seconds.
#
# Every step fails loud. A half-pushed :latest is worse than no push at all.
# ============================================================================
set -euo pipefail

REGISTRY="${ACR_REGISTRY:?set ACR_REGISTRY to your container registry, e.g. myregistry.azurecr.io}"
IMAGE="${IMAGE_NAME:-rdp-bridge-wasm}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"

log()  { printf '[push-acr] %s\n' "$*"; }
die()  { printf '[push-acr] ERROR: %s\n' "$*" >&2; exit 1; }

# Docker may need the group applied in this shell (the `sg docker -c` idiom from
# build-and-ship.sh). Probe once and pick the working form rather than always
# wrapping — `sg` mangles quoting and makes failures hard to read.
if docker info >/dev/null 2>&1; then
  d() { docker "$@"; }
elif sg docker -c 'docker info' >/dev/null 2>&1; then
  log "using 'sg docker' (docker group not active in this shell)"
  d() { sg docker -c "docker $(printf '%q ' "$@")"; }
else
  die "cannot talk to the Docker daemon (tried directly and via 'sg docker')."
fi

BUILD=1
ROLLBACK_TAG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build)  BUILD=0 ;;
    --tag)       ROLLBACK_TAG="${2:-}"; [ -n "$ROLLBACK_TAG" ] || die "--tag needs a value"; shift ;;
    -h|--help)   sed -n '2,18p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *)           die "unknown argument: $1" ;;
  esac
  shift
done

# Dated tag by default so a rollback is always `image: <acr>/<img>:<date>` away.
# Suffixed with the short sha when the tree is a git checkout, so two pushes on
# the same day don't collide silently.
if [ -z "$ROLLBACK_TAG" ]; then
  ROLLBACK_TAG="$(date +%Y-%m-%d)"
  if sha="$(git -C "$REPO" rev-parse --short HEAD 2>/dev/null)"; then
    ROLLBACK_TAG="${ROLLBACK_TAG}-${sha}"
  fi
fi

LATEST="$REGISTRY/$IMAGE:latest"
PINNED="$REGISTRY/$IMAGE:$ROLLBACK_TAG"

# ---- warn on a dirty tree: the pushed image won't match any commit ----
if git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
  if ! git -C "$REPO" diff --quiet HEAD -- "$REPO/rdp-bridge" 2>/dev/null; then
    log "WARNING: rdp-bridge/ has uncommitted changes — the pushed image will not"
    log "         correspond to any commit. Ctrl-C now if that isn't deliberate."
    sleep 3
  fi
fi

# ---- 1. build ----
if [ "$BUILD" -eq 1 ]; then
  log "building $IMAGE (context=$REPO, FreeRDP compile is cached after the first run)"
  d build -f "$REPO/rdp-bridge/deploy/Dockerfile" -t "$IMAGE" "$REPO" \
    || die "docker build failed."
else
  log "--no-build: using the existing local $IMAGE"
  d image inspect "$IMAGE" >/dev/null 2>&1 || die "local image '$IMAGE' not found — drop --no-build."
fi

# ---- 2. tag ----
log "tagging -> $LATEST"
d tag "$IMAGE" "$LATEST"
log "tagging -> $PINNED"
d tag "$IMAGE" "$PINNED"

# ---- 3. push ----
# The pinned tag goes FIRST. If the push dies partway, the rollback target
# exists before :latest starts moving.
log "pushing $PINNED ..."
d push "$PINNED" || die "push of $PINNED failed — run: docker login $REGISTRY"
log "pushing $LATEST ..."
d push "$LATEST" || die "push of $LATEST failed — run: docker login $REGISTRY"

DIGEST="$(d image inspect "$LATEST" --format '{{index .RepoDigests 0}}' 2>/dev/null || echo '?')"

cat <<EOF

[push-acr] done.
    latest   $LATEST
    rollback $PINNED
    digest   $DIGEST

On each DMZ box (no repo, no toolchain needed):
    cd /opt/rdp-bridge && docker compose pull && docker compose up -d
    docker logs --tail 20 rdp-bridge-wasm     # expect: JWE=on devJWS=off envTarget=off
    ss -lntp | grep 8090                      # MUST be 127.0.0.1:8090, never 0.0.0.0

Rollback: set image: to $PINNED in docker-compose.yml, then 'docker compose up -d'.
EOF
