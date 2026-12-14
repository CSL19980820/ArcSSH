# Changelog

All notable changes to **ArcSSH** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0/).

## [Unreleased]

## [0.11.0] - 2026-12-14

### Performance & Resilience
- **Fast Connection & Stutter-Free Reconnect**: Reduced initial SFTP working directory wait from `120 ms` to `25 ms`, moved reconnect drain/cleanup to asynchronous background routines so dialing is never blocked, and decoupled SSH keepalive probes into a race-free single-ticker state machine (default `10s × 5` retries with full per-probe grace window and widened TCP keepalive budget) for resilient weak-network recovery.
- **Pooled Host Probes & Self-Healing Transport**: Reused active terminal sessions and warm pooled SSH connections for background host metrics probing with transparent redial on stale sockets, transient offline debounce to eliminate status flicker, shared-connection stall protection so probe timeouts never drop live sessions, transparent SFTP sub-channel reopen on broken pipes, and extended terminal auto-reconnect backoff (`[2, 4, 8, 12, 15, 20, 30, 30]s`) with instant `online`/foreground wake-up.
- **Zero-Jitter Terminal Streaming**: Switched low-frequency small terminal inputs/outputs to `0 ms` direct flush with a `3 ms` adaptive batching window under burst traffic.
- **4-Channel SFTP & Instant Navigation**: Enabled 4 concurrent SFTP channels paired with a multi-file/folder worker pool, SWR instant (`0 ms`) directory listing cache with hover prefetch and optimistic local mutations, and single-round-trip `SftpSaveEditableFile` with baseline revision validation.
- **Verified Latency Benchmarks**: End-to-end measurements on the release build show **218 ms** first paint, **18–22 ms** terminal echo, **7 ms** initial SFTP directory load, **29–32 ms** hover prefetch, **53 ms** single-RTT inline file save, and **23–26 ms** double-frame in-page tab switching.

### Size & Memory Optimization
- **Lean Go Runtime & Buffers**: Introduced elastic terminal ring buffers (`16 KiB` initial allocation, doubling on demand and automatically shrinking when idle) and deduplicated folder transfer orchestration (`sftp_folder.go` reduced from `348` to `31` lines).
- **Frontend Bundle & Memory Slimming**:
  - Replaced `@phosphor-icons/react` (`333 kB`) with crisp, high-fidelity inline vector icons and removed `11` unused foreign-language font subsets.
  - Lazy-loaded CodeMirror 6 and split `16` language packs into on-demand chunks (`700 kB → 357 kB` core chunk, zero editor parse overhead on startup).
  - Net reduction of **3,991 lines** of frontend source (`47,232 → 43,241` lines; major components trimmed by `37%–70%`) and **16.05%** smaller `frontend/dist` bundle (`3.30 MB → 2.77 MB` decimal / `2.64 MiB`).
- **Dual-Arch Windows Installers**: Verified native NSIS installer footprints at **13.86 MB** (`windows-amd64`) and **12.87 MB** (`windows-arm64`).

### UI Polish & New Capabilities
- **Draggable Modals & Frameless Quit Stability**: Enabled zero-rerender viewport-clamped dragging (with double-click header reset) across 100% of modal dialogs, command palette, quick-open, and history modals; eliminated React 19 + Zustand `useShallow` white-screen crashes on quit confirmation, added top-level `AppErrorBoundary` recovery, and replaced synchronous Win32 window hiding with `ShowWindowAsync` + hard-timeout shutdown guards so closing never hangs.
- **Refined Desktop Interface**: Removed verbose helper captions and developer jargon across all views, unifying crisp `105–150 ms` tactile press feedback.
- **Windows System Tray & Quick Connect**: Added background tray residence with active session counter tooltip and favorite/recent host quick-connect menu.
- **Folder Transfers, Terminal & Ops Productivity**: Added aggregated folder transfer jobs with a unified Transfer Center, streaming terminal semantic syntax highlighting, unified remote + local command history search, a Pi operations skills manager, and cross-platform `mcp_test` compatibility hardening (`go vet` clean across OS targets).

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
