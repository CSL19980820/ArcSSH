<div align="center">
  <img src="build/appicon.png" width="88" height="88" alt="ArcSSH 图标" />
  <h1>ArcSSH</h1>
  <p><strong>轻量、跨平台的 SSH / SFTP、毫秒级大日志阅读器、实时监控与安全可控的 SSH MCP 运维工作台。</strong></p>
  <p>
    <a href="README.en.md">English</a> ·
    <a href="#界面预览">界面预览</a> ·
    <a href="#核心功能">核心功能</a> ·
    <a href="#同行业对比">同行业对比</a> ·
    <a href="#设计借鉴与开源致敬">设计借鉴</a> ·
    <a href="#安装下载">安装下载</a> ·
    <a href="#1-分钟接入-ssh-mcp">SSH MCP 接入</a> ·
    <a href="CHANGELOG.md">更新日志</a>
  </p>
  <p>
    <a href="https://github.com/CSL19980820/ArcSSH/releases"><img alt="版本: v0.14.1" src="https://img.shields.io/badge/Version-v0.14.1-4c8dff" /></a>
    <img alt="开源协议: Apache-2.0" src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" />
    <img alt="支持平台" src="https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-2ea44f" />
    <img alt="技术栈" src="https://img.shields.io/badge/Core-Go%20%2B%20Wails%20v2%20%2B%20React-00ADD8" />
  </p>
</div>

---

## 为什么做 ArcSSH

ArcSSH 专为厌倦了 Electron 臃肿体积与高内存占用的研发和运维工程师设计：在保持原生轻快桌面与移动端体验的同时，让 AI 编程助手也能在严格的权限审批护栏下安全协助排查线上机器。

- **轻快原生底盘**：纯 Go SSH/SFTP/监控内核 + Wails v2 系统原生 WebView + React 19 / xterm.js（WebGL 加速）。上一版 `v0.11.0` 的 Windows 双架构 NSIS 安装包仅 **`13.86 MB`（x64）** 与 **`12.87 MB`（ARM64）**，避开了动辄上百 MB 的 Electron 运行时。
- **全链路低延迟**：`v0.11.0` 桌面端实测首屏 **218 ms**、终端回显 **18–22 ms**、SFTP 初载 **7 ms**、单往返保存 **53 ms**、页内切页 **23–26 ms**；`v0.12.0` 新增的 50 MB SFTP `net.Pipe` 基准实测智能打开仅 **0.27 ms**、流式全文搜索 **47.85 ms**（提速约 `31.8%`）、精确跳行 **27.04 ms**（提速约 `30.4%`），前端 20,000 行分片合并、不区分大小写 ASCII 匹配与分片缓存命中均在 **0.41 µs – 1.58 ms** 内完成。
- **清爽克制的界面**：提供通透的浅色、深色与护眼多套主题，去掉所有多余的装饰性侧边竖条与顶/底边彩色线条，把视觉留给主机、终端、日志与真实监控曲线。

---

## 界面预览

> 以下截图均在 **浅色主题（`paper-light`，`2160 × 1350`）** 下由隔离演示环境实拍：

**1. 多发行版主机资产与实时探针** — 25 种系统/网设矢量头像、网格/列表/树/监控 4 视图、中文拼音搜索、实时延迟与 CPU/内存条：

![ArcSSH 主机管理](docs/screenshots/hosts.png)

**2. 终端、SFTP 文件树与实时监控一体工作台** — 同屏完成命令交互（支持流式日志语义着色）、远端文件浏览与免 Agent 主机指标监控：

![ArcSSH 一体工作台](docs/screenshots/workspace.png)

**3. 毫秒级大日志极速阅读器** — 单往返 96 KB 首屏直出 + 256 KB 相邻静默预取、分级计数（`ERROR`/`WARN`/`INFO`）、实时进度滑块、追尾模式与 `rg`/`grep`/`sftp-stream` 全文件查找定位：

![ArcSSH 大日志极速阅读器](docs/screenshots/large-log-viewer.png)

**4. 7 层受控 SSH MCP 安全网关** — 全局 / 分组 / 主机 / 目录范围五级继承、生产环境护栏与高危命令人工审批：

