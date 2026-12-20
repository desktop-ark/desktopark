#!/usr/bin/env bash
# Build the DesktopArk Android APK inside WSL.
#
#   wsl -d Ubuntu -- bash /mnt/<drive>/<path-to-repo>/desktop-windows/android/build.sh [out.apk]
#
# Mirrors desktop-windows + FreeRDP onto WSL-native disk (fast FS, Linux
# node_modules — never touches the Windows node_modules), then runs the Tauri
# Android build. Native ABIs come from gen/android/gradle.properties (arkAbis).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
WORK="$HOME/src/desktopark"
OUT="${1:-$REPO/desktop-windows/android/desktopark-debug.apk}"
TARGET="${ANDROID_TARGET:-x86_64}"

source "$HERE/env.sh"

mkdir -p "$WORK"
rsync -a --delete \
  --exclude node_modules/ --exclude dist/ --exclude src-tauri/target/ \
  --exclude src-tauri/bin/ --exclude src-tauri/bin-backup/ \
  --exclude 'src-tauri/gen/android/**/build/' --exclude 'src-tauri/gen/android/.gradle/' \
  --exclude 'src-tauri/gen/android/**/.cxx/' --exclude 'src-tauri/gen/android/local.properties' \
  --exclude 'src-tauri/gen/android/app/src/main/jniLibs/' --exclude 'android/*.apk' \
  "$REPO/desktop-windows/" "$WORK/desktop-windows/"
rsync -a --delete \
  --exclude 'client/Android/Studio/**/build/' --exclude 'client/Android/Studio/.gradle/' \
  --exclude 'client/Android/Studio/**/.cxx/' \
  --exclude 'client/Android/Studio/freeRDPCore/src/main/cpp/external/' \
  --exclude 'client/Android/Studio/freeRDPCore/src/main/jniLibs/' \
  --exclude 'client/Android/Studio/local.properties' \
  "$REPO/FreeRDP/" "$WORK/FreeRDP/"

cd "$WORK/desktop-windows"
# autocrlf checkouts give gradlew CRLF endings; Linux bash can't run that.
sed -i 's/\r$//' src-tauri/gen/android/gradlew && chmod +x src-tauri/gen/android/gradlew
echo "sdk.dir=$ANDROID_HOME" > src-tauri/gen/android/local.properties

# Linux node_modules, installed only in the WSL mirror, only when the lockfile changes.
if ! cmp -s package-lock.json node_modules/.ark-lock 2>/dev/null; then
  npm ci --no-audit --no-fund
  cp package-lock.json node_modules/.ark-lock
fi

npx tauri android build --debug --target "$TARGET" --apk

APK="$(find src-tauri/gen/android/app/build/outputs/apk -name '*.apk' | head -1)"
[ -n "$APK" ] || { echo "no APK produced" >&2; exit 1; }
cp "$APK" "$OUT"
echo "APK -> $OUT"
