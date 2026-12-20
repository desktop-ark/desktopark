#!/usr/bin/env bash
# Build the Path B bridge (native) against the existing desktop-linux FreeRDP
# build. No package installs — links the repo's own native libfreerdp 3.26.1.
set -euo pipefail

# Paths are overridable so the same script builds locally AND in the Docker
# build stage (where FreeRDP lives elsewhere). Defaults = local dev layout.
REPO=${REPO:-$(cd "$(dirname "$0")/.." && pwd)}
SRC=${SRC:-$REPO/FreeRDP}
BLD=${BLD:-$REPO/desktop-linux/build/freerdp}
HERE=$(cd "$(dirname "$0")" && pwd)

INCLUDES=(
  -I"$SRC/winpr/include"
  -I"$BLD/winpr/include"
  -I"$BLD"
  -I"$BLD/include"
  -I"$SRC/include"
)
DEFINES=( -DNONAMELESSUNION -D_FILE_OFFSET_BITS=64 -DWINPR_DEFINE_ATTR_NODISCARD )
LIBDIRS=(
  -L"$BLD/libfreerdp"
  -L"$BLD/client/common"
  -L"$BLD/winpr/libwinpr"
)
# rpath so the binary finds the repo's .so at runtime without LD_LIBRARY_PATH
RPATHS=(
  -Wl,-rpath,"$BLD/libfreerdp"
  -Wl,-rpath,"$BLD/client/common"
  -Wl,-rpath,"$BLD/winpr/libwinpr"
)

gcc -std=gnu11 -g -O2 -Wall -pthread \
  "${INCLUDES[@]}" "${DEFINES[@]}" \
  "$HERE/bridge.c" "$HERE/tf_channels.c" \
  "${LIBDIRS[@]}" "${RPATHS[@]}" \
  -lfreerdp-client3 -lfreerdp3 -lwinpr3 \
  -o "$HERE/rdp-bridge"

echo "BUILD_OK -> $HERE/rdp-bridge"