![ArcSSH MCP 权限管控](docs/screenshots/mcp-governance.png)

---

## 核心功能

### 1. 主机资产管理、主题定制与中英双语
- **4 种主视图与中文拼音搜索**：支持网格、列表、分组树、实时监控 4 套视图；搜索支持主机名、IP、备注、标签及**中文全拼 / 拼音首字母**；支持多选批量或拖拽建连（一键打开多窗格分屏）及隐私打码开关。
- **25 种彩色系统/网设头像**：自动识别远端探测结果或按配置渲染 Ubuntu、Debian、CentOS、Rocky、Alma、Red Hat、Fedora、Arch、Alpine、openSUSE、Oracle、Kali、Amazon Linux、openEuler、麒麟、统信 UOS、龙蜥 Anolis、FreeBSD、macOS、Windows、Docker、OpenWrt、Cisco、Huawei 与通用 Linux 图标。
- **15 套界面主题 + 34 套终端配色**：包含 8 深色 + 5 浅色 + 2 护眼界面主题，搭配 34 套终端配色及可视化 **21 色槽编辑器**；内嵌 `JetBrains Mono`、`Inter`、`Symbols Nerd Font Mono` 与国旗 Emoji 字体；完整**简体中文 / English** 一键切换。

### 2. 终端工作区、本机 Shell、端口转发与会话日志
- **多标签、递归分屏与广播**：支持任意方向递归分屏（最多 6 屏）、保存命名工作区模板、多窗格命令广播（带生产确认保护）、流式语义高亮、多行粘贴防误触提示与弹性终端环形缓冲（初始 `16 KiB`，空闲自动回缩）。
- **本机终端（Local PTY）**：直接在工作台内打开本地 PowerShell / Bash / Zsh 标签页，与远程 SSH 会话混排分屏。
- **可视化端口转发与隧道**：独立 `-L` 本地转发 / `-R` 远程转发 / `-D` 动态 SOCKS5 隧道面板与开关管理。
- **系统 Agent、跳板与 6 格式一键搬家**：支持多级跳板机（ProxyJump）、SOCKS5/HTTP/ProxyCommand 代理、系统 SSH Agent（Windows Pageant/OpenSSH Pipe、macOS/Linux `SSH_AUTH_SOCK`）与转发；配备独立钥匙串/身份/代理档案库，支持 **MobaXterm、FinalShell、PuTTY、SecureCRT、CSV 与 `~/.ssh/config`** 一键预览去重导入。
- **会话日志持久化与托盘快连**：自动按容量分片轮转记录会话连接日志，支持全文检索、导出与回放；联合远程 + 本地历史命令搜寻；Windows 系统托盘常驻与快连菜单。

### 3. 毫秒级大日志阅读器、在线编辑与 IDE 桥接
- **大日志极速引擎（`v0.12.0`）**：
  - `SftpOpenFileSmart` 在一次 SFTP 往返内完成类型探测与小文件全文直出/大文件 **96 KB** 对齐首屏读取，随后自动在后台静默预取相邻 **256 KB** 缓冲块。
  - `largeReadPool` 池化只读句柄（外部覆写/重命名/删除自动失效、文件截断自动重探恢复）结合 `SkipStat` 实现 **1-RTT** 翻页，前端配备 **16 片 / 4 MB** LRU 分片缓存 `LargeChunkCache`。
  - 64 路并发 `f.WriteTo` SFTP 流式检索/精准跳行，常规 Unix 主机单次 `exec` 并行执行 `stat` + `rg`/`grep`（GBK/sudo/缺命令无缝回退流引擎）；前端支持 **160 ms 滑块拖动实时预览**、**120 ms 滚动状态节流**、按 `ERROR`/`WARN`/`INFO` 一键过滤、1.5 秒追尾轮询与日志轮转自愈。
