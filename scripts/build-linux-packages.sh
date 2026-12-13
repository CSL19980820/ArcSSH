#!/usr/bin/env bash
set -euo pipefail

# Build ArcSSH Linux native installer packages (.deb, .rpm, and optional .AppImage)
# bundling both /usr/bin/arcssh and /usr/bin/arcssh-mcp.

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "error: build-linux-packages.sh must run on Linux." >&2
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
VERSION="${VERSION:-0.11.0}"

ARCH="${ARCH:-$(go env GOARCH)}"
case "${ARCH}" in
  amd64|x86_64)
    GO_ARCH="amd64"
    NFPM_ARCH="amd64"
    APPIMAGE_ARCH="x86_64"
    ;;
  arm64|aarch64)
    GO_ARCH="arm64"
    NFPM_ARCH="arm64"
    APPIMAGE_ARCH="aarch64"
    ;;
  *)
    echo "error: unsupported Linux arch '${ARCH}'" >&2
    exit 1
    ;;
esac

COMMIT="$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo "dev")"
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
LDFLAGS="-s -w -X arcssh/internal/version.Version=${VERSION} -X arcssh/internal/version.Commit=${COMMIT} -X arcssh/internal/version.BuildDate=${BUILD_DATE}"

cd "${REPO_ROOT}"
mkdir -p "${DIST_DIR}"

WAILS_TAGS=()
if pkg-config --exists webkit2gtk-4.1 2>/dev/null; then
  WAILS_TAGS=(-tags "webkit2_41")
  echo "==> Detected webkit2gtk-4.1; building with -tags webkit2_41"
elif pkg-config --exists webkit2gtk-4.0 2>/dev/null; then
  echo "==> Detected webkit2gtk-4.0"
else
  echo "error: neither webkit2gtk-4.1 nor webkit2gtk-4.0 development headers found via pkg-config." >&2
  exit 1
fi

echo "==> Building Wails Linux binary (v${VERSION}, arch=${GO_ARCH})"
wails build -clean -trimpath -platform "linux/${GO_ARCH}" "${WAILS_TAGS[@]}" -ldflags "${LDFLAGS}" -o "arcssh"

BIN_APP="${REPO_ROOT}/build/bin/arcssh"
if [[ ! -f "${BIN_APP}" ]]; then
  echo "error: expected Wails binary not found at ${BIN_APP}" >&2
  exit 1
fi

echo "==> Building companion arcssh-mcp binary (${GO_ARCH})"
BIN_MCP="${REPO_ROOT}/build/bin/arcssh-mcp"
GOOS=linux GOARCH="${GO_ARCH}" CGO_ENABLED=0 go build -trimpath -ldflags "${LDFLAGS}" -o "${BIN_MCP}" ./cmd/arcssh-mcp
chmod +x "${BIN_APP}" "${BIN_MCP}"

update_sums() {
  local artifact="$1"
  local name
  name="$(basename "${artifact}")"
  local hash
  hash="$(sha256sum "${artifact}" | awk '{print $1}')"
  local sums_file="${DIST_DIR}/SHA256SUMS.txt"
  if [[ -f "${sums_file}" ]]; then
    grep -v "  ${name}$" "${sums_file}" > "${sums_file}.tmp" || true
    mv "${sums_file}.tmp" "${sums_file}"
  fi
  printf '%s  %s\n' "${hash}" "${name}" >> "${sums_file}"
  echo "  -> ${artifact} (sha256: ${hash})"
}

APPDIR=""
EXTRACT_DIR=""
NFPM_TMP_CFG=""
cleanup_linux_pkg() {
  rm -rf "${APPDIR}" "${EXTRACT_DIR}"
  rm -f "${NFPM_TMP_CFG}"
}
trap cleanup_linux_pkg EXIT

if command -v nfpm >/dev/null 2>&1; then
  export VERSION NFPM_ARCH BIN_APP BIN_MCP
  DEB_OUT="${DIST_DIR}/ArcSSH-${VERSION}-linux-${GO_ARCH}.deb"
  RPM_OUT="${DIST_DIR}/ArcSSH-${VERSION}-linux-${GO_ARCH}.rpm"

  NFPM_TMP_CFG="$(mktemp)"
  python3 - "${REPO_ROOT}/build/linux/nfpm.yaml" "${NFPM_TMP_CFG}" "${VERSION}" "${NFPM_ARCH}" "build/bin/arcssh" "build/bin/arcssh-mcp" <<'PY'
