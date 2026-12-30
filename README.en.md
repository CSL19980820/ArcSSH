<div align="center">
  <img src="build/appicon.png" width="88" height="88" alt="ArcSSH Logo" />
  <h1>ArcSSH</h1>
  <p><strong>Lightweight, cross-platform SSH, SFTP, millisecond large-log viewer, server monitor &amp; governed SSH MCP workbench.</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="#preview">Preview</a> ·
    <a href="#features">Features</a> ·
    <a href="#comparison">Comparison</a> ·
    <a href="#inspirations--credits">Inspirations</a> ·
    <a href="#installation">Installation</a> ·
    <a href="#ssh-mcp-quick-start">SSH MCP</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>
  <p>
    <a href="https://github.com/CSL19980820/ArcSSH/releases"><img alt="Version: v0.14.1" src="https://img.shields.io/badge/Version-v0.14.1-4c8dff" /></a>
    <img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" />
    <img alt="Platforms" src="https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-2ea44f" />
    <img alt="Stack" src="https://img.shields.io/badge/Core-Go%20%2B%20Wails%20v2%20%2B%20React-00ADD8" />
  </p>
</div>

---

## Why ArcSSH

ArcSSH is built for developers and operations engineers who want a fast, native desktop and mobile SSH workbench without Electron's memory overhead, while giving AI coding assistants safe, auditable server access via a governed **SSH MCP** server and zero-bundle **ACP** driver.

- **Lightweight native runtime**: Pure Go SSH/SFTP/telemetry core paired with Wails v2 OS WebView and React 19 + xterm.js (WebGL). The bundled Windows NSIS installers measured `13.86 MB` (`x64`) and `12.87 MB` (`ARM64`) in `v0.11.0`, avoiding the 100 MB+ footprint and idle RAM bloat of Electron clients.
- **Measured speed end-to-end**: `v0.11.0` desktop benchmarks measured **218 ms** first paint, **18–22 ms** terminal echo, **7 ms** initial SFTP directory load, **53 ms** single-RTT save, and **23–26 ms** tab switching. In `v0.12.0`, 50 MB SFTP `net.Pipe` benchmarks achieve **0.27 ms** smart open (`SftpOpenFileSmart`), **47.85 ms** streaming search (`~31.8%` faster), and **27.04 ms** exact line jump (`~30.4%` faster), while 20,000-line frontend window merge, ASCII fold search, and `LargeChunkCache` hits all run in **0.41 µs – 1.58 ms**.
- **Clean, distraction-free UI**: Crisp light, dark, and eye-care themes with zero decorative AI-style side stripes or top accent bars—keeping focus on hosts, terminals, logs, and resource charts.

---

## Preview

> All screenshots below are captured in **Light Mode** (`paper-light`, `2160 × 1350`) running against ArcSSH's isolated local demo environment.

**1. Multi-Distro Host Manager & Live Gauges** — 25 vector distro/device icons, grid/list/tree/monitor views, instant Chinese Pinyin search, and live latency/CPU/RAM probes:

![ArcSSH Host Manager](docs/screenshots/hosts.png)

**2. All-in-One Session Workspace** — SFTP tree, streaming semantic-highlighted WebGL terminal, and agentless CPU/memory/network/disk/process telemetry side by side:

![ArcSSH Workspace](docs/screenshots/workspace.png)

**3. Millisecond Large-Log Viewer & JetBrains-Style Search** — Single-RTT 96 KB first paint + 256 KB adjacent prefetch, level counters (`ERROR`/`WARN`/`INFO`), scrub slider, live tail, and full-file `rg`/`grep`/`sftp-stream` drawer:

![ArcSSH Large Log Viewer](docs/screenshots/large-log-viewer.png)

**4. 7-Layer Governed SSH MCP** — 5-level permission inheritance (`Global → Group → Host → Path Scope`), production hard guards, and full command approval:

![ArcSSH MCP Governance](docs/screenshots/mcp-governance.png)

---

## Features