- **CodeMirror 6 与 JetBrains 风格查找替换**：
  - 按需懒加载 CodeMirror 6（支持 16 种语言包），具备修改基线冲突检测、行级 LCS Diff 对比、保存前 `.bak` 自动备份与一键配置语法检验回滚。
  - 代码编辑器与大文件阅读器统一支持 **`Ctrl+F` / `Ctrl+R` / `Ctrl+G`**（正则、区分大小写、全词匹配、保留大小写与仅选区替换）。
- **4 路并发 SFTP、双栏管理与本地 IDE 桥**：
  - 4 通道并发 SFTP、SWR `0 ms` 目录缓存与悬停预取、独立**本地 ↔ 远端双栏文件管理器**、覆盖/跳过/重命名冲突对比弹窗、断点续传、SCP 子系统受限自动回退、文件夹聚合传输中心，以及零本地落盘的**跨机流式打包中转**（`tar+zstd/gzip`）。
  - **SSH Bridge**：远端文件一键直连本地安装的 VS Code、Cursor、Windsurf、JetBrains 等 IDE 打开编辑。

### 4. 免 Agent 监控、受控 SSH MCP 与 ACP AI 助手
- **免 Agent 监控与服务发现**：无需安装远端 Agent，秒级采集 CPU 单核/峰值、内存/Swap、网卡速率与磁盘占用及热门进程；自动发现监听端口、运行命令、工作目录与日志路径并一键挂载探针。
- **企业级 SSH MCP 网关（16 个工具）**：独立双模 `arcssh-mcp`（支持 `stdio` 与 Streamable HTTP），一键增量配置 8 款 AI 客户端（Claude Code、Claude Desktop、Cursor、Windsurf、VS Code、Codex、Antigravity、OpenCode）。受 7 层安全防线保护：主机可见隔离、5 级规则继承、主机只读/生产硬锁、一键紧急全局只读锁、高危命令人工确认、**主机名/IP 假名脱敏与密钥 256 KiB 脱敏截断**及结构化审计日志。
- **零捆绑 ACP AI 助手抽屉**：不内置任何沉重 Node 运行时，自动识别本机已安装的 7 款终端 AI 代理（**OpenAI Codex CLI、Antigravity CLI、Claude Code CLI、Gemini CLI、OpenCode CLI、Kiro CLI、Qwen Code CLI**），基于标准 **ACP (`acp-stdio`)** 协议提供多轮持久化排障对话。

### 5. 安全保险库、端到端加密云同步与全端覆盖
- **零明文密文保管**：主密钥托管于 Windows DPAPI、macOS Keychain、Linux Secret Service 与 Android Keystore（AES-256-GCM 加密），支持主密码应用锁与便携模式（`portable.arcssh` / `ARCSSH_DATA_DIR`）。
- **4 后端端到端加密云同步**：支持 **WebDAV、S3 兼容对象存储、GitHub Gist、Gitee Gist**，带智能合并、冲突处理与历史快照回滚。
- **四端原生覆盖**：Windows（`amd64` / `arm64`）、macOS 通用 `.dmg`、Linux（`.deb` / `.rpm` / `.AppImage`）、Android 通用 `.apk`（共享 >92% 同一套 Go 内核）。

---

## 同行业对比

以下是 **ArcSSH（`v0.14.1`）** 与常见 SSH 工具的客观横向对比。优势不夸大，目前的缺口也如实列出：

