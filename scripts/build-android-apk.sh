#!/usr/bin/env bash
set -euo pipefail

# Build the ArcSSH Android installable APK:
#   1. Builds frontend/dist and syncs it into mobile/android/app/src/main/assets/web/
#   2. Cross-compiles cmd/arcssh-mobilecore (wrapping pkg/mobilecore) as c-shared libarcsshcore.so for Android ABIs via NDK
#      with Android 15+ 16 KB ELF page-size alignment (-Wl,-z,max-page-size=16384)
#   3. Verifies 16 KB alignment (0x4000) via llvm-readelf
#   4. Invokes Gradle assembleRelease (or assembleDebug) with optional env Keystore signing
#   5. Copies final APK into dist/ArcSSH-<ver>-android-universal.apk + updates SHA256SUMS.txt

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ANDROID_DIR="${REPO_ROOT}/mobile/android"
DIST_DIR="${OUTPUT_DIR:-${REPO_ROOT}/dist}"

BUILD_VARIANT="${1:-release}" # release | debug
ANDROID_API="${ANDROID_API:-26}"
ANDROID_ABIS="${ANDROID_ABIS:-arm64-v8a,armeabi-v7a,x86_64}"

VERSION="${VERSION:-}"
if [[ -z "${VERSION}" && -f "${REPO_ROOT}/VERSION" ]]; then
  VERSION="$(tr -d '[:space:]' < "${REPO_ROOT}/VERSION")"
fi
VERSION="${VERSION#v}"
VERSION="${VERSION:-0.12.0}"

COMMIT="$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo "dev")"
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
LDFLAGS="-s -w -X arcssh/internal/version.Version=${VERSION} -X arcssh/internal/version.Commit=${COMMIT} -X arcssh/internal/version.BuildDate=${BUILD_DATE}"

if [[ ! -d "${ANDROID_DIR}" ]]; then
  echo "error: Android Gradle project directory not found at ${ANDROID_DIR}" >&2
  exit 1
fi

# Resolve Android NDK toolchain
ANDROID_SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
NDK_DIR="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
if [[ -z "${NDK_DIR}" && -n "${ANDROID_SDK_DIR}" && -d "${ANDROID_SDK_DIR}/ndk" ]]; then
  NDK_DIR="$(find "${ANDROID_SDK_DIR}/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
fi
if [[ -z "${NDK_DIR}" || ! -d "${NDK_DIR}" ]]; then
  echo "error: Android NDK not found. Set ANDROID_NDK_HOME or install NDK r28+ under ANDROID_HOME/ndk/." >&2
  exit 1
fi

case "$(uname -s)" in
  Linux)  HOST_TAG="linux-x86_64" ;;
  Darwin) HOST_TAG="darwin-x86_64" ;;
  *)      echo "error: unsupported host OS for build-android-apk.sh: $(uname -s)" >&2; exit 1 ;;
esac

TOOLCHAIN_BIN="${NDK_DIR}/toolchains/llvm/prebuilt/${HOST_TAG}/bin"
if [[ ! -d "${TOOLCHAIN_BIN}" ]]; then
  echo "error: NDK LLVM toolchain directory not found: ${TOOLCHAIN_BIN}" >&2
  exit 1
fi

READELF_BIN="${TOOLCHAIN_BIN}/llvm-readelf"
if [[ ! -x "${READELF_BIN}" ]]; then
  READELF_BIN="$(command -v readelf || true)"
fi

cd "${REPO_ROOT}"
mkdir -p "${DIST_DIR}"

# 1. Build frontend & sync static bundle into Android assets
if [[ "${SKIP_FRONTEND:-0}" != "1" ]]; then
  echo "==> Building frontend bundle for Android WebView"
  pnpm --dir "${REPO_ROOT}/frontend" install --frozen-lockfile
  pnpm --dir "${REPO_ROOT}/frontend" run build
fi

WEB_ASSETS_DIR="${ANDROID_DIR}/app/src/main/assets/web"
rm -rf "${WEB_ASSETS_DIR}"
mkdir -p "${WEB_ASSETS_DIR}"
cp -R "${REPO_ROOT}/frontend/dist/." "${WEB_ASSETS_DIR}/"

# 2. Compile Go cmd/arcssh-mobilecore into c-shared libarcsshcore.so per ABI (16 KB page aligned)
JNILIBS_DIR="${ANDROID_DIR}/app/src/main/jniLibs"
rm -rf "${JNILIBS_DIR}"

