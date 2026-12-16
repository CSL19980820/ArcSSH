#!/usr/bin/env bash
set -euo pipefail

# Build ArcSSH Universal macOS .app (arm64 + amd64, including universal arcssh-mcp)
# and package it into a standard drag-to-Applications .dmg image.
#
# Optional signing & notarization environment variables:
#   APPLE_SIGNING_IDENTITY         e.g. "Developer ID Application: Example Corp (TEAMID)"
#   APPLE_ID                       Apple ID email for notarytool
#   APPLE_APP_SPECIFIC_PASSWORD    App-specific password for notarytool
#   APPLE_TEAM_ID                  10-char Apple Team ID
#   (Or App Store Connect API Key: APPLE_API_KEY_PATH, APPLE_API_KEY_ID, APPLE_API_ISSUER_ID)

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: build-macos-dmg.sh must run on macOS." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${OUTPUT_DIR:-${REPO_ROOT}/dist}"

VERSION="${VERSION:-}"
if [[ -z "${VERSION}" && -f "${REPO_ROOT}/VERSION" ]]; then
  VERSION="$(tr -d '[:space:]' < "${REPO_ROOT}/VERSION")"
fi
VERSION="${VERSION#v}"
VERSION="${VERSION:-0.14.0}"
BASE_SEMVER="$(echo "${VERSION}" | sed -E 's/^([0-9]+\.[0-9]+\.[0-9]+).*/\1/')"

COMMIT="$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo "dev")"
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
LDFLAGS="-s -w -X arcssh/internal/version.Version=${VERSION} -X arcssh/internal/version.Commit=${COMMIT} -X arcssh/internal/version.BuildDate=${BUILD_DATE}"

WAILS_JSON="${REPO_ROOT}/wails.json"
WAILS_BACKUP="$(mktemp)"
STAGING_DIR="$(mktemp -d)"
cp "${WAILS_JSON}" "${WAILS_BACKUP}"
cleanup() {
  cp "${WAILS_BACKUP}" "${WAILS_JSON}" 2>/dev/null || true
  rm -f "${WAILS_BACKUP}"
  rm -rf "${STAGING_DIR}"
}
trap cleanup EXIT

cd "${REPO_ROOT}"
mkdir -p "${DIST_DIR}"

# Sync wails.json info.productVersion cleanly for Info.plist template rendering
python3 - "${WAILS_JSON}" "${VERSION}" <<'PY'
import json, sys
p, ver = sys.argv[1], sys.argv[2]
with open(p, "r", encoding="utf-8") as f:
    data = json.load(f)