| 对比维度 | ArcSSH (`v0.14.1`) | Netcatty | Termius | Tabby | FinalShell | WindTerm | Electerm |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **开源与收费** | ✅ Apache-2.0 开源免费 | ✅ GPL-3.0 开源免费 | ❌ 闭源，高阶功能付费订阅 | ✅ MIT 开源免费 | ⚠️ 闭源，高阶功能付费 | ⚠️ 部分开源免费 | ✅ MIT 开源免费 |
| **架构与轻量化** | ✅ Go + 原生 WebView + WebGL（`v0.11.0` Win x64 仅 `13.86 MB`） | ❌ Electron 45（包体大、常态内存偏高） | ❌ Electron（客户端偏重） | ❌ Electron（100 MB+） | ⚠️ Java 运行时（内存占用偏高） | ✅ C/C++ 原生，极轻极快 | ❌ Electron（100 MB+） |
| **多视图与双语体验** | ✅ 4 视图、25 头像、拼音搜主机、中英双语、15 界面 / 34 终端主题 | ✅ 高颜值卡片、28 头像、124 界面 / 198 终端配色 | ✅ 打磨多年、多语完善 | ⚠️ 基础主机列表 | ⚠️ 偏重表格/列表 | ✅ 布局灵活丰富 | ✅ 书签与多语完善 |
| **大日志与在线编辑** | ✅ **毫秒级大日志引擎** + 64 路并发检索 + 16 语 CodeMirror 6 (`Ctrl+F/R/G`) | ⚠️ Monaco 编辑器（`CRLF→LF`，大文本受限） | ⚠️ 基础编辑（完整功能付费） | ⚠️ 靠插件扩展 | ✅ 成熟树与编辑器 | ✅ 高速编辑与日志高亮 | ✅ 内置文本编辑 |
| **SFTP / 双栏 / IDE 桥** | ✅ 4 路并发 + SWR 缓存 + 双栏文件 + 跨机零落盘中转 + SSH Bridge | ✅ 双栏 + 冲突检查 + SSH Bridge | ⚠️ 完整 SFTP 需付费 | ⚠️ 基础或靠插件 | ✅ 成熟文件管理 | ✅ 高速传输与本地同步 | ✅ 成熟双栏 SFTP |
| **本地终端与端口转发** | ✅ Local PTY + 可视化 `-L/-R/-D` 隧道 + 跳板 + 6 格式导入 | ✅ 隧道 + 本机终端 + Serial / Mosh / RDP / VNC | ✅ 端口转发与 Mosh | ✅ 本机、串口、Telnet、隧道 | ✅ 隧道、本机终端、RDP | ✅ 本机、串口、Telnet、隧道 | ✅ 本机、串口、Telnet、RDP/VNC、隧道 |
| **免 Agent 主机监控** | ✅ CPU/内存/网速/磁盘/进程 + 业务服务发现 | ⚠️ 基础探针 | ❌ 无 | ❌ 无 | ✅ 老牌强项，图表极丰富 | ⚠️ 基础指标 | ❌ 无 |
| **受控 SSH MCP 与 AI** | ✅ **核心优势**：16 工具双模 MCP、7 层权限/假名脱敏 + 7 款本机 ACP 代理 | ⚠️ 内置直连 AI（无独立治理守护进程） | ⚠️ 内置付费 AI | ⚠️ 社区 AI 插件 | ❌ 无 | ❌ 无 | ⚠️ AI 问答辅助 |
| **加密云同步** | ✅ E2EE WebDAV / S3 / GitHub Gist / Gitee Gist + 快照 | ✅ 零知识多云同步 | ✅ 加密同步与团队协作 | ⚠️ 依赖第三方插件 | ✅ 付费云同步 | ❌ 仅本地配置 | ✅ GitHub / Gitee Gist |
| **多端平台覆盖** | ⚠️ Win（x64+ARM64）/ macOS / Linux / **Android**（**缺 iOS**） | ⚠️ Win x64 / macOS / Linux（**缺 Android / iOS / Win ARM64**） | ✅ 桌面全端 + **iOS & Android** | ⚠️ 桌面三端为主 | ⚠️ 桌面三端为主 | ⚠️ 桌面三端为主 | ⚠️ 桌面三端为主 |

### 当前不足与后续计划
1. **暂缺 iOS / iPadOS 客户端**：目前桌面三端（含 Windows ARM64）与 Android 原生端已完备，暂未覆盖苹果移动端。
2. **暂不支持 SSH/SFTP/Local 以外的扩展协议**：**Serial 串口、Telnet、Mosh、RDP 与 VNC** 尚未内置。
3. **暂无第三方插件生态市场**：为守住安装体积和稳定性，现有能力均原生内置于 Go + React 核心，社区插件 API 仍在审慎评估。
4. **暂不支持多成员团队 RBAC 协作**：当前加密保险库与多云同步专注于单人多设备同步工作流，团队共享权限留待后续演进。

---

## 设计借鉴与开源致敬