import re, sys

src, dst, ver, arch, bin_app, bin_mcp = sys.argv[1:7]
with open(src, "r", encoding="utf-8") as f:
    text = f.read()

replacements = {
    "${VERSION}": ver,
    "${NFPM_ARCH}": arch,
    "${BIN_APP}": bin_app,
    "${BIN_MCP}": bin_mcp,
}
for k, v in replacements.items():
    text = text.replace(k, v)

leftover = re.findall(r"\$\{[A-Za-z0-9_]+\}", text)
if leftover:
    raise SystemExit(f"unexpanded nfpm variables: {leftover}")

with open(dst, "w", encoding="utf-8") as f:
    f.write(text)
PY

  echo "==> Packaging .deb via nfpm"
  nfpm pkg --config "${NFPM_TMP_CFG}" --packager deb --target "${DEB_OUT}"
  update_sums "${DEB_OUT}"

  echo "==> Packaging .rpm via nfpm"
  nfpm pkg --config "${NFPM_TMP_CFG}" --packager rpm --target "${RPM_OUT}"
  update_sums "${RPM_OUT}"

  rm -f "${NFPM_TMP_CFG}"
  NFPM_TMP_CFG=""
else
  echo "warning: nfpm not found; skipping .deb and .rpm packaging." >&2
fi

if command -v appimagetool >/dev/null 2>&1; then
  echo "==> Packaging .AppImage via appimagetool"
  APPDIR="$(mktemp -d)"
  mkdir -p "${APPDIR}/usr/bin" "${APPDIR}/usr/share/applications" "${APPDIR}/usr/share/icons/hicolor/512x512/apps"
  cp "${BIN_APP}" "${APPDIR}/usr/bin/arcssh"
  cp "${BIN_MCP}" "${APPDIR}/usr/bin/arcssh-mcp"
  cp "${REPO_ROOT}/build/linux/arcssh.desktop" "${APPDIR}/arcssh.desktop"
  cp "${REPO_ROOT}/build/linux/arcssh.desktop" "${APPDIR}/usr/share/applications/arcssh.desktop"
  cp "${REPO_ROOT}/build/appicon.png" "${APPDIR}/arcssh.png"
  cp "${REPO_ROOT}/build/appicon.png" "${APPDIR}/usr/share/icons/hicolor/512x512/apps/arcssh.png"
  cat > "${APPDIR}/AppRun" <<'EOF'
#!/usr/bin/env bash
HERE="$(dirname "$(readlink -f "$0")")"
export PATH="${HERE}/usr/bin:${PATH}"
exec "${HERE}/usr/bin/arcssh" "$@"
EOF
  chmod +x "${APPDIR}/AppRun"
  chmod 0755 "${APPDIR}"
  chmod -R a+rX "${APPDIR}"
  chmod a+rx "${APPDIR}/AppRun"

  APPIMAGE_OUT="${DIST_DIR}/ArcSSH-${VERSION}-linux-${GO_ARCH}.AppImage"
  APPIMAGETOOL_BIN="$(command -v appimagetool)"
  EXTRACT_DIR="$(mktemp -d)"
  (cd "${EXTRACT_DIR}" && "${APPIMAGETOOL_BIN}" --appimage-extract >/dev/null 2>&1 || true)
  if [[ -x "${EXTRACT_DIR}/squashfs-root/AppRun" ]]; then
    echo "    Running extracted appimagetool (FUSE-free mode)"
    ARCH="${APPIMAGE_ARCH}" "${EXTRACT_DIR}/squashfs-root/AppRun" --no-appstream "${APPDIR}" "${APPIMAGE_OUT}"
  else
    ARCH="${APPIMAGE_ARCH}" APPIMAGE_EXTRACT_AND_RUN=1 "${APPIMAGETOOL_BIN}" --no-appstream "${APPDIR}" "${APPIMAGE_OUT}"
  fi
  chmod +x "${APPIMAGE_OUT}"
  rm -rf "${EXTRACT_DIR}"
  EXTRACT_DIR=""
  update_sums "${APPIMAGE_OUT}"
else
  echo "==> appimagetool not found; skipping .AppImage generation."
fi