IFS=',' read -r -a ABI_LIST <<< "${ANDROID_ABIS}"
for abi in "${ABI_LIST[@]}"; do
  abi="$(echo "${abi}" | tr -d '[:space:]')"
  case "${abi}" in
    arm64-v8a)
      GOARCH="arm64"
      GOARM=""
      CC_BIN="${TOOLCHAIN_BIN}/aarch64-linux-android${ANDROID_API}-clang"
      ;;
    armeabi-v7a)
      GOARCH="arm"
      GOARM="7"
      CC_BIN="${TOOLCHAIN_BIN}/armv7a-linux-androideabi${ANDROID_API}-clang"
      ;;
    x86_64)
      GOARCH="amd64"
      GOARM=""
      CC_BIN="${TOOLCHAIN_BIN}/x86_64-linux-android${ANDROID_API}-clang"
      ;;
    *)
      echo "error: unsupported Android ABI '${abi}'" >&2
      exit 1
      ;;
  esac

  if [[ ! -x "${CC_BIN}" ]]; then
    echo "error: NDK compiler not found: ${CC_BIN}" >&2
    exit 1
  fi

  OUT_DIR="${JNILIBS_DIR}/${abi}"
  mkdir -p "${OUT_DIR}"
  OUT_SO="${OUT_DIR}/libarcsshcore.so"

  echo "==> Compiling cmd/arcssh-mobilecore -> ${abi}/libarcsshcore.so (API ${ANDROID_API}, 16 KB page size)"
  env \
    GOOS=android \
    GOARCH="${GOARCH}" \
    GOARM="${GOARM}" \
    CGO_ENABLED=1 \
    CC="${CC_BIN}" \
    CGO_LDFLAGS="-Wl,-z,max-page-size=16384" \
    go build -trimpath -buildmode=c-shared -ldflags "${LDFLAGS}" -o "${OUT_SO}" ./cmd/arcssh-mobilecore

  # Remove generated C header so it is not packaged into APK lib/
  rm -f "${OUT_DIR}/libarcsshcore.h"

  # 3. Verify Android 15+ 16 KB page alignment on 64-bit ABIs
  if [[ -n "${READELF_BIN}" && ("${abi}" == "arm64-v8a" || "${abi}" == "x86_64") ]]; then
    echo "    Verifying 16 KB (0x4000) ELF LOAD alignment for ${abi}..."
    LOAD_LINES="$("${READELF_BIN}" -lW "${OUT_SO}" | grep -E '^[[:space:]]*LOAD' || true)"
    if [[ -z "${LOAD_LINES}" ]]; then
      echo "error: could not parse LOAD segments from ${OUT_SO}" >&2
      exit 1
    fi
    while IFS= read -r line; do
      align="$(echo "${line}" | awk '{print $NF}')"
      if ! [[ "${align}" =~ ^(0x[0-9a-fA-F]+|[0-9]+)$ ]] || (( align < 16384 )); then
        echo "error: ${OUT_SO} LOAD alignment is '${align}' (expected >= 0x4000 / 16384 for Android 15+ 16 KB pages)" >&2
        echo "${LOAD_LINES}" >&2
        exit 1
      fi
    done <<< "${LOAD_LINES}"
  fi
done

# 4. Run Gradle build
GRADLE_TASK="assembleRelease"
APK_GLOB="release"
if [[ "${BUILD_VARIANT}" == "debug" ]]; then
  GRADLE_TASK="assembleDebug"
  APK_GLOB="debug"
fi

echo "==> Running Gradle ${GRADLE_TASK} (v${VERSION})"
pushd "${ANDROID_DIR}" >/dev/null
if [[ -x "./gradlew" && -f "gradle/wrapper/gradle-wrapper.jar" ]]; then
  ./gradlew "${GRADLE_TASK}" "-ParcsshVersion=${VERSION}" --no-daemon --stacktrace
elif command -v gradle >/dev/null 2>&1; then
  gradle "${GRADLE_TASK}" "-ParcsshVersion=${VERSION}" --no-daemon --stacktrace
else
  echo "error: neither ./gradlew (with gradle-wrapper.jar) nor system gradle found." >&2
  exit 1
fi
popd >/dev/null

# 5. Locate built APK, copy to dist/ and record SHA-256
APK_OUT_DIR="${ANDROID_DIR}/app/build/outputs/apk/${APK_GLOB}"
SOURCE_APK="$(find "${APK_OUT_DIR}" -maxdepth 2 -type f -name "*.apk" ! -name "*-unsigned.apk" | sort | head -n 1 || true)"
if [[ -z "${SOURCE_APK}" ]]; then
  SOURCE_APK="$(find "${APK_OUT_DIR}" -maxdepth 2 -type f -name "*.apk" | sort | head -n 1 || true)"
fi
if [[ -z "${SOURCE_APK}" || ! -f "${SOURCE_APK}" ]]; then
  echo "error: no APK found under ${APK_OUT_DIR}" >&2
  exit 1
fi

SUFFIX="universal"
if [[ "${BUILD_VARIANT}" == "debug" ]]; then
  SUFFIX="debug"
fi
FINAL_APK_NAME="ArcSSH-${VERSION}-android-${SUFFIX}.apk"
FINAL_APK_PATH="${DIST_DIR}/${FINAL_APK_NAME}"
cp "${SOURCE_APK}" "${FINAL_APK_PATH}"

SUMS_FILE="${DIST_DIR}/SHA256SUMS.txt"
HASH="$(sha256sum "${FINAL_APK_PATH}" | awk '{print $1}')"
if [[ -f "${SUMS_FILE}" ]]; then
  grep -v "  ${FINAL_APK_NAME}$" "${SUMS_FILE}" > "${SUMS_FILE}.tmp" || true
  mv "${SUMS_FILE}.tmp" "${SUMS_FILE}"
fi
printf '%s  %s\n' "${HASH}" "${FINAL_APK_NAME}" >> "${SUMS_FILE}"

echo ""
echo "Android APK ready:"
echo "  Artifact : ${FINAL_APK_PATH}"
echo "  SHA-256  : ${HASH}"