ArcSSH 在工程演化过程中诚实借鉴了多个优秀产品与开放标准的设计思路：

- **界面布局与现代运维工作台体验**：主要借鉴并致敬了 [**Termius**](https://termius.com/) 与开源项目 [**Netcatty**](https://github.com/binarization/netcatty) 在多视图主机卡片、彩色操作系统矢量识别头像、清晰左侧资产导航、本地 IDE 桥接（SSH Bridge）及多云端到端加密同步工作流上的优秀设计；在此基础上，ArcSSH 坚持走 Go + Wails v2 原生轻量化技术路线，并确立了“克制去线、去灰字废话、直奔任务”的桌面视觉风格。
- **编辑器与大日志交互习惯**：吸收了 **JetBrains 系列 IDE** 与 **VS Code** 的经典检索替换手感（`Ctrl+F` / `Ctrl+R` / `Ctrl+G`、区分大小写、全词、正则、保留大小写与选区限定），并针对运维常见的百兆级远端日志实现了流式窗口分段与 1-RTT 翻页体验。
- **实用运维与桌面细节**：参考了 **FinalShell**（免 Agent 资源面板思路）、**WindTerm**（分屏输入广播与高密度终端性能追求）、**Tabby** 与 **Electerm**（多端导入与双栏 SFTP 习惯）在日常高频场景中的实用积累。
- **安全治理与 AI 协议标准**：受企业生产只读治理体系启发设计了 7 层 fail-closed SSH MCP 防线，并通过开放的 [**MCP（Model Context Protocol）**](https://modelcontextprotocol.io/) 与 [**ACP（Agent Client Protocol）**](https://agentclientprotocol.com/) 规范在不捆绑 Node 运行时的前提下对接主流 AI 工具链。
- **底层开源基石致谢**：[Wails v2](https://wails.io/)、[pkg/sftp](https://github.com/pkg/sftp)、[xterm.js](https://xtermjs.org/)、[CodeMirror 6](https://codemirror.net/)、[React 19](https://react.dev/)、[Radix UI](https://www.radix-ui.com/)、[Tailwind CSS](https://tailwindcss.com/)、[TanStack Virtual](https://tanstack.com/virtual)、[JetBrains Mono](https://www.jetbrains.com/lp/mono/)、[Inter](https://rsms.me/inter/)、[Nerd Fonts](https://www.nerdfonts.com/)、[Noto Color Emoji Flags](https://fonts.google.com/noto)。

---

## 安装下载

前往 [**GitHub Releases**](https://github.com/CSL19980820/ArcSSH/releases) 下载对应平台安装包（每次发版均附带 `SHA256SUMS.txt` 与 `latest.json`）：

| 平台 | 安装包 | 说明 |
| :--- | :--- | :--- |
| **Windows (x64 / ARM64)** | `ArcSSH-<ver>-windows-<arch>-setup.exe` | 简中/英文双语 NSIS 向导，随包同装 `ArcSSH.exe` 与 `arcssh-mcp.exe` 并自动检测 WebView2 运行时。默认当前用户态安装（免 UAC），支持 `/S /D=C:\Path` 静默部署。 |
| **macOS (Apple Silicon + Intel)** | `ArcSSH-<ver>-macos-universal.dmg` | 通用二进制（`arm64` + `amd64`），拖入 `/Applications` 即可，包内同步附带通用架构 `arcssh-mcp`。 |
| **Linux (x64)** | `ArcSSH-<ver>-linux-amd64.deb` / `.rpm` / `.AppImage` | 安装 `/usr/bin/arcssh`、`/usr/bin/arcssh-mcp`、桌面入口与应用图标。 |
| **Android (8.0+ / 适配 16KB 页)** | `ArcSSH-<ver>-android-universal.apk` | 通用 APK（`arm64-v8a`、`armeabi-v7a`、`x86_64`），支持 AndroidKeyStore 加密、前台保活与扩展功能键栏。 |

```powershell
# Windows 校验安装包哈希 (PowerShell)
Get-FileHash .\ArcSSH-0.14.1-windows-amd64-setup.exe -Algorithm SHA256
# Windows ARM64 安装包：
Get-FileHash .\ArcSSH-0.14.1-windows-arm64-setup.exe -Algorithm SHA256
```

```bash
# macOS / Linux 校验安装包哈希
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

---

## 1 分钟接入 SSH MCP

1. 打开 **设置 → 扩展 → MCP 安全网关**（或点击标题栏的 **MCP** 按钮）。
2. 点击 **安装到 `~/.arcssh/bin`**，保持跨版本升级固定不变的命令路径。
3. 选择目标 AI 客户端（**Claude Code、Claude Desktop、Cursor、Windsurf、VS Code、Codex、Antigravity 或 OpenCode**），点击 **预览写入**（自动增量合并并生成 `.bak` 备份），或手动配置：

```json
{
  "mcpServers": {
    "arcssh": {
      "command": "~/.arcssh/bin/arcssh-mcp"
    }
  }
}
```

- **只读与诊断（10 个工具）**：`arcssh_list_hosts`、`arcssh_list_services`、`arcssh_host_status`、`arcssh_discover_services`、`arcssh_sftp_list`、`arcssh_sftp_read`、`arcssh_sftp_tail`、`arcssh_exec_readonly`、`arcssh_exec_batch_readonly`（2–20 台并发巡检）、`arcssh_exec_poll`
- **受控执行与传输（6 个工具）**：`arcssh_exec`、`arcssh_exec_start`、`arcssh_exec_stop`、`arcssh_sftp_write`、`arcssh_sftp_relay`、`arcssh_open_terminal`

**高危命令人工确认。** 主机需有标准读写或完全权限。内置助手还需开启「允许修改」。外部客户端支持 MCP 表单问询时，`arcssh_exec` 和 `arcssh_exec_start` 会在对话中请求确认，极高危命令需输入确认词。ArcSSH 信任客户端提交的答复，请只向可信的客户端开放读写权限。

“放行本次”仅执行当前命令。“放行同类”仅在当前内置对话或外部 MCP 会话内有效，限同一主机、执行方式、动作和目标。例如，`systemctl restart demo` 与 `systemctl restart demo.service` 视为等价。支持部分服务管理命令、容器操作及绝对路径的服务脚本，脚本参数须一致。生产主机、极高危命令及自定义强制审批仍逐次确认。外部客户端若让多个聊天共用一个 MCP 会话，授权也会共用。

不支持表单时，由 ArcSSH 桌面弹窗确认。此时若桌面端未运行，请先打开 ArcSSH。拒绝、取消或超时后，命令不会执行，也不会再次弹窗。

---

## 安全与数据目录

- **数据与程序隔离**（可通过 `ARCSSH_DATA_DIR` 覆盖，或在可执行文件旁放置 `portable.arcssh` 启用便携模式）：
  - Windows：`%APPDATA%\ArcSSH` · macOS：`~/Library/Application Support/ArcSSH` · Linux：`~/.config/arcssh` · Android：`filesDir/arcssh`
- **零明文保险库**：AES-256-GCM（`gcm:v1:`），主密钥交由 Windows DPAPI、macOS Keychain、Linux Secret Service 与 Android Keystore 原生托管，支持主密码应用锁。
- **7 层 MCP 防线**：主机可见范围隔离、5 级规则继承、只读/生产硬锁、一键紧急全局只读开关、审批时显示完整命令、密钥脱敏 + 主机/IP 假名脱敏及结构化审计日志。

安全漏洞反馈请见 [SECURITY.md](SECURITY.md)。

---

## 从源码构建与协议

```bash
# 环境要求：Go（见 go.mod）、Node 22+、pnpm 10+、Wails CLI v2.17.1
pnpm --dir frontend install
wails dev
```

各平台打包脚本：`.\scripts\build-windows-installer.ps1`、`bash scripts/build-macos-dmg.sh`、`bash scripts/build-linux-packages.sh`、`bash scripts/build-android-apk.sh release`。贡献指南见 [CONTRIBUTING.md](CONTRIBUTING.md)。

本项目基于 [Apache License, Version 2.0](LICENSE) 开源。