### 1. Host Manager, Themes & Bilingual Experience
- **4 host views & fast search**: Grid, List, Tree, and Live Monitor views; search by host name, address, note, tags, or **Chinese Pinyin (full & initials)**; drag-and-drop multi-select connection (up to 4 panes at once) and privacy masking.
- **25 vector distro & device avatars**: Auto-detected from live SSH probes (`osName`) or manual hints—covering Ubuntu, Debian, CentOS, Rocky, Alma, Red Hat, Fedora, Arch, Alpine, openSUSE, Oracle, Kali, Amazon Linux, openEuler, Kylin, UOS, Anolis, FreeBSD, macOS, Windows, Docker, OpenWrt, Cisco, Huawei, and generic Linux.
- **15 UI themes & 34 terminal palettes**: 8 dark + 5 light + 2 eye-care UI themes paired with 34 terminal color schemes and an interactive **21-slot theme editor**; bundled `JetBrains Mono`, `Inter`, `Symbols Nerd Font Mono`, and `Noto Color Emoji Flags`; full **Simplified Chinese / English** UI switching.

### 2. Terminal, Local Shell, Tunnels & Session Logs
- **Recursive splits & workspace templates**: Multi-tab sessions with arbitrary horizontal/vertical splits (up to 6 panes), saveable layout templates, multi-pane input broadcast (with production confirmation guard), multi-line paste safety dialog, and elastic terminal ring buffers (`16 KiB` initial, shrinking when idle).
- **Local Terminal (Local PTY)**: Open PowerShell, Bash, or Zsh tabs alongside remote SSH sessions in the same workspace.
- **Visual SSH Tunnel Manager**: Manage `-L` local forwarding, `-R` remote forwarding, and `-D` dynamic SOCKS5 tunnels with live start/stop state.
- **ProxyJump, SSH Agent & Importers**: Supports bastion chains (`ProxyJump`), SOCKS5/HTTP/ProxyCommand profiles, native SSH Agent (Windows Pageant/OpenSSH pipe, macOS/Linux `SSH_AUTH_SOCK`) & forwarding, standalone Keychain/Identity Vault, and one-click preview/deduplicated import from **MobaXterm, FinalShell, PuTTY, SecureCRT, CSV, and `~/.ssh/config`**.
- **Session Logs & Search**: Persistent rotating session output logs with modal search, filtering, and export; unified local + remote command history lookup; Windows system tray quick-connect.

### 3. Millisecond Large-Log Viewer, SFTP & IDE Bridge
- **Instant Large-File Engine (`v0.12.0`)**:
  - `SftpOpenFileSmart` fetches file metadata and either full editable text or a boundary-aligned **96 KB** initial window in a single SFTP sequence, then preloads the adjacent **256 KB** chunk right after first paint.
  - Pooled read-only SFTP handles (`largeReadPool`, auto-invalidated on write/rename/delete and self-healing on truncation) paired with `SkipStat` for **1-RTT** offset/percent paging and a **16-chunk / 4 MB** client `LargeChunkCache`.
  - 64-way concurrent SFTP streaming search/line-jump (`f.WriteTo` + byte prefiltering), single-exec remote `rg`/`grep` + `stat` fast path (automatically falling back on GBK/sudo/missing tools), `160 ms` throttled slider live preview, log-level counters, live tailing with rotation recovery, and zero-rerender scroll throttling.
- **CodeMirror 6 & JetBrains-Style Search/Replace**:
  - Lazy-loaded CodeMirror 6 across 16 languages with remote baseline conflict detection, inline LCS diff, automatic `.bak` backup, and one-click config syntax validation & rollback.
  - Both Editor and Large-Log Viewer support `Ctrl+F`, `Ctrl+R`, and `Ctrl+G` (regex, case sensitivity, whole word, preserve case, selection-only replace).
- **4-Channel SFTP, Dual-Pane & SSH Bridge**:
  - 4 concurrent SFTP channels, SWR `0 ms` directory cache + hover prefetch, standalone **Local ↔ Remote Dual-Pane SFTP** manager, conflict resolution dialog, resumable transfers, SCP automatic fallback, aggregated Folder Transfer Center, and zero-disk streaming **cross-host relay** (`tar+zstd/gzip`).
  - **SSH Bridge**: Open any remote file or directory directly inside locally installed VS Code, Cursor, Windsurf, or JetBrains IDEs.

