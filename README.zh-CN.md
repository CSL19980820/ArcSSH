<div align="center">
  <img src="build/appicon.png" width="88" height="88" alt="ArcSSH 图标" />
  <h1>ArcSSH</h1>
  <p><strong>轻量、跨平台的 SSH / SFTP、实时主机监控与安全可控的 SSH MCP 运维工作台。</strong></p>
  <p>
    <a href="README.md">English</a> ·
    <a href="#界面预览">界面预览</a> ·
    <a href="#同行业对比">同行业对比</a> ·
    <a href="#安装下载">安装下载</a> ·
    <a href="#1-分钟接入-ssh-mcp">SSH MCP 接入</a> ·
    <a href="CHANGELOG.md">更新日志</a>
  </p>
  <p>
    <a href="https://github.com/CSL19980820/ArcSSH/releases"><img alt="版本: v0.11.0" src="https://img.shields.io/badge/Version-v0.11.0-4c8dff" /></a>
    <img alt="开源协议: Apache-2.0" src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" />
    <img alt="支持平台" src="https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-2ea44f" />
    <img alt="技术栈" src="https://img.shields.io/badge/Core-Go%20%2B%20Wails%20v2%20%2B%20React-00ADD8" />
  </p>
</div>

---

## 核心作用

ArcSSH 专为厌倦了 Electron 臃肿占用的研发与运维人员打造，兼顾清爽高效的日常 SSH/SFTP 体验，以及让 AI 编程助手安全协助排查线上问题的 **受控 SSH MCP** 能力。

- **极速轻快**：纯 Go SSH/SFTP/监控引擎 + Wails v2 系统原生 WebView + React/xterm.js（WebGL 加速）。Windows 双架构安装包仅 **13.86 MB（x64）** 与 **12.87 MB（ARM64）**，实测首屏 **218 ms**、终端回显 **18–22 ms**、SFTP 初载 **7 ms**、单往返保存 **53 ms**、页内切页 **23–26 ms**。
- **终端 / SFTP / 监控一体**：多标签与任意方向递归分屏、多窗格命令广播、流式语义高亮、远程+本地命令历史搜索、跳板机（ProxyJump）与 `~/.ssh/config` 导入；4 路并发 SFTP（SWR 0ms 秒开、悬停预取、文件夹聚合传输中心、按需懒加载 CodeMirror 6 与 16 种语言包、跨机中转）、Windows 系统托盘常驻快连、Pi 运维技能管理器，以及无需远端 Agent 的实时 CPU/内存/网络/磁盘/热门进程监控。
- **安全可控的 SSH MCP**：自带独立双模 `arcssh-mcp`（支持 stdio 与 Streamable HTTP），一键写入 8 款主流 AI 助手配置（Claude Code、Claude Desktop、Cursor、Windsurf、VS Code、Codex、Antigravity、OpenCode），内置 7 层权限管控、生产/只读硬锁、完整命令桌面审批与脱敏审计。
- **四端原生安装包**：Windows x64（13.86 MB）/ ARM64（12.87 MB）双语 NSIS 安装向导（`.exe`）、macOS 通用 `.dmg`、Linux `.deb`/`.rpm`/`.AppImage`，以及共享同一套 Go 核心的 Android `.apk`。

---

## 界面预览

**终端、SFTP 文件树与实时监控一体工作台** — 同屏完成命令操作、文件浏览与服务器资源监控：

![ArcSSH 一体工作台](docs/screenshots/workspace.png)

**主机管理与实时资源探针** — 分组管理、延迟检测，直接在主机列表展示 CPU / 内存 / 磁盘 / 网速及隐私打码开关：

![ArcSSH 主机管理](docs/screenshots/hosts.png)

**SSH MCP 权限继承与安全防线** — 全局/分组/主机/目录四级继承、生效来源透明预览，守住生产环境红线：

![ArcSSH MCP 权限管控](docs/screenshots/mcp-governance.png)

---

## 同行业对比

以下是 **ArcSSH（`v0.11.0`）** 与常见 SSH 工具的客观横向对比。好用的地方不夸张，不如别人的地方也如实标出：

