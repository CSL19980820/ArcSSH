# Contributing to ArcSSH

Thank you for considering contributing to **ArcSSH**! This guide covers local development, cross-platform verification, installer builds, and pull request expectations.

## Prerequisites

- **Go**: version specified in `go.mod` (`1.24+`)
- **Node.js & pnpm**: Node 22+ and pnpm 9+
- **Wails CLI v2**: `go install github.com/wailsapp/wails/v2/cmd/wails@v2.17.1`
- **Platform extras** (only needed if building installers for that OS):
  - **Windows**: WebView2 Runtime (pre-installed on Win11); `makensis` is optional because `scripts/build-windows-installer.ps1` can automatically cache official portable NSIS 3.13 in `.tools/nsis/`.
  - **macOS**: Xcode Command Line Tools (`lipo`, `codesign`, `sips`, `iconutil`), optional `brew install create-dmg`.
  - **Linux**: `libgtk-3-dev`, `libwebkit2gtk-4.1-dev`, `pkg-config`, optional `nfpm` and `appimagetool`.
  - **Android**: JDK 17, Android SDK 35, Android NDK r28+ (`ANDROID_NDK_HOME`), Gradle 8.11+.

## Local Development

```bash
# Install frontend dependencies
pnpm --dir frontend install

# Run desktop app in live-reload dev mode
wails dev
```

## Mandatory Checks Before Opening a PR

1. **Go checks & unit tests**:
   ```bash
   go vet ./internal/... ./cmd/... ./pkg/...
   go test -count=1 ./internal/... ./cmd/... ./pkg/...
   ```
2. **Cross-platform compilation check**:
   ```bash
   GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build ./internal/... ./cmd/...
   GOOS=linux  GOARCH=amd64 CGO_ENABLED=0 go build ./internal/... ./cmd/...
   GOOS=android GOARCH=arm64 CGO_ENABLED=0 go build ./internal/... ./pkg/mobilecore
   ```
3. **Frontend typecheck & build**:
   ```bash
   pnpm --dir frontend run typecheck
   pnpm --dir frontend run build
   ```

## Building Native Installers Locally

- **Windows NSIS Installer** (PowerShell):
  ```powershell
  .\scripts\build-windows-installer.ps1
  ```
- **macOS Universal DMG** (macOS):
  ```bash
  bash scripts/build-macos-dmg.sh
  ```
- **Linux `.deb` / `.rpm` / `.AppImage`** (Linux):
  ```bash
  bash scripts/build-linux-packages.sh
  ```
- **Android `.apk`** (Linux / macOS with Android SDK + NDK r28):
  ```bash
  bash scripts/build-android-apk.sh release
  ```

## Coding & Commit Guidelines

- Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`).
- Keep PRs focused and well-tested; never commit real credentials, private keys, `.jks`/`.p12` certificates, or local `data/` directories.
- Maintain strict separation between platform-specific code (`*_windows.go`, `*_darwin.go`, `*_unix.go`) and cross-platform core logic.