data.setdefault("info", {})["productVersion"] = ver
with open(p, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
PY

echo "==> Generating high-resolution macOS .icns"
bash "${SCRIPT_DIR}/gen-macos-icns.sh" "${REPO_ROOT}/build/appicon.png" "${REPO_ROOT}/build/darwin/icon.icns"

echo "==> Building Wails Universal macOS app (v${VERSION}, commit=${COMMIT})"
wails build -clean -trimpath -platform darwin/universal -ldflags "${LDFLAGS}"

APP_BUNDLE="${REPO_ROOT}/build/bin/ArcSSH.app"
if [[ ! -d "${APP_BUNDLE}" ]]; then
  echo "error: expected app bundle not found at ${APP_BUNDLE}" >&2
  exit 1
fi

# Replace auto-encoded icon with high-res iconutil .icns
cp "${REPO_ROOT}/build/darwin/icon.icns" "${APP_BUNDLE}/Contents/Resources/iconfile.icns"

echo "==> Building Universal arcssh-mcp companion binary into ArcSSH.app/Contents/MacOS/"
MCP_AMD64="${REPO_ROOT}/build/bin/arcssh-mcp-amd64"
MCP_ARM64="${REPO_ROOT}/build/bin/arcssh-mcp-arm64"
MCP_UNI="${APP_BUNDLE}/Contents/MacOS/arcssh-mcp"
GOOS=darwin GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "${LDFLAGS}" -o "${MCP_AMD64}" ./cmd/arcssh-mcp
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags "${LDFLAGS}" -o "${MCP_ARM64}" ./cmd/arcssh-mcp
lipo -create -output "${MCP_UNI}" "${MCP_AMD64}" "${MCP_ARM64}"
chmod +x "${MCP_UNI}"
rm -f "${MCP_AMD64}" "${MCP_ARM64}"

ENTITLEMENTS="${REPO_ROOT}/build/darwin/entitlements.plist"
if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  echo "==> Code-signing inside-out with Developer ID: ${APPLE_SIGNING_IDENTITY}"
  codesign --force --options runtime --timestamp --entitlements "${ENTITLEMENTS}" --sign "${APPLE_SIGNING_IDENTITY}" "${MCP_UNI}"
  codesign --force --options runtime --timestamp --entitlements "${ENTITLEMENTS}" --sign "${APPLE_SIGNING_IDENTITY}" "${APP_BUNDLE}/Contents/MacOS/ArcSSH"
  codesign --force --options runtime --timestamp --entitlements "${ENTITLEMENTS}" --sign "${APPLE_SIGNING_IDENTITY}" "${APP_BUNDLE}"
  codesign --verify --deep --strict --verbose=2 "${APP_BUNDLE}"
else
  echo "==> APPLE_SIGNING_IDENTITY not set; applying ad-hoc signature"
  codesign --force --sign - "${MCP_UNI}"
  codesign --force --deep --sign - "${APP_BUNDLE}"
fi

DMG_NAME="ArcSSH-${VERSION}-macos-universal.dmg"
DMG_PATH="${DIST_DIR}/${DMG_NAME}"
rm -f "${DMG_PATH}"

cp -R "${APP_BUNDLE}" "${STAGING_DIR}/ArcSSH.app"

DMG_BUILT=0
if command -v create-dmg >/dev/null 2>&1; then
  echo "==> Packaging drag-to-Applications DMG with create-dmg"
  if create-dmg \
    --volname "ArcSSH ${VERSION}" \
    --volicon "${REPO_ROOT}/build/darwin/icon.icns" \
    --window-pos 200 120 \
    --window-size 600 380 \
    --icon-size 96 \
    --icon "ArcSSH.app" 165 185 \
    --hide-extension "ArcSSH.app" \
    --app-drop-link 435 185 \
    --no-internet-enable \
    --skip-jenkins \
    "${DMG_PATH}" \
    "${STAGING_DIR}"; then
    DMG_BUILT=1
  else
    echo "warning: create-dmg failed in headless environment; falling back to native hdiutil." >&2
    rm -f "${DMG_PATH}"
  fi
fi

if [[ "${DMG_BUILT}" -eq 0 ]]; then
  echo "==> Packaging DMG with native hdiutil (ArcSSH.app + /Applications symlink)"
  ln -s /Applications "${STAGING_DIR}/Applications"
  hdiutil create \
    -volname "ArcSSH ${VERSION}" \
    -srcfolder "${STAGING_DIR}" \
    -ov \
    -format UDZO \
    -imagekey zlib-level=9 \
    "${DMG_PATH}"
fi

if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  echo "==> Signing DMG"
  codesign --force --timestamp --sign "${APPLE_SIGNING_IDENTITY}" "${DMG_PATH}"

  if [[ -n "${APPLE_API_KEY_PATH:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER_ID:-}" ]]; then
    echo "==> Notarizing DMG via App Store Connect API Key"
    xcrun notarytool submit "${DMG_PATH}" \
      --key "${APPLE_API_KEY_PATH}" \
      --key-id "${APPLE_API_KEY_ID}" \
      --issuer "${APPLE_API_ISSUER_ID}" \
      --wait
    xcrun stapler staple "${DMG_PATH}"
    xcrun stapler validate "${DMG_PATH}"
  elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
    echo "==> Notarizing DMG via Apple ID"
    xcrun notarytool submit "${DMG_PATH}" \
      --apple-id "${APPLE_ID}" \
      --password "${APPLE_APP_SPECIFIC_PASSWORD}" \
      --team-id "${APPLE_TEAM_ID}" \
      --wait
    xcrun stapler staple "${DMG_PATH}"
    xcrun stapler validate "${DMG_PATH}"
  else
    echo "==> Notarization credentials not configured; skipping notarytool."
  fi
fi

SUMS_FILE="${DIST_DIR}/SHA256SUMS.txt"
HASH="$(shasum -a 256 "${DMG_PATH}" | awk '{print $1}')"
if [[ -f "${SUMS_FILE}" ]]; then
  grep -v "  ${DMG_NAME}$" "${SUMS_FILE}" > "${SUMS_FILE}.tmp" || true
  mv "${SUMS_FILE}.tmp" "${SUMS_FILE}"
fi
printf '%s  %s\n' "${HASH}" "${DMG_NAME}" >> "${SUMS_FILE}"

echo ""
echo "macOS DMG ready:"
echo "  Artifact : ${DMG_PATH}"
echo "  SHA-256  : ${HASH}"
