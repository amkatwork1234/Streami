#!/usr/bin/env bash
set -euo pipefail

APP="${1:?usage: verify-macos-bundle.sh <app> <arch> <version> [dmg] [ffmpeg-dir]}"
ARCH="${2:?arch is required}"
VERSION="${3:?version is required}"
DMG="${4:-}"
FFMPEG_DIR="${5:-}"

if [ ! -d "$APP" ]; then
  echo "macOS app bundle not found: $APP" >&2
  exit 1
fi

PLIST="$APP/Contents/Info.plist"
BINARY="$APP/Contents/MacOS/streami"

plutil -lint "$PLIST"
test "$(plutil -extract CFBundleIdentifier raw "$PLIST")" = "app.streami.desktop"
test "$(plutil -extract CFBundleShortVersionString raw "$PLIST")" = "$VERSION"
test "$(plutil -extract LSMinimumSystemVersion raw "$PLIST")" = "11.0"
test "$(plutil -extract CFBundleURLTypes.0.CFBundleURLSchemes.0 raw "$PLIST")" = "magnet"
test -x "$BINARY"

case "$ARCH" in
  aarch64|arm64) file "$BINARY" | grep -q 'arm64' ;;
  x86_64) file "$BINARY" | grep -q 'x86_64' ;;
  *) echo "Unsupported macOS arch: $ARCH" >&2; exit 1 ;;
esac

codesign --verify --deep --strict --verbose=2 "$APP"
CODESIGN_INFO="$(codesign -dv --verbose=4 "$APP" 2>&1)"
printf '%s\n' "$CODESIGN_INFO" | grep -E '^(Identifier|Format|CodeDirectory|Signature|TeamIdentifier|Sealed Resources)' || true
printf '%s\n' "$CODESIGN_INFO" | grep -q 'Signature=adhoc'
printf '%s\n' "$CODESIGN_INFO" | grep -q 'Sealed Resources'
otool -L "$BINARY" | head -n 20

if [ -n "$FFMPEG_DIR" ]; then
  FFMPEG="$APP/Contents/Resources/vendor/ffmpeg/$FFMPEG_DIR/ffmpeg"
else
  FFMPEG="$(find "$APP/Contents/Resources/vendor/ffmpeg" -type f -name ffmpeg -perm -111 -print -quit)"
fi
if [ -z "$FFMPEG" ] || [ ! -x "$FFMPEG" ]; then
  echo "Bundled ffmpeg not found in $APP" >&2
  exit 1
fi
case "$ARCH" in
  aarch64|arm64) file "$FFMPEG" | grep -q 'arm64' ;;
  x86_64) file "$FFMPEG" | grep -q 'x86_64' ;;
esac
"$FFMPEG" -hide_banner -version | head -n 1
"$BINARY" --self-check

if [ -n "$DMG" ]; then
  hdiutil verify "$DMG"
  MOUNT="$(mktemp -d)"
  cleanup() {
    hdiutil detach "$MOUNT" >/dev/null 2>&1 || true
    rmdir "$MOUNT" 2>/dev/null || true
  }
  trap cleanup EXIT
  hdiutil attach "$DMG" -nobrowse -readonly -mountpoint "$MOUNT" >/dev/null
  test -x "$MOUNT/Streami.app/Contents/MacOS/streami"
  codesign --verify --deep --strict "$MOUNT/Streami.app"
  hdiutil detach "$MOUNT" >/dev/null
  trap - EXIT
  rmdir "$MOUNT"
fi

echo "macOS bundle verification passed: $APP"
