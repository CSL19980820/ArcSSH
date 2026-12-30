# Changelog

All notable changes to **ArcSSH** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0/).

## [Unreleased]

## [0.15.0] - 2026-12-30

### Added
- With write access enabled, high-risk shell commands now prompt for approval in ArcSSH or in trusted MCP clients that support form elicitation. Clients without form support use the desktop dialog.
- Equivalent service actions can be approved for the current conversation or MCP session on one host. Production hosts, critical commands and custom approval rules still require individual confirmation. Chats sharing an MCP session share its grants.

### Changed
- Aligned icons and controls across command approvals, assistant questions and the prompt composer. Narrow windows keep actions visible and grouped.
- Improved file browsing, filtering, multi-selection, transfer progress and large log navigation.

### Fixed
- Preserved terminal split assignments across reconnects and kept editor drafts available when saving fails.
- Isolated overwrite decisions between transfers and rechecked destination files before replacement.

## [0.14.1] - 2026-12-25

### Fixed
- **Single-Instance Startup Coordination & Crashlog Isolation**: Coordinated single-instance detection and forwarding (`WM_COPYDATA` on Windows, D-Bus `NameHasOwner`/`SendMessage` on Linux) before opening the data directory lock (`.lock`) and initializing `crashlog`. Eliminated false `The process cannot access the file because another process has locked a portion of the file.` startup errors and concurrent `crash.log`/`arcssh.log` contention during duplicate launches, simultaneous dual starts, and exit/restart handoffs.
- **Cross-Privilege Detection & Exit Cleanup**: Exported `store.ErrLocked` (wrapping Windows `ERROR_LOCK_VIOLATION`/`ERROR_SHARING_VIOLATION` and Unix `EWOULDBLOCK`/`EAGAIN`), recognized `ERROR_ACCESS_DENIED` on `OpenMutex` as an active instance running under different elevation privileges, returned clear Chinese guidance without polluting the running instance's logs on lock timeout, reset `windowHidden` before cold-start reveal forwarding, and closed the owning Wails single-instance target window (`WM_CLOSE`) upon quit.
- **ACP Permission Context Cleanup**: Fixed a `cancelPerms()` context leak on the `session/prompt` send-failure branch during automatic single-turn recovery (`go vet` clean).
- **Updater System Proxy, Retries, GitHub API Fallback & Error Sanitization**: Wired `internal/systemproxy` into update HTTP clients (while keeping loopback hosts direct), added bounded retries on transient `EOF` / connection resets, stripped presigned `jwt`/`sig` query parameters from user-facing update errors with clear Chinese recovery guidance and a manual Releases link, added a GitHub Releases API fallback for `CheckForUpdates` (while keeping `DownloadAndApplyUpdate` strictly Ed25519-signed), and constrained global toast width/wrapping.
- **Self-Update Helper & Release Pipeline Fixes**: Supported `--apply-update <pending_job.json>` in `cli_subcommands.go`, relaxed `tools/checkbuild` VCS checks for `wails build` desktop binaries (`-require-vcs=false`), and added a releases-list fallback in `tools/releaseverify` for draft release verification.

### Added & Improved
- **ACP External Tool Permission Governance**: Wired `ExternalPermissionHandler` in `internal/app/mcp.go` to route non-`arcssh_*` tool calls through the approval dialog and audit trail with distinct caller/scope labels (`pi-agent-external`).
- **ACP Timeline Unwrapping & Auto-Recovery**: Enhanced `arcssh_*` server prefix stripping and wrapper unwrapping in `acpTimeline.ts`, and added a single-shot automatic finalization prompt when a turn ends with zero text output after tool execution due to approval denial, timeout, or premature stop.
- **Benchmark Documentation**: Added `docs/research/netcatty-benchmark/` reference notes and gap matrix.

## [0.14.0] - 2026-12-16

### ACP AI Assistant Architecture & `shadcn/ui` AI Elements
- **Full `ai-elements` Component Suite**: Rebuilt the ACP assistant conversation experience on top of the existing `shadcn/ui` + Radix primitives with `<Reasoning>` (streaming auto-expand & timed collapse), `<Tool>` / `<ChainOfThought>` timelines, `<Terminal>` with 16/256/TrueColor ANSI & `\r` progress rendering, `<Plan>`, `<Shimmer>`, `<Conversation>` smart stick-to-bottom container, and an integrated focus-linked composer card.
- **Interactive User Question Card (`arcssh_ask_user`)**: Added a structured multi-question MCP tool and fixed-dock `<AskUserCard>` (single/multi-select, custom answers, step tabs, fixed-height internal scrolling, countdown & skip) so agents clarify host scope or diagnostic branches interactively instead of scanning all hosts.
- **Strict Default Host Scope & Context Hover**: Changed default AI context to attach only currently open remote SSH terminals (0 hosts when none are open) with per-host quick detach, `+N` hover preview, and strict backend enforcement (`arcssh_list_hosts` honors exact attached scope without expanding all saved hosts).
- **Context Window & Usage Dashboard (`<Context>`)**: Added real-time `usage_update` tracking (`thoughtTokens`, `cacheReadTokens`, `cacheWriteTokens`, `contextUsed`, `contextSize`, `firstTokenMs`, `stepCount`) paired with a compact hover-card context gauge and per-turn/session token breakdown.

