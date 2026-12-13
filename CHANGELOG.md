# Changelog

All notable changes to **ArcSSH** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0/).

## [Unreleased]

## [0.10.0] - 2026-12-13

### Added
- **Cross-Platform Core & Native Installers**:
  - **Windows**: Bilingual (Simplified Chinese / English) NSIS setup wizard (`ArcSSH-0.10.0-windows-<arch>-setup.exe`) bundling both `ArcSSH.exe` and `arcssh-mcp.exe`, automatic WebView2 Runtime detection/bootstrapping, per-user (no-UAC) & machine-wide install scopes, upgrade path memory, running-process detection, user data preservation on upgrade/uninstall, and `/S` silent deployment.
  - **macOS**: Universal (`arm64` + `amd64`) `.dmg` drag-to-Applications disk image (`ArcSSH-0.10.0-macos-universal.dmg`) with native `TitleBarHiddenInset` chrome, `⌘`/`⌥` keybindings, high-res `.icns`, bundled universal `arcssh-mcp`, and `codesign`/`notarytool` signing & notarization hooks.
  - **Linux**: Native `.deb`, `.rpm`, and `.AppImage` packages bundling `/usr/bin/arcssh` and `/usr/bin/arcssh-mcp`.
  - **Android**: Native installable `.apk` (`ArcSSH-0.10.0-android-universal.apk`) sharing the Go SSH/SFTP/monitor/crypto core (`libarcsshcore.so` with Android 15+ 16 KB ELF page alignment), AndroidKeyStore hardware-backed master key protection, foreground service session keep-alive, and mobile terminal extra-keys bar.
- **Unified Standard User Data Directory & Zero-CGO Cross-Platform Encryption**:
  - Three-state data directory resolution (`ARCSSH_DATA_DIR` > portable mode > OS standard directory: `%APPDATA%\ArcSSH`, `~/Library/Application Support/ArcSSH`, `$XDG_CONFIG_HOME/arcssh`, Android app `filesDir`).
  - Cross-platform AES-256-GCM (`gcm:v1:`) credential vault integrated with Windows DPAPI (100% backward-compatible with `dpapi:v1:`), macOS Keychain, Linux Secret Service, and AndroidKeyStore.
- **Convenient & Governed SSH MCP (Aligned with DBX)**:
  - Dual-mode standalone `arcssh-mcp` (works over stdio & Streamable HTTP; runs read-only/pre-approved tools even when the desktop window is closed; fail-closed approval bridge for high-risk commands).
  - One-click binary installation to `~/.arcssh/bin` and safe incremental config writing (with `.bak` backup) for Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Codex, Antigravity, and OpenCode.
  - 7-layer permission governance (`visibility` filter, 5-level nested group/host/path inheritance, host-level `readOnly` & `isProduction` hard guards, one-click Emergency Read-Only lock, per-action desktop approval dialog with generation invalidation, output redaction & 256 KiB truncation, and detailed audit logs).
  - High-frequency SSH MCP tools including `arcssh_sftp_tail`, `arcssh_exec_readonly`, and `arcssh_open_terminal`, supporting lookup by `hostName` or `hostId`.
- **Release Engineering & Open-Source Infrastructure**:
  - Compile-time version injection (`internal/version`), in-app About & Update Check (`latest.json`), GitHub Actions multi-platform CI & automated Release workflows with `SHA256SUMS.txt`.
