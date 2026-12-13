<div align="center">
  <img src="build/appicon.png" width="88" height="88" alt="ArcSSH Logo" />
  <h1>ArcSSH</h1>
  <p><strong>Lightweight, cross-platform SSH, SFTP, server monitor &amp; governed SSH MCP workbench.</strong></p>
  <p>
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="#preview">Preview</a> ·
    <a href="#comparison">Comparison</a> ·
    <a href="#installation">Installation</a> ·
    <a href="#ssh-mcp-quick-start">SSH MCP</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>
  <p>
    <a href="https://github.com/CSL19980820/ArcSSH/releases"><img alt="Version: v0.11.0" src="https://img.shields.io/badge/Version-v0.11.0-4c8dff" /></a>
    <img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" />
    <img alt="Platforms" src="https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-2ea44f" />
    <img alt="Stack" src="https://img.shields.io/badge/Core-Go%20%2B%20Wails%20v2%20%2B%20React-00ADD8" />
  </p>
</div>

---

## What ArcSSH Does

ArcSSH gives developers and ops engineers a fast native SSH client without Electron bloat, while letting AI coding assistants inspect or troubleshoot servers safely through a strictly governed **SSH MCP** bridge.

- **Fast & lightweight native core**: Pure Go SSH/SFTP/telemetry engine + Wails v2 OS WebView + React/xterm.js (WebGL accelerated). Native Windows NSIS installers are just **13.86 MB (x64)** and **12.87 MB (ARM64)**—a fraction of typical Electron clients—delivering **218 ms** first paint, **18–22 ms** terminal echo, **7 ms** directory load, **53 ms** single-RTT save, and **23–26 ms** tab switching.
- **Terminal, SFTP & live monitor in one workspace**: Multi-tab & recursive split panes, broadcast input, streaming semantic highlighting, unified local + remote command history search, ProxyJump & `~/.ssh/config` import, 4-channel SFTP (SWR instant cache, hover prefetch, aggregated folder Transfer Center, lazy-loaded CodeMirror 6 across 16 languages, cross-host relay), Windows system tray quick-connect, Pi ops skills manager, and agentless CPU/memory/network/process monitoring.
- **Governed SSH MCP for AI tools**: Ships with a standalone `arcssh-mcp` binary (stdio & Streamable HTTP), one-click setup for 8 AI clients (Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Codex, Antigravity, OpenCode), 7-layer permission inheritance, production/read-only locks, desktop confirmation dialogs, and output redaction/auditing.
- **Four-platform native installers**: Windows dual-arch (`amd64` 13.86 MB / `arm64` 12.87 MB) bilingual NSIS setup wizards (`.exe`), macOS Universal `.dmg`, Linux `.deb`/`.rpm`/`.AppImage`, and Android `.apk` sharing the same Go engine.

---

## Preview

**All-in-One Workspace** — SFTP tree, WebGL terminal, and agentless real-time CPU/memory/network/process telemetry side by side:

![ArcSSH Workspace](docs/screenshots/workspace.png)

**Host Manager & Live Probes** — Group management, instant latency checks, inline CPU/RAM/disk/network gauges, and privacy masking:

![ArcSSH Host Manager](docs/screenshots/hosts.png)

**Governed SSH MCP Security** — 5-level rule inheritance (`Global → Group → Host → Path Scope`), production hard guards, and per-action desktop approval:

![ArcSSH MCP Governance](docs/screenshots/mcp-governance.png)

---

## Comparison

How **ArcSSH (`v0.11.0`)** stacks up against popular SSH tools today—strengths and current gaps included:

| Dimension | ArcSSH (`v0.11.0`) | Termius | Tabby | FinalShell | WindTerm | Electerm |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **License & Cost** | ✅ Apache-2.0 free | ❌ Proprietary, paid subscription | ✅ MIT open source | ⚠️ Proprietary, pro features paid | ⚠️ Partially open, free | ✅ MIT open source |
| **Runtime & Size** | ✅ Go + OS WebView (**13.86 MB** x64 / **12.87 MB** ARM64) | ❌ Electron (heavy footprint) | ❌ Electron (100 MB+) | ⚠️ Java runtime (higher RAM) | ✅ C/C++ native, ultra-fast | ❌ Electron (100 MB+) |
| **Split Panes & Broadcast** | ✅ Recursive splits + broadcast + semantic highlight | ✅ Basic splits & broadcast | ✅ Rich splits + plugins | ✅ Splits & batch ops | ✅ Very mature splits & sync | ✅ Splits & broadcast |
| **SFTP & Code Editor** | ✅ 4-ch SFTP, SWR cache, lazy CodeMirror 6 (16 langs) & relay | ⚠️ Basic SFTP (full on paid) | ⚠️ Basic / plugin-based | ✅ Mature tree & editor | ✅ Fast tree & inline edit | ✅ Mature SFTP & editor |
| **Agentless Live Monitor** | ✅ Real-time charts, processes & host list gauges | ❌ None | ❌ None | ✅ Very rich monitoring charts | ⚠️ Basic host stats | ❌ None |
| **Native Governed SSH MCP** | ✅ **Core strength**: dual-mode binary, 8-client setup, 7-layer policy & approval | ❌ None | ❌ None | ❌ None | ❌ None | ❌ None |
| **Platforms** | ⚠️ Win (x64+ARM64) / macOS / Linux / Android (**no iOS**) | ✅ Win / macOS / Linux / iOS / Android | ⚠️ Desktop only | ⚠️ Desktop only | ⚠️ Desktop only | ⚠️ Desktop only |
| **Cloud Sync & Teams** | ❌ **Gap**: local vault & manual JSON import/export only | ✅ Encrypted sync & teams | ⚠️ Config sync via plugins | ✅ Paid cloud sync | ❌ Local files only | ✅ GitHub / Gitee Gist sync |
| **Protocols & GUI Port Forwarding** | ❌ **Gap**: SSH/SFTP only (ProxyJump & SOCKS5/HTTP supported; **no GUI tunnel manager, no local shell / Serial / RDP / VNC**) | ✅ Port forwarding & Mosh | ✅ Local shell, Serial, Telnet, tunnels | ✅ Port forwarding, local shell & RDP | ✅ Local shell, Serial, Telnet, GUI tunnels | ✅ Local shell, Serial, Telnet, RDP/VNC, tunnels |
| **Maturity, i18n & Plugins** | ⚠️ **Gap**: early `v0.11.0`; **UI is currently Simplified Chinese-first** (full English UI pending); no plugin store | ✅ Polished multi-language UI | ✅ Huge plugin ecosystem | ✅ Mature, Windows-focused | ✅ Feature-packed & fast | ✅ Multi-language & stable |

### Where We Fall Short & Roadmap

ArcSSH is still at `v0.11.0`. Compared with mature tools above, here is what we currently lack—and plan to build next:

1. **No encrypted cloud sync or team sharing yet**: Host configs stay strictly local with manual JSON import/export. *Planned*: end-to-end encrypted WebDAV / S3 / Git Gist sync.
2. **No GUI SSH tunnel manager or local shell**: ProxyJump and SOCKS5/HTTP proxies work per host, but graphical `-L/-R/-D` forwarding and local terminal tabs are missing. *Planned*: high-priority next milestone.
3. **No iOS app or extra protocols**: We cover Windows, macOS, Linux, and Android, but not iOS, Serial, Telnet, RDP, or VNC.
4. **English UI & edge-case polish**: The codebase and docs support English, while parts of the desktop UI are still Simplified Chinese-first and there is no plugin API yet. Contributions and issues are very welcome.

---

## Installation