### ACP Protocol Reliability, Security & Localization
- **Real Driver Models & Isolation**: Removed static fallback model lists when drivers are unauthenticated or empty (`acp-live` / `cached` / `empty` / `auth-required` / `error`), filtered hidden/deprecated models, isolated caches by driver fingerprint, and stripped outer host environment leaks (`T3_*`, `ANTIGRAVITY_*`, `NODE_OPTIONS`, etc.).
- **Managed Warm Lease Handshake & Resilience**: Fixed idle-lease MCP discovery (`initialize`, `notifications/initialized`, `tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`, `ping`) while keeping `tools/call`, `resources/read`, and batched RPC strictly fail-closed (`401`); kept `arcssh-mcp` persistent stdio transport alive on single rejected RPCs; activated per-run leases prior to `session/new`.
- **Full Bilingual Localization & Locale Enforcement**: Unified zh-CN / en translations across all AI drawer, status, and `ai-elements` surfaces, and passed active UI locale end-to-end into isolated temporary workspace rules (`AGENTS.md` / `CLAUDE.md`) and prompts.

### Performance & Desktop Polish
- **Warm ACP Worker Pool & Native Session Reuse**: Added persistent per-driver warm ACP process pooling (`pool.go`) with native session reuse, 7-day disk-backed model caching, `32 ms / 512 B` streaming delta micro-batching, and cached environment/session/skill reads.
- **Zero-Stutter Drawer Opening & Streaming Rendering**: Split `PiAgentDrawer` into memoized `PiMessageList` + `PiComposer` with rAF event coalescing, zero-rerender DOM width/height dragging, memoized Markdown blocks, idle silent drawer premounting, staggered background warmup, and debounced `startTransition` resize handling in `HostManagerView`.
- **Windows Installer Shell Icon Refresh**: Added `SHChangeNotify` icon cache refresh macros in `build/windows/installer/project.nsi` after install, upgrade, and uninstall.

## [0.13.0] - 2026-12-15

### SSH Protocol, Terminal & Reliability
- **Connection Multiplexing & Forwarding**: Added SSH connection multiplexing (`ControlMaster` / mux UI), X11 forwarding, Windows/Unix FIDO2 askpass & native SSH agent forwarding hardening, and `ProxyCommand` support.
- **Terminal & SFTP Hardening**: Improved terminal CWD tracking sync, IME input compatibility guard, shell completion popup, WSL & local PTY encoding support (UTF-8 / GB18030 / Shift-JIS / EUC-KR), in-band Zmodem/OSC transfers, SFTP sub-channel resilience & packed transfers, and streaming telemetry monitor upgrades.

### Security, Encrypted Sync v2 & Desktop Stability
- **Vault, Keystore & Sync v2**: Hardened cross-platform keystore/vault tombstones and HLC merge, added E2EE sync v2 with WebDAV / S3 / GitHub Gist / Gitee Gist backends, and offline `.arcsshbak` encrypted backups.
- **Governed MCP & Desktop Hardening**: Added POSIX lexical command risk classification, anti-zombie MCP worker guards, UTF-8-safe output redaction, ACP permission hardening, desktop crash-log archiving, non-blocking tray/quit handling, global hotkey fixes, and extended CLI subcommands.

### UI & Ergonomics Fixes
- **Instant Theme & System Mode Switching**: Fixed `system` appearance mode so picking an opposite-polarity shell theme immediately switches theme mode instead of remaining locked, added reactive OS color-scheme subscriptions across UI components, and improved segmented control contrast in light mode.
- **Unified Top-5% Dialog Placement & Safe Dragging**: Anchored both standard dialogs (`DialogContent`) and confirmation dialogs (`AlertDialogContent`) to `top-[5%]` by default, and fixed dialog dragging from dismissing modals by moving drag listeners to bubble-phase `onPointerDown` without blocking Radix `DismissableLayer`.

### Engineering, Tooling & Documentation
- **Test Suites & Tooling**: Added Vitest frontend unit suites (`6` test files, `32` tests), Playwright & `--demo-sshd` E2E regression suite, pure-Go release/signing/packaging CLI tools (`tools/releaseprep`, `tools/releaseverify`, `tools/updatesign`, `tools/portablezip`, `tools/packages`), Windows portable ZIP packaging, performance baseline documentation, and zero-dependency bilingual documentation site (`website/`).