### 4. Agentless Monitor, Governed SSH MCP & ACP AI Drawer
- **Agentless Monitor & Service Discovery**: Real-time CPU per-core/peak, RAM/Swap, network throughput, disk usage, and top processes—plus one-click discovery of listening ports, working directories, and logs with HTTP/TCP probes.
- **Governed SSH MCP (`16 Tools`)**: Dual-mode standalone `arcssh-mcp` (`stdio` & Streamable HTTP) with one-click setup for 8 AI clients (Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Codex, Antigravity, OpenCode). Protected by 7 safety layers: host visibility filter, 5-level ACL inheritance, Read-Only & Production hard locks, Emergency Read-Only kill switch, one-time command approvals, host/IP pseudonymization + key/token output redaction, and structured audit logs.
- **Zero-Bundle ACP AI Assistant**: Detects locally installed CLI agents on demand (**OpenAI Codex CLI, Antigravity CLI, Claude Code CLI, Gemini CLI, OpenCode CLI, Kiro CLI, Qwen Code CLI**) and communicates over standard **ACP (`acp-stdio`)** with persistent multi-turn sessions—without bundling Node.js inside the installer.

### 5. Security, Encrypted Cloud Sync & 4 Platforms
- **Zero-plaintext credential vault**: AES-256-GCM (`gcm:v1:`) backed by Windows DPAPI, macOS Keychain, Linux Secret Service, and Android Keystore, plus optional Master Password App Lock and portable mode (`portable.arcssh` / `ARCSSH_DATA_DIR`).
- **4-Backend E2EE Cloud Sync**: Encrypted sync with conflict merge and snapshot rollback via **WebDAV, S3-compatible storage, GitHub Gist, and Gitee Gist**.
- **Native Desktop + Android**: Windows (`amd64` / `arm64`), macOS Universal `.dmg`, Linux (`.deb` / `.rpm` / `.AppImage`), and Android Universal `.apk` sharing >92% of the Go core.

---

## Comparison

An honest, source-verified comparison between **ArcSSH (`v0.14.1`)** and peer SSH tools—highlighting both strengths and remaining gaps:

| Dimension | ArcSSH (`v0.14.1`) | Netcatty | Termius | Tabby | FinalShell | WindTerm | Electerm |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **License & Price** | ✅ Apache-2.0 open source | ✅ GPL-3.0 open source | ❌ Proprietary, paid tiers | ✅ MIT open source | ⚠️ Proprietary, pro paid | ⚠️ Partially open, free | ✅ MIT open source |
| **Architecture & Footprint** | ✅ Go + OS WebView + WebGL (`13.86 MB` Win x64 installer in `v0.11.0`) | ❌ Electron 45 (`60–180 MB+` installer, higher RAM) | ❌ Electron (heavy desktop footprint) | ❌ Electron (`100 MB+`) | ⚠️ Java runtime (higher RAM) | ✅ C/C++ native, ultra-fast | ❌ Electron (`100 MB+`) |
| **Multi-View Vault & i18n** | ✅ 4 views, 25 distro icons, Pinyin search, ZH/EN bilingual, 15 UI / 34 term themes | ✅ Polished cards, 28 avatars, 124 UI / 198 term themes | ✅ Polished multi-language UI | ⚠️ Basic host tree | ⚠️ Table/tree, Windows-focused | ✅ Rich workspaces & layouts | ✅ Mature bookmarks & multi-lang |
| **Large Logs & Code Editor** | ✅ Millisecond `SftpOpenFileSmart`, 64-way `WriteTo`, `rg`/`grep`, 16-lang CodeMirror 6 + `Ctrl+F/R` | ⚠️ Monaco editor (`CRLF→LF`, basic text limits) | ⚠️ Basic SFTP editor (paid) | ⚠️ Plugin-based | ✅ Mature tree & editor | ✅ Fast editor & log highlight | ✅ Built-in editor |
| **SFTP, Dual-Pane & IDE Bridge** | ✅ 4-ch SFTP, SWR cache, dual-pane, cross-host relay, conflict diff, SSH Bridge | ✅ Dual-pane, conflict checks & SSH Bridge | ⚠️ SFTP full on paid | ⚠️ Basic / plugin | ✅ Mature SFTP | ✅ Fast SFTP & local sync | ✅ Mature dual-pane SFTP |
| **Local Shell & Port Forwarding** | ✅ Local PTY + visual `-L/-R/-D` tunnel manager + ProxyJump + 6 importers | ✅ Full tunnels, local shell, Serial, Mosh, RDP & VNC | ✅ Tunnels & Mosh | ✅ Local shell, Serial, Telnet, tunnels | ✅ Tunnels, local shell & RDP | ✅ Local shell, Serial, Telnet, tunnels | ✅ Local shell, Serial, Telnet, RDP/VNC, tunnels |
| **Agentless Monitor** | ✅ CPU/RAM/Net/Disk/Process telemetry + service discovery | ⚠️ Basic host probe | ❌ None | ❌ None | ✅ Very rich monitoring suite | ⚠️ Basic stats | ❌ None |
| **Governed SSH MCP & AI** | ✅ **Unique**: 16-tool `arcssh-mcp`, 7-layer ACL, fail-closed approval, pseudonymize & 7 ACP agents | ⚠️ Direct built-in LLM client (no standalone governed MCP daemon) | ⚠️ Built-in AI helper (paid) | ⚠️ Community AI plugins | ❌ None | ❌ None | ⚠️ AI chat helper |
| **Encrypted Cloud Sync** | ✅ E2EE WebDAV / S3 / GitHub Gist / Gitee Gist + snapshots | ✅ Zero-knowledge multi-cloud sync | ✅ Encrypted sync & teams | ⚠️ Via plugins | ✅ Paid cloud sync | ❌ Local files only | ✅ GitHub / Gitee Gist |
| **Platforms** | ⚠️ Win (x64+ARM64), macOS, Linux, **Android** (**no iOS**) | ⚠️ Win (x64), macOS, Linux (**no Android / iOS / Win ARM64**) | ✅ All desktop + **iOS & Android** | ⚠️ Desktop only | ⚠️ Desktop only | ⚠️ Desktop only | ⚠️ Desktop only |