| 对比维度 | ArcSSH (`v0.11.0`) | Termius | Tabby | FinalShell | WindTerm | Electerm |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **开源与收费** | ✅ Apache-2.0 完全免费 | ❌ 闭源，多端与高阶功能付费订阅 | ✅ MIT 开源免费 | ⚠️ 闭源，高阶监控与同步付费 | ⚠️ 部分开源免费 | ✅ MIT 开源免费 |
| **架构与体积** | ✅ Go + 系统 WebView（Win x64 **13.86 MB** / ARM64 **12.87 MB**） | ❌ Electron（安装包与内存偏大） | ❌ Electron（100 MB+） | ⚠️ Java 运行时（内存占用偏高） | ✅ C/C++ 原生，极轻极快 | ❌ Electron（100 MB+） |
| **分屏与命令广播** | ✅ 递归分屏 + 群发广播 + 流式语义高亮 | ✅ 支持分屏与群发 | ✅ 分屏与丰富插件定制 | ✅ 分屏与批量操作 | ✅ 性能极佳、自动补全成熟 | ✅ 分屏与批量输入 |
| **SFTP 与在线编辑** | ✅ 4 路并发 + SWR 秒开 + 懒加载 CodeMirror 6 + 跨机中转 | ⚠️ 免费版功能受限 | ⚠️ 基础传输或靠插件 | ✅ 成熟文件管理与编辑 | ✅ 高速文件管理与内联编辑 | ✅ 成熟双栏 SFTP 与编辑 |
| **免 Agent 主机监控** | ✅ 实时指标图表、进程与列表探针 | ❌ 无 | ❌ 无 | ✅ 老牌强项，监控图表最丰富 | ⚠️ 基础资源指标 | ❌ 无 |
| **原生受控 SSH MCP** | ✅ **核心优势**：双模独立程序、8 客户端一键写入、7 层安全审批与审计 | ❌ 无 | ❌ 无 | ❌ 无 | ❌ 无 | ❌ 无 |
| **多端平台覆盖** | ⚠️ Win（x64 + ARM64）/ macOS / Linux / Android（**缺 iOS**） | ✅ 全平台含 iOS / iPadOS | ⚠️ 桌面三端为主 | ⚠️ 桌面三端为主 | ⚠️ 桌面三端为主 | ⚠️ 桌面三端为主 |
| **云同步与团队协作** | ❌ **短板**：仅本地加密库与手动 JSON 导入导出 | ✅ 加密云同步与团队协作 | ⚠️ 依赖第三方同步插件 | ✅ 付费云同步 | ❌ 仅本地文件配置 | ✅ GitHub / Gitee Gist 同步 |
| **本地终端与扩展协议** | ❌ **短板**：专注 SSH/SFTP（支持跳板机与代理，但**无本地 Shell、无图形化端口转发管理、无 Serial/RDP/VNC**） | ✅ 端口转发与 Mosh | ✅ 本地终端、串口、Telnet、隧道 | ✅ 图形化端口转发、本地终端、RDP | ✅ 本地终端、串口、Telnet、图形化隧道 | ✅ 本地终端、串口、Telnet、RDP/VNC、隧道 |
| **成熟度、语言与生态** | ⚠️ **短板**：早期 `v0.11.0`；**桌面端界面目前以简体中文为主（英文界面尚在补齐）**，无插件市场 | ✅ 打磨多年、多语完善 | ✅ 生态插件最丰富 | ✅ 多年积累、国内运维常用 | ✅ 功能极丰富且极快 | ✅ 多语完善、稳定成熟 |

### 我们目前不如同行的地方与后续计划

`v0.11.0` 仍是一个年轻的早期版本，坦诚列出当前不如成熟产品的地方，也是我们接下来重点补齐的方向：

1. **缺少多端加密云同步与团队共享**：目前只能手动导入/导出 JSON，换电脑不够省心。**计划**：补充端到端加密的 WebDAV / S3 / Git Gist 同步。
2. **缺少图形化端口转发（SSH 隧道）与本地终端（Local Shell）**：虽然已支持跳板机和 SOCKS5/HTTP 代理，但尚无类似同类工具的可视化 `-L/-R/-D` 隧道面板与本机命令行标签页。**计划**：列为下一阶段高优先级补齐功能。
3. **暂缺 iOS 客户端与扩展协议**：目前覆盖桌面三端和 Android，暂未支持 iOS，也不支持 Serial 串口、Telnet、RDP 或 VNC。
4. **英文界面与插件生态尚未完善**：客户端界面目前以简体中文为主，完整多语言切换和插件扩展体系仍在路上，欢迎通过 Issue 反馈问题与建议。

---

## 安装下载