Download native installers from the [**GitHub Releases**](https://github.com/CSL19980820/ArcSSH/releases) page (every release ships with `SHA256SUMS.txt` and `latest.json`):

| Platform | Artifact | Notes |
| :--- | :--- | :--- |
| **Windows (x64 / ARM64)** | `ArcSSH-<ver>-windows-<arch>-setup.exe` | Bilingual NSIS wizard (`amd64` 13.86 MB / `arm64` 12.87 MB) bundling `ArcSSH.exe` + `arcssh-mcp.exe` + auto WebView2 check. Per-user install by default (no UAC prompt), silent mode via `/S /D=C:\Path`. |
| **macOS (Apple Silicon + Intel)** | `ArcSSH-<ver>-macos-universal.dmg` | Universal (`arm64` + `amd64`). Drag `ArcSSH.app` to `/Applications`; bundles universal `arcssh-mcp` inside. |
| **Linux (x64)** | `ArcSSH-<ver>-linux-amd64.deb` / `.rpm` / `.AppImage` | Installs `/usr/bin/arcssh`, `/usr/bin/arcssh-mcp`, desktop entry, and icon. |
| **Android (8.0+ / 16KB ready)** | `ArcSSH-<ver>-android-universal.apk` | Universal APK (`arm64-v8a`, `armeabi-v7a`, `x86_64`) with Android Keystore vault, foreground keep-alive, and extra-keys bar. |

```powershell
# Verify checksum on Windows (PowerShell)
Get-FileHash .\ArcSSH-0.11.0-windows-amd64-setup.exe -Algorithm SHA256
# Or for Windows ARM64:
Get-FileHash .\ArcSSH-0.11.0-windows-arm64-setup.exe -Algorithm SHA256
```

```bash
# Verify checksum on macOS / Linux
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

---

## SSH MCP Quick Start

1. Open **Settings → Extensions → MCP** (or click the **MCP** icon in the title bar).
2. Click **Install to `~/.arcssh/bin`** to keep an upgrade-proof binary path.
3. Pick your AI client (**Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Codex, Antigravity, OpenCode**) and click **Preview & Write** (merges incrementally with `.bak` backup), or add manually:

```json
{
  "mcpServers": {
    "arcssh": {
      "command": "~/.arcssh/bin/arcssh-mcp"
    }
  }
}
```

- **Read-only & discovery tools**: `arcssh_list_hosts`, `arcssh_host_status`, `arcssh_list_services`, `arcssh_discover_services`, `arcssh_exec_readonly`, `arcssh_sftp_list`, `arcssh_sftp_read`, `arcssh_sftp_tail`
- **Governed write & desktop tools**: `arcssh_exec` (risk-classified + desktop approval), `arcssh_sftp_write`, `arcssh_sftp_relay`, `arcssh_open_terminal`

> Read-only and pre-approved tools run via `arcssh-mcp` even when the desktop window is closed. Any high-risk command connects to the desktop approval bridge and **fails closed** if the desktop app is unavailable.

---

## Security & Data Directories

- **OS-standard data isolation** (override via `ARCSSH_DATA_DIR`, or create `portable.arcssh` next to the binary):
  - Windows: `%APPDATA%\ArcSSH` · macOS: `~/Library/Application Support/ArcSSH` · Linux: `~/.config/arcssh` · Android: `filesDir/arcssh`
- **Zero-plaintext credential vault**: AES-256-GCM (`gcm:v1:`) backed by Windows DPAPI, macOS Keychain, Linux Secret Service, and Android Keystore.
- **7-layer MCP safety**: Host visibility filter, 5-level rule inheritance, per-host `Read-Only` / `Production` hard locks, one-click Emergency Read-Only lock, untruncated interactive command approval, automatic key/token redaction (256 KiB output cap), and structured audit logs.

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

---

## Build from Source & License

```bash
# Prerequisites: Go (see go.mod), Node 22+, pnpm 9+, Wails CLI v2.17.1
pnpm --dir frontend install
wails dev
```

Native packaging scripts: `.\scripts\build-windows-installer.ps1`, `bash scripts/build-macos-dmg.sh`, `bash scripts/build-linux-packages.sh`, `bash scripts/build-android-apk.sh release`. See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

Licensed under the [Apache License, Version 2.0](LICENSE).
