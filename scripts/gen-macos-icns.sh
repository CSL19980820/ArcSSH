#!/usr/bin/env bash
set -euo pipefail

# Generate a crisp Retina macOS .icns icon from build/appicon.png using native sips + iconutil.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SRC_PNG="${1:-${REPO_ROOT}/build/appicon.png}"
OUT_ICNS="${2:-${REPO_ROOT}/build/darwin/icon.icns}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: gen-macos-icns.sh must run on macOS (requires sips and iconutil)." >&2
  exit 1
fi

if [[ ! -f "${SRC_PNG}" ]]; then
  echo "error: source icon not found: ${SRC_PNG}" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT
ICONSET_DIR="${TMP_DIR}/ArcSSH.iconset"
mkdir -p "${ICONSET_DIR}" "$(dirname "${OUT_ICNS}")"

for size in 16 32 128 256 512; do
  sips -z "${size}" "${size}" "${SRC_PNG}" --out "${ICONSET_DIR}/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "${double}" "${double}" "${SRC_PNG}" --out "${ICONSET_DIR}/icon_${size}x${size}@2x.png" >/dev/null
done

iconutil -c icns "${ICONSET_DIR}" -o "${OUT_ICNS}"
echo "==> Generated macOS icon: ${OUT_ICNS}"