前往 [**GitHub Releases**](https://github.com/CSL19980820/ArcSSH/releases) 下载对应系统的安装包（每次发版均附带 `SHA256SUMS.txt` 与 `latest.json`）：

| 平台 | 安装包 | 说明 |
| :--- | :--- | :--- |
| **Windows (x64 / ARM64)** | `ArcSSH-<ver>-windows-<arch>-setup.exe` | 简中/英文双语 NSIS 向导（x64 13.86 MB / ARM64 12.87 MB），随包同装 `ArcSSH.exe` 与 `arcssh-mcp.exe`，自动检测 WebView2 运行时。默认当前用户态安装（免 UAC），支持 `/S /D=C:\Path` 静默部署。 |
| **macOS (Apple Silicon + Intel)** | `ArcSSH-<ver>-macos-universal.dmg` | 通用二进制（`arm64` + `amd64`），拖入 `/Applications` 即可，包内同步附带通用架构 `arcssh-mcp`。 |
| **Linux (x64)** | `ArcSSH-<ver>-linux-amd64.deb` / `.rpm` / `.AppImage` | 安装 `/usr/bin/arcssh`、`/usr/bin/arcssh-mcp`、桌面入口与应用图标。 |
| **Android (8.0+ / 适配 16KB 页)** | `ArcSSH-<ver>-android-universal.apk` | 通用 APK（`arm64-v8a`、`armeabi-v7a`、`x86_64`），支持 Android Keystore 加密、前台保活与扩展功能键栏。 |

```powershell
# Windows 校验安装包哈希 (PowerShell)
Get-FileHash .\ArcSSH-0.11.0-windows-amd64-setup.exe -Algorithm SHA256
# Windows ARM64 安装包：
Get-FileHash .\ArcSSH-0.11.0-windows-arm64-setup.exe -Algorithm SHA256
```

```bash
# macOS / Linux 校验安装包哈希
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

---

## 1 分钟接入 SSH MCP

1. 打开 **设置 → 扩展 → MCP**（或直接点击顶部标题栏的 **MCP** 按钮）。
2. 点击 **安装到 `~/.arcssh/bin`**，获得升级软件后依然固定不变的命令路径。
3. 在客户端列表中选择 **Claude Code、Claude Desktop、Cursor、Windsurf、VS Code、Codex、Antigravity 或 OpenCode**，点击 **预览写入**（自动增量合并并生成 `.bak` 备份），或手动填入：

```json
{
  "mcpServers": {
    "arcssh": {
      "command": "~/.arcssh/bin/arcssh-mcp"
    }
  }
}
```

- **只读与诊断工具**：`arcssh_list_hosts`、`arcssh_host_status`、`arcssh_list_services`、`arcssh_discover_services`、`arcssh_exec_readonly`、`arcssh_sftp_list`、`arcssh_sftp_read`、`arcssh_sftp_tail`
- **受控写入与桌面联动**：`arcssh_exec`（风险分级 + 桌面弹窗审批）、`arcssh_sftp_write`、`arcssh_sftp_relay`、`arcssh_open_terminal`

> 桌面端关闭时，只读与免审工具仍可通过 `arcssh-mcp` 正常运行；遇到需要确认的高危命令会自动连接桌面审批桥，桌面端未运行则严格拒绝（fail-closed）。

---

## 安全与数据目录

- **数据与程序分离**（支持 `ARCSSH_DATA_DIR` 环境变量或在程序旁放置 `portable.arcssh` 启用便携模式）：
  - Windows：`%APPDATA%\ArcSSH` · macOS：`~/Library/Application Support/ArcSSH` · Linux：`~/.config/arcssh` · Android：`filesDir/arcssh`
- **零明文加密存储**：AES-256-GCM（`gcm:v1:`），主密钥由 Windows DPAPI、macOS Keychain、Linux Secret Service 与 Android Keystore 原生托管。
- **7 层 MCP 防线**：主机可见范围隔离、5 层权限继承、主机级只读/生产硬锁、一键急停只读锁、完整命令桌面逐次确认、密钥/口令自动脱敏（256 KiB 输出截断）与完整审计日志。

安全漏洞私密反馈流程请见 [SECURITY.md](SECURITY.md)。

---

## 从源码构建与协议

```bash
# 环境要求：Go（见 go.mod）、Node 22+、pnpm 9+、Wails CLI v2.17.1
pnpm --dir frontend install
wails dev
```

各平台打包脚本：`.\scripts\build-windows-installer.ps1`、`bash scripts/build-macos-dmg.sh`、`bash scripts/build-linux-packages.sh`、`bash scripts/build-android-apk.sh release`。协作说明见 [CONTRIBUTING.md](CONTRIBUTING.md)。

本项目基于 [Apache License 2.0](LICENSE) 开源。