## [0.12.0] - 2026-12-15

### Large-Log Engine & Editor Ergonomics
- **Single-Round-Trip Smart Open & Prefetch**: Added `SftpOpenFileSmart` to combine file metadata inspection with full editable document loading or a boundary-aligned `96 KiB` initial window (`tail` for logs, `head` for plain files) in one SFTP sequence, followed by silent background prefetch of the adjacent `256 KiB` chunk right after first paint.
- **Pooled SFTP Handles & 1-RTT Paging**: Added `largeReadPool` read-only SFTP handle caching (auto-invalidated on write/rename/delete and self-healing on truncation) paired with `SkipStat` offset/percent paging and a 16-chunk / 4 MiB client-side `LargeChunkCache`.
- **Faster Search & Jump Benchmarks**: Upgraded SFTP streaming search and line-jump to 64-way concurrent `f.WriteTo` with byte prefiltering (`50 MiB` `net.Pipe` benchmark: `0.27 ms` smart open, `47.85 ms` streaming search vs `70.12 ms` baseline, `27.04 ms` exact line jump vs `38.84 ms` baseline), consolidated remote `stat` + `rg`/`grep` into a single `exec`, and optimized 20,000-line frontend window merging (`1.43 ms`), O(chunks) log-level counting (`0.60 µs`), and ASCII fold search (`1.58 ms`).
- **JetBrains / VS Code Find & Replace**: Added unified `Ctrl+F` / `Ctrl+R` / `Ctrl+G` find, regex, case-sensitive, whole-word, case-preserving, and selection-scoped replacement across CodeMirror 6 (with `view.state.doc` text caching) and the virtualized large-log viewer (`160 ms` throttled slider live preview, `120 ms` scroll cursor throttling, live tailing, and rotation recovery).

### Workbench, Terminal, SFTP & Security Upgrades
- **Visual Clarity & Multi-View Host Vault**: Added Grid / List / Tree / Live Monitor views, **25 vector distro & device avatars**, Chinese Pinyin search, full **Simplified Chinese / English** UI switching, **15 UI themes** (8 dark, 5 light, 2 eye-care), **34 terminal color palettes** with a 21-slot theme editor, bundled `Symbols Nerd Font Mono` & `Noto Color Emoji Flags`, and removed decorative AI-style side stripes and top accent lines.
- **Complete Ops & Tunnel Workflows**: Added Local PTY terminal tabs, visual `-L / -R / -D` port forwarding & SOCKS5 tunnel management, native SSH Agent / forwarding, persistent rotating session logs with modal search, standalone Keychain / Identity / Proxy profiles, and 6-format preview & deduplicated import (**MobaXterm, FinalShell, PuTTY, SecureCRT, CSV, `~/.ssh/config`**).
- **Dual-Pane SFTP & SSH Bridge**: Added standalone **Local ↔ Remote Dual-Pane SFTP** with conflict diff dialogs, resumable transfers, SCP fallback, and **SSH Bridge** to open remote files directly in locally installed IDEs (VS Code, Cursor, Windsurf, JetBrains).
- **4-Backend E2EE Sync & App Lock**: Added end-to-end encrypted vault sync across **WebDAV, S3, GitHub Gist, and Gitee Gist** with snapshot rollback and Master Password App Lock.

### Governed SSH MCP (16 Tools) & Zero-Bundle ACP AI Drawer
- **Expanded MCP Toolset & Privacy**: Expanded `arcssh-mcp` to **16 tools**—adding asynchronous job orchestration (`arcssh_exec_start`, `arcssh_exec_poll`, `arcssh_exec_stop`) and concurrent multi-host diagnostics (`arcssh_exec_batch_readonly` across 2–20 hosts)—alongside optional hostname/IP pseudonymization (`mcpPseudonymize`) on top of the 7-layer fail-closed approval pipeline.
- **Zero-Bundle ACP AI Drawer**: Replaced bundled RPC assumptions with auto-detection and standard **ACP (`acp-stdio`)** integration for **7 locally installed CLI agents** (OpenAI Codex CLI, Antigravity CLI, Claude Code CLI, Gemini CLI, OpenCode CLI, Kiro CLI, Qwen Code CLI) with persistent multi-turn sessions.

### Documentation
- Updated [README.md](README.md) (default Simplified Chinese) and [README.en.md](README.en.md) (English) with Light-mode (`paper-light`, `2160 × 1350`) screenshots, full feature breakdown, 7-tool peer comparison, and design inspirations/credits.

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