### Remaining Gaps & Roadmap
1. **No iOS / iPadOS client yet**: We support Windows (`x64` & `ARM64`), macOS, Linux, and Android natively; iOS is not available yet.
2. **SSH / SFTP / Local Shell focus only**: Extended protocols such as **Serial, Telnet, Mosh, RDP, and VNC** are not supported today.
3. **No third-party plugin marketplace yet**: Capabilities ship natively inside the lightweight Go + React core; a community plugin API is still under evaluation.
4. **No multi-user team RBAC yet**: Vault and E2EE cloud sync focus on single-engineer multi-device workflows rather than shared team permissions.

---

## Inspirations & Credits

ArcSSH stands on the shoulders of the open-source SSH and developer tooling community:

- **Modern Workbench UX & Multi-Cloud Aesthetics**: Draws direct inspiration from [**Termius**](https://termius.com/) and the open-source [**Netcatty**](https://github.com/binarization/netcatty) project—specifically around visual host cards, colored OS distribution avatars, clean asset navigation, local IDE bridging, and multi-backend encrypted cloud sync—while independently pursuing a Go + Wails v2 native binary architecture and a calm, line-free interface aesthetic.
- **Editor & Large-Log Ergonomics**: Inspired by **JetBrains IDEs** and **VS Code** (`Ctrl+F` / `Ctrl+R` / `Ctrl+G` find-replace flows, whole-word/regex/case-preserving replacement, and chunk-streamed large-log inspection).
- **Ops Productivity Details**: Incorporates practical ideas seen across **FinalShell**, **WindTerm**, **Tabby**, and **Electerm** (agentless telemetry, recursive pane broadcasting, and one-click third-party vault migration).
- **AI Safety & Open Protocols**: Built around open [**Model Context Protocol (MCP)**](https://modelcontextprotocol.io/) and [**Agent Client Protocol (ACP)**](https://agentclientprotocol.com/) specifications, paired with enterprise fail-closed approval governance.
- **Core Open-Source Libraries & Fonts**: [Wails v2](https://wails.io/), [pkg/sftp](https://github.com/pkg/sftp), [xterm.js](https://xtermjs.org/), [CodeMirror 6](https://codemirror.net/), [React 19](https://react.dev/), [Radix UI](https://www.radix-ui.com/), [Tailwind CSS](https://tailwindcss.com/), [TanStack Virtual](https://tanstack.com/virtual), [JetBrains Mono](https://www.jetbrains.com/lp/mono/), [Inter](https://rsms.me/inter/), [Nerd Fonts](https://www.nerdfonts.com/), and [Noto Color Emoji Flags](https://fonts.google.com/noto).

---

## Installation

Download native installers from [**GitHub Releases**](https://github.com/CSL19980820/ArcSSH/releases) (every release publishes `SHA256SUMS.txt` and `latest.json`):

| Platform | Artifact | Notes |
| :--- | :--- | :--- |
| **Windows (x64 / ARM64)** | `ArcSSH-<ver>-windows-<arch>-setup.exe` | Bilingual NSIS setup bundling `ArcSSH.exe` + `arcssh-mcp.exe` + automatic WebView2 check. Per-user install by default (no UAC), silent deploy via `/S /D=C:\Path`. |
| **macOS (Apple Silicon + Intel)** | `ArcSSH-<ver>-macos-universal.dmg` | Universal (`arm64` + `amd64`) disk image bundling `ArcSSH.app` and universal `arcssh-mcp`. |
| **Linux (x64)** | `ArcSSH-<ver>-linux-amd64.deb` / `.rpm` / `.AppImage` | Installs `/usr/bin/arcssh`, `/usr/bin/arcssh-mcp`, desktop entry, and icon. |
| **Android (8.0+ / 16KB aligned)** | `ArcSSH-<ver>-android-universal.apk` | Universal APK (`arm64-v8a`, `armeabi-v7a`, `x86_64`) with AndroidKeyStore vault, foreground keep-alive, and extra-keys bar. |

```powershell
# Verify checksum on Windows (PowerShell)
Get-FileHash .\ArcSSH-0.14.1-windows-amd64-setup.exe -Algorithm SHA256
# Or for Windows ARM64:
Get-FileHash .\ArcSSH-0.14.1-windows-arm64-setup.exe -Algorithm SHA256
```

```bash
# Verify checksum on macOS / Linux
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

---

## SSH MCP Quick Start

1. Open **Settings → Extensions → MCP** (or click the **MCP** icon in the title bar).
2. Click **Install to `~/.arcssh/bin`** to keep a stable binary path across desktop upgrades.
3. Pick your AI client (**Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Codex, Antigravity, OpenCode**) and click **Preview & Write** (merges incrementally with `.bak` backup), or configure manually:

```json
{
  "mcpServers": {
    "arcssh": {
      "command": "~/.arcssh/bin/arcssh-mcp"
    }
  }
}
```

- **Read-only & discovery (10 tools)**: `arcssh_list_hosts`, `arcssh_list_services`, `arcssh_host_status`, `arcssh_discover_services`, `arcssh_sftp_list`, `arcssh_sftp_read`, `arcssh_sftp_tail`, `arcssh_exec_readonly`, `arcssh_exec_batch_readonly` (2–20 hosts concurrently), `arcssh_exec_poll`
- **Governed execution & transfer (6 tools)**: `arcssh_exec`, `arcssh_exec_start`, `arcssh_exec_stop`, `arcssh_sftp_write`, `arcssh_sftp_relay`, `arcssh_open_terminal`

**High-risk commands require user approval.** The host must have write or full access. The built-in assistant also requires Allow Writes. External clients that support MCP form elicitation prompt in chat for `arcssh_exec` and `arcssh_exec_start`. Critical commands require the confirmation word. ArcSSH trusts the client's response, so grant write access only to trusted clients.

Allow once covers a single invocation. Allow similar applies only in the active built-in conversation or external MCP session, for the same host, execution mode, action and target. For example, `systemctl restart demo` and `systemctl restart demo.service` are equivalent. This option covers selected service and container commands and absolute-path service scripts with unchanged arguments. Production hosts, critical operations and custom approval rules still require individual approval. Chats sharing an external MCP session also share its approvals.

Clients without form support use the ArcSSH desktop dialog and require the desktop app to be running. Declining, cancelling or timing out stops the command without a second prompt.

---

## Security & Data Directories

- **OS-standard data isolation** (override via `ARCSSH_DATA_DIR`, or place `portable.arcssh` next to the executable):
  - Windows: `%APPDATA%\ArcSSH` · macOS: `~/Library/Application Support/ArcSSH` · Linux: `~/.config/arcssh` · Android: `filesDir/arcssh`
- **Zero-plaintext vault**: AES-256-GCM (`gcm:v1:`) integrated with Windows DPAPI, macOS Keychain, Linux Secret Service, and Android Keystore, plus Master Password App Lock.
- **7-layer MCP safety**: Host visibility filter, 5-level ACL inheritance, Read-Only/Production locks, Emergency Read-Only switch, untruncated interactive desktop approval, automatic key/token redaction + optional hostname/IP pseudonymization, and structured audit logs.

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

---

## Build from Source & License

```bash
# Prerequisites: Go (see go.mod), Node 22+, pnpm 10+, Wails CLI v2.17.1
pnpm --dir frontend install
wails dev
```

Platform packaging scripts: `.\scripts\build-windows-installer.ps1`, `bash scripts/build-macos-dmg.sh`, `bash scripts/build-linux-packages.sh`, `bash scripts/build-android-apk.sh release`. See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines.

Licensed under the [Apache License, Version 2.0](LICENSE).
