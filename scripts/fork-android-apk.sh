#!/usr/bin/env bash
# TemMax/t3code fork only: builds the signed Android APK from the current checkout.
# Replaces apps/mobile/android.
#
#   scripts/fork-android-apk.sh --version-code <n> --out <dir>
#
# Needs ANDROID_HOME, T3CODE_ANDROID_KEYSTORE (path), T3CODE_ANDROID_KEYSTORE_PASSWORD,
# T3CODE_ANDROID_KEY_ALIAS and T3CODE_ANDROID_KEY_PASSWORD.
# T3CODE_MOBILE_VERSION overrides the marketing version.
set -euo pipefail

usage() {
  echo "Usage: scripts/fork-android-apk.sh --version-code <n> --out <dir>" >&2
  exit 1
}

version_code=""
out_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --version-code)
      [ "$#" -ge 2 ] || usage
      version_code="$2"
      shift 2
      ;;
    --out)
      [ "$#" -ge 2 ] || usage
      out_dir="$2"
      shift 2
      ;;
    *) usage ;;
  esac
done
[[ "$version_code" =~ ^[0-9]+$ ]] && [ -n "$out_dir" ] || usage

for name in T3CODE_ANDROID_KEYSTORE T3CODE_ANDROID_KEYSTORE_PASSWORD \
  T3CODE_ANDROID_KEY_ALIAS T3CODE_ANDROID_KEY_PASSWORD ANDROID_HOME; do
  if [ -z "${!name:-}" ]; then
    echo "Missing environment variable: $name" >&2
    exit 1
  fi
done

# apksigner reads these through env:, so they must be exported.
export T3CODE_ANDROID_KEYSTORE_PASSWORD T3CODE_ANDROID_KEY_PASSWORD

# The build changes directory, so relative paths are resolved first.
keystore="$(cd "$(dirname "$T3CODE_ANDROID_KEYSTORE")" && pwd)/$(basename "$T3CODE_ANDROID_KEYSTORE")"
mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"
apk="$out_dir/t3code-android-$version_code.apk"
log="$out_dir/build.log"
: >"$log"

repo="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
echo "Building Android version code $version_code; log: $log"

run() {
  if ! "$@" >>"$log" 2>&1; then
    echo "Failed: $*" >&2
    tail -n 60 "$log" >&2
    exit 1
  fi
}

cd "$repo/apps/mobile"
export APP_VARIANT=production
export T3CODE_FORK_ANDROID=1
export T3CODE_MOBILE_UPDATES_ENABLED=0
export T3CODE_ANDROID_VERSION_CODE="$version_code"
export EXPO_NO_GIT_STATUS=1
run ./node_modules/.bin/expo prebuild --clean --platform android --no-install

cd android
run ./gradlew :app:assembleRelease -x lintVitalAnalyzeRelease -x lintVitalRelease \
  -PreactNativeArchitectures=armeabi-v7a,arm64-v8a

apksigner="$(printf '%s\n' "$ANDROID_HOME"/build-tools/*/apksigner | sort -V | tail -n 1)"
if [ ! -x "$apksigner" ]; then
  echo "No apksigner under $ANDROID_HOME/build-tools" >&2
  exit 1
fi
run "$apksigner" sign --ks "$keystore" --ks-key-alias "$T3CODE_ANDROID_KEY_ALIAS" \
  --ks-pass env:T3CODE_ANDROID_KEYSTORE_PASSWORD --key-pass env:T3CODE_ANDROID_KEY_PASSWORD \
  --out "$apk" app/build/outputs/apk/release/app-release.apk
run "$apksigner" verify "$apk"

echo "$apk"
