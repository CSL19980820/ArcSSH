# 05｜AI 智能体、插件架构与国际化生态深度对比报告

> **对比对象**：ArcSSH（`v0.11.0`，Go + Wails v2 + React 19） vs Netcatty（源码主线基线，`package.json` 实测 Electron 45 + React 19 + TypeScript）  
> **调研范围**：双方源码级核查——AI 运维工作流、外部 AI 助手集成、安全与隐私防线、插件扩展平台、多语言国际化、安装包分发渠道与开源社区运营。  
> **核心结论先行**：Netcatty 在“AI 开箱即用体验、交互细腻度、多语种与包管理器分发”上明显领先，因此普通用户一上手就会觉得它的 AI 更顺手；但 ArcSSH 在“受控 SSH MCP 的 7 层企业治理防线、脱离桌面端独立运行、14MB 原生轻快体量以及原生 Android 端”上具备本质优势。在插件领域，Netcatty 投入了超过 **4.6 万行非测试代码**才撑起一套尚处不稳定阶段的沙箱插件平台，ArcSSH 切忌盲目照搬，而应坚持**“不自带 Node/CLI 运行时保持极简包体：自动识别本机已安装代理工具 + 未安装时界面协助一键安装 + 可配置标准 ACP 协议驱动（默认支持 Pi）+ 复用 7 层 MCP 防线 + 轻量声明式运维技能包”**实现轻装反超。

---

## 一、AI 运维正面硬碰硬深度拆解

### 1.1 竞品 Netcatty Catty Agent 完整工作流拆解

Netcatty 并没有把 AI 当成附带的聊天窗口，而是把 AI 深度织进了终端、工作区、Vault 主机库、SFTP、远程桌面与插件页面六大场景中，形成了一套完整的“终端内嵌 AI 工作流”。

#### （1）常驻侧边栏挂载保持与“停泊态”性能优化

很多桌面软件切换标签页时会卸载侧边栏，导致用户写到一半的问题、刚贴进去的日志或正在流式输出的回复瞬间消失。Netcatty 在 `components/AIChatSidePanel.tsx` 中用两个明确策略解决了这个问题：

- **智能保留挂载**：通过 `shouldKeepAIChatSidePanelMounted` 与 `hasAIChatSidePanelRetainedContent` 判断，只要面板当前可见、该作用域下的对话已有消息、草稿框里有未发送的文字/附件/选中的技能、或者会话仍在流式生成，组件就保持挂载不被销毁。
- **隐藏时进入“停泊态”（`parked`）**：当用户切走标签页时，`AIChatPanelContent.tsx` 收到 `parked=true` 后会暂停渲染庞大的消息列表和浮层菜单，同时保留底部输入框预热和后台流式接收。切回标签页时对话瞬间呈现，既不丢内容也不拖慢其他标签页的渲染。

#### （2）作用域绑定、多主机上下文注入与跨机编排

Netcatty 把每一次对话明确绑定到三种作用域之一：`terminal`（单终端）、`workspace`（多窗格工作区）、`global`（跨工作区全局），并在 `infrastructure/ai/cattyAgent/systemPrompt.ts` 中自动组装上下文：

- **丰富的实时环境画像**：不仅注入主机名、标签和连接状态，还把协议（SSH / Local / Mosh / Serial / VNC / RDP）、操作系统、用户名、Shell 类型、设备类型（如思科/华为网络设备）、跳板机路径（`hostChain`）以及当前活跃的端口转发规则全部拼入系统提示词。
- **针对提示词缓存优化排版**：系统提示词把长段静态操作规范放在开头，把动态变化的作用域、主机列表、权限模式、用户技能和插件视图数据追加在尾部，避免大模型服务商的提示词前缀缓存在每轮对话都失效。
- **跨主机批量编排与长任务异步机制**：在 `skills/netcatty-mcp/SKILL.md` 与 `electron/bridges/mcpServerBridge/` 中，Netcatty 设计了“按需懒加载工具集”（`load_netcatty_tools`），平时只暴露核心工具避免占满上下文；遇到多台机器搭集群（如 Docker Swarm 初始化与节点加入）时，动态加载 `terminal_bulk` 工具集，提供：
  - `terminal_execute_bulk`：对 2–20 台主机并发执行短命令，采用全有或全无的预校验（只要任一会话 ID 无效则全部不执行）；
  - `terminal_start_bulk` / `terminal_poll_bulk` / `terminal_stop_bulk`（以及单机版 `terminal_start/poll/stop`）：专门应对编译、日志追踪、扫描等超过 60 秒的长耗时命令，通过偏移量增量轮询并提示模型每 30 秒检查一次，减少 Token 浪费。
- **跨协议和资产协同**：AI 不仅能跑 SSH 命令，还能直接读 VNC/RDP 远程桌面截图（支持千分比归一化坐标高清局部放大排障，见 `systemPrompt.ts` 与 `components/ai/toolArtifacts/RemoteDesktopArtifactCard.tsx`），还能直接帮用户把一段杂乱文本解析成结构化服务器配置，经 `dryRun: true` 预览后调用 `vault_hosts_create` 写入主机库，或把排障文档沉淀到 Vault 笔记、把常用脚本写成多步自动化脚本。

#### （3）对话管理与高频微交互细节

围绕真实的日常运维排障习惯，Netcatty 在 `components/AIChatPanelContent.tsx`、`components/AIChatSessionHistoryDrawer.tsx` 和 `components/ai/ChatInput.tsx` 补齐了大量顺手细节：

- **完整的会话生命周期管理**：历史抽屉支持“当前作用域 / 全部对话”双视图切换、模糊搜索、行内重命名、批量勾选删除、全量 JSON 备份导出与按 ID 合并导入、单会话导出（Markdown / JSON / TXT）；当某个终端或工作区被关闭后，对应聊天会标记为 `scopeDangling` 而不丢失，用户可通过全局管理器或直接在输入框敲 `/chats`、`/rebind <n>` 重新绑定到当前终端。
- **容错与分支探索**：支持“撤销上一轮”（在安全边界回退并恢复当时选中的技能胶囊）、“从任意已完成的助手回复处分叉新会话”（`onForkFromMessage`）、上下文占用环形仪表盘与 `/compact` 手动/自动摘要压缩、长对话右侧快速跳转导航（`ChatJumpNav.tsx`），以及运行中给外部 Agent 实时纠偏（`steer`）。
- **高频快捷输入**：支持 `@` 提及当前工作区主机或 Vault 笔记、`/` 唤出系统斜杠命令、自定义快捷提示语（`quickMessages`）和用户技能（`userSkills`），还能粘贴/拖入图片和文件，以及识别终端选中文本作为内联附件。

#### （4）渲染组件与审批/危险命令拦截

- **流式排版与零卡顿代码高亮**：`components/ai-elements/messageResponse.tsx` 基于 `streamdown` 与 `@streamdown/cjk` 实时渲染流式 Markdown（标题、表格、列表、引用、行内代码）；检测到代码块围栏时，才在用户停止打字的空闲帧异步预热精细裁剪版 Shiki 高亮器（`components/ai-elements/streamdownCodePlugin.ts`，覆盖约 75 种运维/配置/编程语言，采用纯 JS 正则引擎、最多缓存 256 份结果）。需要强调一个源码实锤事实：**Netcatty 的普通 Markdown 代码块提供的是复制能力以及专门的可下载文本文件卡片（`netcatty-file` 围栏块，由 `ChatFileReply.tsx` 渲染预览和保存），并未给普通代码块加“一键填入终端输入框”或“一键在终端执行”按钮**——因为它的核心路径是让 Agent 直接通过工具调用去跑命令，并在消息流中渲染结构化产物卡片（终端读屏卡片、可点击跳转的 Vault 资产卡片、远程桌面缩放截图卡片、插件交互产物卡片）。
- **行内嵌入式审批与智能命令拆包**：在 `components/ai-elements/tool-call.tsx` 中，确认模式（`confirm`）下的写操作或命令执行不会粗暴弹全屏遮罩打断当前视野，而是直接在消息流内部生成审批卡片（焦点在卡片上时按 Enter 单次放行，且做了防误触保护，焦点在复制/展开等子按钮上按 Enter 不会触发放行）。更贴心的是 `extractDisplayCommand` 函数会自动剥离外层 `zsh -lc` 和内部 `netcatty-tool-cli exec --session ... --` 包装，把真正要发往远端主机的那条命令清清楚楚亮给用户审查。
- **外部 MCP 非阻塞悬浮审批**：针对外部客户端通过 MCP 发起的请求，`components/ai/ExternalMcpApprovalsHost.tsx` 常驻在右下角以半透明悬浮卡片展示，附带系统桌面通知，提供“放行本次 / 放行本会话 / 放行该主机此类命令 / 放行该主机全部能力”按钮。
- **分级黑名单与权限三态**：全局与主机权限分为 `observer`（只读观察）、`confirm`（变更确认）、`auto`（自动执行，仅受黑名单约束）三态；`lib/commandBlocklist.json` 与 `infrastructure/ai/cattyAgent/safety.ts` 按 Shell 类型（`common` / `posixNative` / `posix` / `powershell`）内置了防 ReDoS 检测的危险命令正则黑名单（覆盖 `rm -rf`、磁盘擦写、关机重启、`curl | sudo bash`、`eval`、子命令替换、PowerShell `Remove-Item -Recurse -Force` / `iex` 等）。

#### （5）15 家模型供应商 + 9 大外部 CLI/SDK 深度桥接

Netcatty 同时支持“直连大模型 API”和“纳管本机已安装的外部 AI 编程助手”两条路：

- **15 种预设大模型供应商**（`infrastructure/ai/types.ts`）：内置 `hualong`（华龙算力）、`zhenapi`（真API）、`openai`、`anthropic`、`google`、`ollama`、`openrouter`、`opencode-go`、`qwen`（通义千问）、`deepseek`、`kimi`、`zhipu`（智谱）、`doubao`（豆包）、`mimo` 及 `custom` 自定义。底层统一归约到 OpenAI / Anthropic / Google 三套协议族，支持 OpenAI Chat Completions 与 Responses 双端点、自定义请求头加密、自签名证书跳过、自动拉取模型列表与上下文窗口，且所有 API Key 通过 Electron `safeStorage` 加密存储，渲染进程只传占位符 `__IPC_SECURED__`，由主进程 `electron/bridges/aiBridge.cjs` 在发包瞬间替换注入，密钥不经 IPC 明文暴露。
- **9 款外部 AI Agent 官方 SDK / ACP 桥接**（`infrastructure/ai/managedAgents.ts` 与 `electron/bridges/aiBridge/sdk/`）：自动扫描系统 PATH 并支持手动配置，覆盖 **Claude Code、Codex（支持 SDK 与实验性 App-Server 双传输及结构化提问卡片 `CodexUserInputCard.tsx`）、GitHub Copilot、Antigravity（`agyAcpDriver.cjs`，ACP 协议）、Cursor（支持 API Key 或本地 `cursor-agent` CLI 登录双鉴权与独立 Worker 进程）、CodeBuddy（专设 `tsconfig.codebuddy-sdk-contract.json` 锁死与 SDK 0.3.258 的类型契约，支持推理强度、最大轮次、美元预算上限、沙箱模式、文件检查点回滚、不落盘内存会话以及结构化澄清卡片 `CodebuddyElicitationCard.tsx`）、OpenCode、Grok（ACP 与 headless streaming-json 双传输）、MiMo**。
- **MCP 与 Skills+CLI 双集成模式**：给外部 Agent 提供 Netcatty 能力时，用户可在“标准 MCP 服务（`netcatty-remote-hosts`）”与“Skills + 轻量 CLI 启动器（`netcatty-tool-cli`）”之间切换；打包配置（`electron-builder.config.cjs`）明确剔除各外部 CLI 动辄上百 MB 的原生二进制，坚持“自带本机 CLI”原则，只随包分发轻量的 JS SDK 胶水层。
- **双向可逆假名隐私脱敏**：容易被外界忽视的是，Netcatty 在 `electron/shared/aiPrivacyService.cjs` 与 `electron/mcp/externalMcpRedaction.cjs` 中已经实现了相当扎实的**会话级双向可逆脱敏**——开启后，主进程用 6 字节随机盐为每个会话生成 `[NC_<nonce>_IP_1]`、`[NC_<nonce>_HOST_1]`、`[NC_<nonce>_SECRET_1]` 等假名占位符，在送往大模型前自动替换公网 IP（可选内网 IP 与自定义 CIDR）、私钥、Bearer 令牌、URL 密码及自定义 RE2 正则敏感词，待模型返回工具调用参数时再由主进程严格还原为真实地址或内容去执行；一旦隐私策略修改，所有旧会话立刻失效防泄漏。

---

### 1.2 我方 ArcSSH “双轨 AI 架构”源码全景复核

必须基于真实源码客观肯定 ArcSSH 的已有积累，杜绝把已有能力误判为缺失。ArcSSH 目前已落地的是一套**安全边界极其清晰的双轨 AI 架构**：

#### 轨道一：独立受控 SSH MCP（`cmd/arcssh-mcp/`、`internal/mcpcore/`、`internal/mcpbridge/`、`frontend/src/components/mcp/`）

- **双模独立运行与离线可用**：独立 Go 可执行程序 `arcssh-mcp`（同时支持 stdio 与 Streamable HTTP，默认监听 `127.0.0.1:18930/mcp`，若开启远程绑定则强制要求 `allowRemote` 与非空 `allowedHosts`/`allowedOrigins` 白名单）。即便 ArcSSH 桌面端完全关闭，外部 AI 助手仍可顺畅调用只读与免审诊断工具；一旦触发高危或需人工确认的命令，自动尝试连接桌面审批桥，桌面端未运行时**严格拒绝（fail-closed）**。
- **一键稳定路径安装与广覆盖客户端模板**：支持一键将 `arcssh-mcp` 安装到固定路径 `~/.arcssh/bin/`（软件升级不破坏外部配置）；内置 **8 款主流 AI 助手一键预览合并写入（自动生成 `.bak` 备份）**——Claude Code、Claude Desktop、Cursor、Windsurf、VS Code、Codex、Antigravity、OpenCode，并在 `frontend/src/lib/mcpConfigTemplates.ts` 中额外提供 Cline/Roo Code、Trae、Cherry Studio、通用 JSON 等共 **12 套 stdio 模板（11 款客户端 + 通用 JSON）与 7 套 Streamable HTTP 模板（6 款客户端 + 通用 HTTP JSON）**。
- **12 个高频运维工具**（工具注册见 `internal/mcpcore/executor.go`，Schema 契约见 `internal/mcpcore/protocol.go`，风险分级见 `internal/mcpcore/classifier.go`）：覆盖主机列表、状态探针、服务列表与服务发现、SFTP 列表/读取/尾部追踪（`arcssh_sftp_tail`）/写入/跨机中转（`arcssh_sftp_relay`）、受限只读执行（`arcssh_exec_readonly`）、通用受控执行（`arcssh_exec`）以及唤醒桌面端指定目录终端（`arcssh_open_terminal`），均支持按 `hostName` 或 `hostId` 解析。
- **7 层企业级权限与安全防线**（`internal/mcpcore/policy.go`、`classifier.go`、`redact.go`、`frontend/src/components/mcp/McpApprovalDialog.tsx`）：
  1. **可见范围隔离**：支持全量可见或仅白名单分组/主机可见，隐藏主机对模型完全不可见；
  2. **5 级权限继承与透明溯源**：`全局默认 → 祖先分组 → 子分组 → 主机覆盖 → SFTP 目录白名单（all/selected/none）`，界面可直观预览每台主机的最终生效级别及来源标签；
  3. **主机级硬锁与一键急停**：主机支持 `ReadOnly` 只读保护锁与 `IsProduction` 生产环境标记，另有一键“应急只读锁（`EmergencyReadOnly`）”瞬间把全盘写入权限压回只读，且遵循只收不放原则；
  4. **防绕过风险分类器**：`classifier.go` 区分只读诊断白名单、写入变更与高危/不可逆操作，专门拦截 `$()`、反引号、`sh -c`、管道喂给 Shell、Python/Perl/Node 一行执行、`awk system()`、`/dev/tcp/`、`find -exec/-delete`、无 `WHERE` 的 `DELETE`、系统关键目录写入（`/etc`、`/boot`、`authorized_keys` 等）及读取 `/etc/shadow`、`.ssh/*`（含通配符绕过），同时支持用户自定义正则/关键字规则强制审批或直接拒绝；
  5. **完整命令桌面逐次审批**：`McpApprovalDialog.tsx` 展示倒计时进度条、请求队列、调用客户端名称、目标主机、红色生产警报条、触发原因与完整命令原文；**对高危操作和生产主机严格禁用“1 小时内放行相同请求”**，只能单次放行或按 Esc 拒绝；任何策略变更都会提升 `Generation` 版本号，立即作废全部在途审批与限时缓存；
  6. **全字段脱敏与输出截断**：`redact.go` 自动抹除主机已知真实凭据明文、私钥块、Bearer 令牌与命令行密码参数赋值，并在合法 UTF-8 字符边界强制截断至 256 KiB；
  7. **持久化合规审计账本**：每次调用脱敏后按行落盘 `mcp-audit.jsonl`，支持保留天数（默认 30 天）与最大条数（默认 2000 条）治理。

#### 轨道二：内置 Pi Agent 抽屉与技能管理器（`internal/piagent/`、`frontend/src/components/pi/`）

- **天然继承同一套安全围栏**：`internal/piagent/runtime.go` 为每次提问向本地 `mcpbridge` 申请绑定到“已勾选主机列表 + 只读/允许修改开关”的临时令牌，将内嵌的 `arcssh-pi-mcp-bridge.mjs` 注入 Pi CLI，强迫模型只能调用 `arcssh_*` 受控工具（关闭 Pi 所有内置本地文件/Shell 工具），因此内置助手同样受 7 层防线与桌面审批框约束。
- **实用的多机勾选与终端联动**：`PiAgentDrawer.tsx` 位于主界面右侧（随主应用常驻槽挂载，关闭抽屉时销毁 DOM 但消息列表保存在全局 `piStore` 内存中），支持多选上下文主机、一键切换“只读排查 / 允许修改”、切换模型与 4 档思考强度（无/低/中/高）、4 条快捷排查入口、折叠查看工具调用参数与结果、显示 Token 消耗，以及在终端选中输出后右键“询问 AI”（自动截取最后 200 行并附带主机名和当前目录）。
- **设计克制的 3 源技能管理器**（`internal/piagent/skills.go`、`PiSkillsManagerModal.tsx`）：内置 2 份运维手册技能（`arcssh-ops-diagnostics`、`arcssh-terminal-handbook`），支持导入自定义 `SKILL.md`/文件夹，并自动扫描本机 `~/.pi`、`~/.claude`、`~/.codex`、`~/.agents` 下的外部技能；最可贵的是**外部本机技能默认全部隔离关闭**，须用户预览内容并显式打开开关才生效，杜绝无关编程技能污染运维上下文。

---

### 1.3 架构对比全景与“体感差距 vs 安全领先”根因剖析

```mermaid
flowchart LR
  subgraph NC["Netcatty AI 架构：重体验、宽生态、应用内全流程"]
    N_UI["常驻侧边栏（parked 停泊保活 + 历史抽屉 + 分叉/压缩）"]
    N_AG["内置 Catty（15 家直连 API）+ 9 大外部 SDK/ACP 驱动"]
    N_PRIV["主进程会话级双向可逆假名脱敏"]
    N_TOOL["动态按需工具集（单机/批量2-20台/长任务/Vault/VNC截屏/插件工具）"]
    N_SAFE["行内/悬浮审批 + 3态权限 + 分Shell黑名单"]
    N_UI --> N_AG --> N_PRIV --> N_TOOL --> N_SAFE
  end

  subgraph ARC["ArcSSH 双轨 AI 架构：重治理、轻核心、独立离线"]
    A_EXT["外部 8+ 款 AI 客户端（stdio / HTTP）"]
    A_PI["内置 Pi 抽屉（单轮短进程 + 3源隔离技能库）"]
    A_MCP["独立 Go 程序 arcssh-mcp（桌面关闭仍可只读诊断）"]
    A_SEC["7 层企业防线（可见隔离/5级继承/生产硬锁/急停/防绕过分类/逐次审批/脱敏审计）"]
    A_EXT --> A_MCP
    A_PI --> A_MCP
    A_MCP --> A_SEC
  end
```

把双方放在真实运维场景里逐项拆解，就能一眼看清**为什么普通用户主观觉得 Netcatty 的 AI 体验远好于 ArcSSH，以及 ArcSSH 真正压过对手的底牌究竟在哪里**：

| 对比维度 | Netcatty（源码实测） | ArcSSH（源码实测） | 体感差异与胜负归因 |
| :--- | :--- | :--- | :--- |
| **开箱即用门槛** | 填入 API Key 即可从 15 家预设供应商直接开聊（含国内直连模型与低门槛中转商），本地装过 Claude/Codex 还能自动发现一键启用 | 安装包**未打包** Node.js 与 Pi CLI（见 `scripts/build-windows-installer.ps1`）；打开抽屉首屏大概率看到“未检测到可用的 Pi CLI 运行时”，且需在设置中手动填写 CLI 路径与原始环境变量键值对（`SettingsDialog.tsx:1225`） | **Netcatty 完胜**。这是普通用户弃用 ArcSSH 内置 AI 的第一道死门槛 |
| **多轮对话与历史管理** | 完整多轮上下文记忆、IndexedDB 持久化、历史抽屉搜索/重命名/导出导入、全局跨会话管理、撤销上一轮、消息分叉、上下文压缩 | `internal/piagent/runtime.go:186` 每次发送都以 `--no-session` 启动全新临时子进程，前端 `piStore.ts` 也未把历史轮次回传给后端——**实质上是“单轮无状态问答”**；仅内存暂存消息，关闭应用即清空，无历史抽屉 | **Netcatty 完胜**。无法连贯追问（如“刚才那个进程是谁起的？”），排障效率折损极大 |
| **回复可读性与互动感** | 流式 Markdown 排版 + CJK 优化 + 75 种语言空闲预热高亮 + 结构化工具产物卡片（可跳 Vault、缩放 VNC 截屏）+ 可下载文件卡片 | `PiAgentDrawer.tsx:411` 用纯 `<div className="whitespace-pre-wrap">` 裸渲染全文——表格、标题、代码块全部显示原始星号和反引号，无语法高亮、无代码一键复制/回填终端按钮 | **Netcatty 完胜**。在运维排障场景中，纯文本墙与清晰高亮排版的情绪和阅读落差极强 |
| **多主机与复杂排障编排** | 自动注入工作区多机全量画像（OS/Shell/跳板机/端口转发）；支持 2–20 台原子批量执行、长耗时命令异步启动/轮询/中止、VNC/RDP 视觉读屏联动 | 仅传简单主机名/IP 摘要串；缺乏批量并发工具和长耗时异步任务机制，所有命令受默认 30 秒超时约束，跑构建或抓包易超时失败 | **Netcatty 领先**。复杂多机任务表现更像“能干活的搭档” |
| **外部 AI 助手接入方式** | 仅 3 款（Claude/Codex/Grok）一键配置 + 通用提示词；外部 MCP 依赖桌面端主进程运行，**关掉 Netcatty 桌面端即全线断开** | 独立 Go 二进制 `arcssh-mcp`，一键稳定路径安装 + 8 款客户端预览写入带 `.bak` 备份 + 12 套 stdio / 7 套 HTTP 模板；**桌面端关闭时只读诊断照常运行** | **ArcSSH 领先**。对重度使用 Cursor/Claude Code/Codex 的研发人员更友好、更稳健 |
| **企业安全与权限治理** | 全局/主机 3 态模式 + 运行时放行授权（**右下角悬浮框甚至允许一键“永久放行该主机全部能力”**）+ 分 Shell 黑名单；无分级权限继承树、无生产硬锁、无目录白名单、无独立合规审计账本 | **7 层防线完备**：可见范围隔离 + 5 级继承树与来源预览 + 主机只读/生产硬锁 + 一键应急只读急停 + 防绕过分类器 + 高危/生产禁限时放行的逐次确认 + 全量脱敏与持久化 `mcp-audit.jsonl` | **ArcSSH 绝对领先**。这是企业运维敢把生产堡垒机/服务器接给 AI 的真正底线 |
| **隐私脱敏机制** | **双向可逆假名脱敏**：主进程把公网 IP/内网 CIDR/私钥/凭据替为随机假名送模型，执行前严格还原；改策略即淘汰旧会话 | **单向输出脱敏**：抹除已知主机密码、私钥、Bearer 与密码参数并截断至 256 KiB；但不支持 IP/域名假名化后仍由模型无感执行命令 | **各有千秋**：Netcatty 双向假名脱敏极有巧思，ArcSSH 已知主机密文擦除更直接 |
| **审批交互心智** | 聊天流内嵌卡片 + 外部 MCP 右下角非阻塞悬浮卡片（Enter 快捷放行、命令自动拆包），日常高频操作心流不断裂 | 全屏遮罩式模态弹窗（`McpApprovalDialog.tsx`），生产红线极醒目、不易误点，但在连发多条中等写操作时视觉打断感较强 | **Netcatty 日常顺手，ArcSSH 红线更严**，最佳解是按风险分层（中风险行内、高危/生产强弹窗） |

**一句话总结第一回合**：用户之所以主观觉得 Netcatty 的 AI 更好用，并不是因为 ArcSSH 没有 AI，而是因为 **ArcSSH 把 80% 的工程心力花在了“看不见但极硬核的 MCP 安全治理内核”上，却让用户第一眼看到的内置抽屉停留在“需要自配 Node/CLI、单轮无记忆、纯文本输出”的极客原型态**；而 Netcatty 把用户进门前 3 分钟能感受到的每一处体验（零配置直连、多轮会话抽屉、流式高亮、行内审批卡片、多机上下文）全都打磨到了商业产品水准。

---

## 二、插件系统深度解剖：46,885 行代码的豪华与代价

如果说 Catty Agent 是 Netcatty 吸引用户上手的“门面”，那么它的插件平台就是整个仓库里野心最大、工程量最惊人的重型投入。按实测代码统计，Netcatty 仅插件平台本身（`electron/plugins/`、`components/plugins/`、`packages/plugin-sdk/`、`packages/plugin-contract/`、`packages/plugin-cli/`）就包含 **157 个非测试源码文件、46,885 行代码**（进一步扣除测试与 `fixtures/` 目录后仍达 **145 个文件、46,482 行**；含全部测试与 Schema 共 304 个文件）——这一套插件基础设施的体量，已经超过了整个 ArcSSH 前端仓库的总行数（43,241 行）。

### 2.1 Netcatty 安全优先插件平台架构拆解

Netcatty 没有走传统 Electron 应用“把第三方插件脚本直接 `require()` 进主进程或渲染进程”的老路（那种做法一旦装了恶意插件，所有 SSH 密码和私钥都会被一键偷走），而是自研了一套“离线沙箱 + 宿主代画 UI + 宿主凭证/隧道代理”的高隔离体系。

```mermaid
flowchart TB
  subgraph SANDBOX["离线浏览器沙箱（隐藏 BrowserWindow，无 Node / 无直连网络）"]
    P_JS["插件业务逻辑（普通 React / DOM + @netcatty/plugin-sdk）"]
    P_TREE["虚拟 UI 树变异 + 校验后 CSS + 资源引用"]
    P_JS --> P_TREE
  end

  subgraph MAIN["Electron 主进程安全边界"]
    SUP["RuntimeSupervisor（生命周期 + 连续崩溃隔离熔断）"]
    PERM["PermissionEngine（Allow / Ask / Deny 三态 + 4级作用域 + 声明哈希绑定）"]
    BROKER["能力代理层（Network / FS / SecretLease / ByteStream / Vault SSH 隧道）"]
    VAL["树结构与 CSS 校验（4096节点 / 深度32 / 120fps限流 / SVG转PNG）"]
  end

  subgraph HOST_UI["主渲染进程（受信任界面）"]
    SHADOW["Closed Shadow DOM（PluginRemoteSurface，事件序列化回传）"]
    SLOTS["6 类宿主原生重组件插槽（Monaco / DataGrid / ER / Metric / BI / SplitPane）"]
    DIALOG["受信任原生权限弹窗（PluginPermissionHost，禁止插件伪造）"]
  end

  P_TREE -->|"MessagePort 结构化克隆"| VAL --> SHADOW
  SHADOW -->|"具名插槽 Portal 挂载"| SLOTS
  P_JS -->|"RPC 请求"| PERM --> BROKER
  PERM --> DIALOG
  SUP -.-> SANDBOX
```

#### （1）离线沙箱与三类运行时分级

在 `domain/pluginRuntimePolicy.cjs` 与 `electron/plugins/browserPluginRuntime.cjs` 中，Netcatty 将插件严格分为三类：
- **静态主题包（`data`）**：纯 JSON 配色数据，不启动任何代码执行环境；
- **普通浏览器插件（`browser`，默认市场准入路线）**：运行在一个隐藏的无头 `BrowserWindow` 沙箱里，开启 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、`webgl: false`、`devTools: false`，每个插件分配独立的无缓存分区；更彻底的是，主进程会把该分区的代理强制指向黑洞端口 `127.0.0.1:9`、开启离线网络模拟（`enableNetworkEmulation({ offline: true })`）、禁用 WebRTC 未代理 UDP、禁止下载/弹窗/导航，并在 `webRequest.onBeforeRequest` 中拦截除本插件私有协议令牌之外的一切网络请求。为降低隐藏窗口冷启动耗时，还额外维护了预热窗口池（`browserRuntimePool.cjs`）；
- **高级实用进程插件（`utility`）**：需要 Node.js 能力、伴生原生程序或终端输入/输出流拦截器的插件，被普通插件市场直接拒之门外，必须由用户显式设置 `NETCATTY_PLUGIN_DEV=1` 开发模式才允许加载（官方复盘文档 `docs/plugin-platform/review-2026-10.md` 坦承，实用进程本质上带有环境级 Node 权限，并非细粒度沙箱）。

#### （2）Closed Shadow DOM + 宿主渲染 UI + 6 类原生重组件插槽

既然插件脚本不能碰主窗口 DOM，又不能给每个插件塞一个笨重割裂的 `<iframe>`，Netcatty 在 `components/plugins/PluginRemoteSurface.tsx` 与 `docs/plugin-platform/host-rendered-ui.md` 中实现了一套“远程 DOM 宿主代画”机制：
- 插件在离线沙箱里用普通 React 或 DOM 写界面，SDK 把界面结构序列化成纯数据树通过 `MessagePort` 发给主进程；
- 主进程逐批校验硬上限（最多 **4,096 个节点、嵌套深度 32、文本属性上限 1 MiB、CSS 上限 128 KiB、每秒最多 120 次更新**），剔除 `<script>`、事件处理器、外链 URL、危险 CSS 选择器；连插件里的 SVG 图片都要经隔离解码器统一光栅化成 PNG 再返回宿主，防止原始 SVG 夹带脚本；
- 主窗口在 **Closed Shadow DOM** 里将这棵数据树还原为真实界面，注入 7 个宿主语义主题变量（`--background`、`--foreground`、`--primary` 等），并拦截所有点击、滚轮、拖拽、快捷键和中文输入法组合事件，节流并序列化后送回沙箱；
- 对于数据库 SQL 编辑器、十万行结果表、监控折线图这类靠跨进程同步肯定会卡顿的重型组件，Netcatty 在 `components/plugins/primitives/PluginWidgetRenderer.tsx` 开了 6 类受信任宿主原生插槽：**Monaco 代码编辑器（`code-editor`）、虚拟化数据表格（`data-grid`）、ER 实体关系画布（`er-canvas`）、实时监控指标图（`metric-chart`）、BI 商业图表（`bi-chart`）以及分屏面板（`split-pane`）**。插件只传 JSON 属性配置，宿主直接在主窗口里通过 React Portal 把真组件塞进 Shadow DOM 的具名 `<slot>`，既保证丝滑手感又不交出主窗口权限。

#### （3）Allow / Ask / Deny 三态权限、凭据租约与 Vault SSH 隧道代理

这套权限模型（`electron/plugins/permissionEngine.cjs`、`secureCapabilities.cjs`、`byteStreamBroker.cjs`）的工程严谨度相当高：
- **强声明校验 + 哈希防提权**：插件调用任何能力前，必须先核对清单中是否声明了该权限与目标资源范围，并把安全主体与权限声明做哈希绑定——插件升级如果偷偷扩权，旧授权自动失效；
- **4 级授权作用域 + 实时吊销**：用户审批弹窗（`PluginPermissionHost.tsx`）只由受信任主窗口弹出，支持单次（`once`）、会话（`session`）、本次应用运行（`application`）与永久（`always`）；一旦用户撤销权限，引擎立即发射 `onDidRevoke` 事件，强制掐断该插件所有已建立的活跃字节流 Socket 并中止在途审批；
- **密钥永不落地给插件**：
  - 访问带鉴权的 HTTP 接口时，插件只能向 `credentialBroker` 申请绑定到特定域名操作 ID 的一次性“凭据租约（`credentialLease`）”，由宿主在真正发出网络请求前把明文注入 `Authorization` 请求头，杜绝跨接口重放；
  - 连接内网数据库时，插件申请 `network.hostStream` 权限，通过用户在界面中选定的 Vault 主机由宿主代建 SSH 隧道并透传原始字节流，同时 `byteStreamBroker.cjs` 会固定 DNS 解析结果防重绑定攻击，并无条件封禁云元数据地址、回环控制端口和 Netcatty 自身内部端口；
  - 跑监控采集时，插件申请 `vault.hostExec`，复用宿主 SSH 连接池执行受限采集命令，同样完全看不到用户的密码和私钥。

#### （4）多渠道分发与防篡改校验

通过 `electron/plugins/marketSourcesService.cjs`、`distribution/README.md` 和 `githubInstallService.cjs`，Netcatty 支持四条分发通道：内置官方市场（`plugins.netcatty.app`）、直接从 GitHub 公开 Release 安装、本地导入 `.ncpkg` 离线包（导入后默认禁用等待审查）、以及添加第三方静态市场源（首次从第三方源安装须显式确认风险）。每个市场快照都携带严格 Schema 校验与原始字节 SHA-256 校验，哈希不匹配直接拒绝，绝不降级回退拉取最新版本。

---

### 2.2 官方数据库与监控插件的架构得失及“不稳定阶段”的工程真相

在 `electron/plugins/catalog.json` 中，目前官方仅上架了两个重型插件，却都非常典型：
1. **Netcatty 数据库（`com.binaricat.netcatty-database` v0.3.2）**：号称覆盖 113 种数据库配置（76 个纯 TypeScript 网络协议驱动跨越 SQL/CQL/Redis/MongoDB/Neo4j/消息队列/向量库 13 大协议族 + 37 个目录引擎）、53 引擎 BI 看板、SQL IDE 与 Catty Agent 侧栏协作；
2. **Netcatty 监控（`com.binaricat.netcatty-monitor` v0.2.2）**：无 Agent 跨平台 SSH 集群监控，采集 CPU/内存/磁盘 I/O/网络/GPU 温度曲线，支持进程管理、systemd/Docker/Podman 服务和日志查看、监听端口与阈值告警。

把这两个插件拆开看，就能瞬间理解为什么 Netcatty 首页顶部要挂出醒目公告——**“插件系统和现有的官方插件目前仍处于不稳定阶段”**：

- **把监控拆成插件反而是为了给主程序瘦身，但也带来通信损耗**：对比 ArcSSH，**ArcSSH 的免 Agent 实时主机监控与服务发现（`internal/monitor/`、`internal/service/`、`frontend/src/components/monitor/`、`ServiceMonitorView.tsx`）是原生 Go 直接内置的，零跨进程序列化开销、首屏极速秒开**；Netcatty 把同类监控做成离线浏览器沙箱插件，每轮指标、进程列表和日志都要穿过 `MessagePort` + 虚拟 DOM 树校验 + Shadow DOM 渲染 + 宿主插槽同步，架构绕了一大圈。
- **在浏览器离线沙箱里用纯 TS 重写 76 个数据库网络驱动是极高昂的代价**：因为普通插件禁止使用 Node 原生模块，开发者不得不靠宿主 `network.byte-streams` 透传 TCP 字节流，在浏览器环境里从零维护几十种数据库底层二进制协议，任何微小协议边角或大结果集内存压力都极易触发沙箱崩溃或卡顿。
- **远程 DOM 胶水层极其脆弱且维护成本无底洞**：单一个 `PluginRemoteSurface.tsx` 就写了 1,065 行代码去兜底指针捕获、手势中断、滚轮冒泡、中文输入法选词、快捷键透传和焦点逃逸；官方文档（`docs/plugin-platform/host-rendered-ui.md:70`）也直言：凡是依赖真实 DOM 尺寸测量、自定义 Portal、Canvas 或焦点管理的常规 React 生态组件库，全都需要手工改造适配，并不能直接复用。
- **API 仍在剧烈漂移与类型债堆积**：`docs/plugin-platform/review-2026-10.md` 白纸黑字记录了平台现状：插件 API 仍处于内部测试版（`0.1.0-internal`，无对外稳定承诺），全仓 TypeScript 检查已积累 **773 条历史诊断错误**（其中包含插件集成类型漂移），端到端原生 Electron 验收仍未全面收口。

---

### 2.3 Go + Wails v2 的理性思考：ArcSSH 该不该照搬 Electron 重插件体系？

**结论非常明确：绝对不该照搬。**

把 Electron 45 与 Go + Wails v2 的底层土壤摆在一起对比，答案一目了然：
1. **运行时能力不对等**：Electron 自带完整 Chromium 多进程架构与 Node.js 主进程，能随时开隐藏 `BrowserWindow` + 私有网络 Partition + `MessageChannelMain` 造浏览器沙箱；Wails v2 调用的是操作系统自带的 WebView2 / WKWebView / WebKitGTK 单窗口渲染，**没有内置多进程无头浏览器池，也没有内嵌 Node 运行时**。若硬要在 Wails v2 里造同款浏览器沙箱插件平台，要么把整个应用体积从 14 MB 撑爆到上百 MB，要么安全隔离形同虚设，彻底毁掉 ArcSSH 赖以安身立命的“极速轻快”基因。
2. **投入产出比严重失衡**：投入近 5 万行代码、换来 773 条类型债务和“不稳定阶段”公告，对处于 `v0.11.0` 成长期的 ArcSSH 来说是致命的战略分心。用户来用 SSH 工具，核心诉求从来不是“在 SSH 客户端里塞一个半成品 Navicat”，而是**顺手的终端、飞快的 SFTP、直观的监控、好用的运维技能和安全的 AI 协同**。
3. **更轻、更稳、更安全的弯道超车形态**：ArcSSH 已经手握两张 Netcatty 没有或不如我们的牌——**成熟的受控 MCP 协议内核**和**基于 Markdown 的 3 源隔离运维技能库**。真正适合 Go + Wails v2 的扩展形态是三层轻量化扩展：
   - **能力扩展走外部 MCP 协议**（需要查数据库？需要管 K8s/Docker？直接挂载标准数据库 MCP 或 K8s MCP，或由外部独立进程按标准协议接入，零宿主沙箱负担、零内存常驻开销）；
   - **运维经验扩展走“声明式技能包（Ops Skill Pack）”**：在现有 `SKILL.md` 基础上增加轻量声明式元数据（YAML Frontmatter 定义快捷巡检脚本、只读指标提取命令、结构化结果卡片模板与风险级别），用户一键安装即可获得“Nginx/Redis/MySQL/K8s/Docker 专精排障能力”，纯文本可读可审计、100% 跨平台、零沙箱逃逸风险；
   - **外观与快捷命令扩展走纯数据 JSON 包**：主题包、语义高亮规则包、命令片段包（`theme.json` / `highlight.json` / `snippets.json`），零代码执行，天然 100% 安全，开发门槛低到运维人员 5 分钟就能写一个分享到社区。

---

## 三、国际化、分发渠道与开源增长生态对比

### 3.1 国际化（i18n）架构与多语完成度对比

这是双方目前差距最悬殊、也最直接影响海外开源增长的一块短板。

| 对比维度 | Netcatty（源码实测） | ArcSSH（源码实测） |
| :--- | :--- | :--- |
| **应用界面支持语种** | **5 种完整界面语言**：`en`（默认）、`zh-CN`、`zh-TW`、`es`（西班牙语）、`ru`（俄语），见 `infrastructure/config/i18n.ts` | **仅简体中文硬编码**：整个 `frontend/src/` 无任何 i18n 框架或翻译字典（唯一匹配是 `hostsStore.ts:354` 的中文拼音排序），`README.zh-CN.md:65` 亦坦承英文界面尚在补齐 |
| **词条规模与模块化** | 每语种拆分为 `core` / `vault` / `terminal` / `ai` / `monitor` / `systemManager` / `scripts` 7 个功能域模块，实测词条数：`en` **4,755**、`zh-CN` **4,758**、`zh-TW` **4,758**、`es` **4,767**、`ru` **4,755** | 0 条前端翻译词条；仅 Windows NSIS 安装向导支持简中/英文双语 |
| **加载与回退机制** | `application/i18n/I18nProvider.tsx` 采用**非英语字典按需懒加载**（首屏只预载当前已选语言，不影响冷启动），支持自动嗅探系统 `navigator.languages`（精确识别 `zh-Hans`/`zh-Hant`/`HK`/`MO`/`TW`），采用 **当前语种 → 同语族基语（如 `zh-TW` → `zh-CN`）→ `en`** 三级回退 | 无 |
| **翻译质量防回归保障** | 内置 4 套自动化单测（`localeParityLocales.test.ts`、`localeCopyRules.test.ts`、`lazyLocaleLoading.test.ts`、`settingsLocales.test.ts`），CI 自动拦截漏译键、占位符错配和违规文案 | 无 |
| **说明文档多语种** | **4 语 README**：`README.md`（英）、`README.zh-CN.md`（简中）、`README.zh-TW.md`（繁中）、`README.ja-JP.md`（日语），另有独立多语文档站 `netcatty.app` | **2 语 README**：`README.md`（英）与 `README.zh-CN.md`（简中） |

**客观评价**：对一个定位开源全球化的开发工具而言，GitHub 首页如果用英文吸引了海外用户，结果下完打开全是中文界面，流失率几乎是 100%。但反过来说，ArcSSH 目前前端规模仅 4.3 万行（远小于 Netcatty 的 4,755 条词条体量），此时引入轻量 i18n 机制并先补齐“简体中文 + English”双语，改动成本仍在完全可控范围内，越早做越省钱。

---

### 3.2 安装包形态、代码签名与多渠道分发对比

| 维度 | Netcatty（实测 `.github/workflows/build.yml` & `electron-builder.config.cjs`） | ArcSSH（实测 `.github/workflows/release.yml` & `README.zh-CN.md`） |
| :--- | :--- | :--- |
| **Windows 安装形态** | NSIS 安装包 + Portable 单文件便携版 + ZIP 免安装版；自带资源管理器右键菜单“Open in Netcatty”和命令行参数 `--open-terminal-path` 拉起本地终端；**但官方 CI 目前仅发 x64**（因捆绑 `mosh`/`et` 缺 ARM64 构建，注释见 `build.yml:185`） | **原生双架构 x64（13.86 MB）与 ARM64（12.87 MB）** 双语 NSIS 安装包，同装 `ArcSSH.exe` + `arcssh-mcp.exe`，免 UAC 用户态安装、支持 `/S` 静默部署及 `portable.arcssh` 便携模式；缺免安装 ZIP 包 |
| **macOS 安装形态** | Universal（arm64 + x64）`.dmg` + `.zip`；**已完成 Apple 正式签名与公证**，且通过 `scripts/afterPackMacUuid.cjs` 生成独立 Mach-O `LC_UUID` 解决 macOS 本地网络隐私误撞其他 Electron 应用的问题 | Universal（arm64 + x64）`.dmg` 附带通用 `arcssh-mcp`；工作流已预埋签名与 `notarytool` 公证脚本，但需配置正式 Apple 开发者证书密钥才能生效 |
| **Linux 安装形态** | x64 & ARM64 双架构，覆盖 `.AppImage` / `.deb` / `.rpm` / **`.pacman`（Arch Linux）** 4 种格式，且针对 Deepin/AlmaLinux 调整了 gzip 压缩与 icon 缓存钩子 | x64 单架构，覆盖 `.deb` / `.rpm` / `.AppImage` 3 种格式，暂缺 Linux ARM64 与 `.pacman` |
| **移动端覆盖** | **无**（纯桌面三端） | **独家优势**：原生通用 `Android .apk`（适配 Android 15 16KB 页对齐 + AndroidKeyStore 硬件加密 + 前台保活 + 扩展功能键栏），与桌面端共享同一套 Go 核心 |
| **包管理器与一键安装** | **渠道极全**：官方自动发版维护 `binaricat/homebrew-netcatty` Cask（`bump-homebrew-cask.sh`）；官方自带 `flake.nix` 且发版后自动提 PR 更新 `nix/release.nix`；社区维护 Windows Scoop（`lemon/netcatty`）；**缺 WinGet** | **仅 GitHub Releases 手工下载**（含 `SHA256SUMS.txt` 与 `latest.json`）；尚无 Homebrew Cask、WinGet、Scoop、Nix Flake 或 AUR |
| **应用内自动更新** | `electron-updater` 全平台自动检测 + 后台静默下载 + 进度条 + 点击“立即重启”原地替换（覆盖 Windows NSIS、macOS、Linux AppImage/deb/rpm/pacman，见 `CHANGELOG.md`） | 仅应用内检测 `latest.json` 版本号并提示跳转下载页，尚无一键下载与校验原地升级 |
| **Windows 代码签名** | 正在申请 **SignPath Foundation** 免费开源代码签名计划，已公开透明发布 `CODE_SIGNING_POLICY.md` 与 `PRIVACY.md`（审批完成前暂未签名） | 工作流已支持 PFX 证书签名，但同样尚未接入 SignPath 等开源免费签名机构 |
| **系统集成深度** | 注册了 `ssh://`、`telnet://`、`jms://`（JumpServer）协议唤醒；Windows 资源管理器目录右键菜单；命令行启动参数 | 具备 Windows 系统托盘常驻与快连菜单；尚无 `ssh://` URL 协议注册与命令行打开指定主机参数 |

---

### 3.3 文档体系、社区运营与开源增长打法对比

把双方仓库放在一起看，可以明显感觉到两者的运营成熟度不在同一个阶段，很多低成本高回报的增长细节非常值得 ArcSSH 直接吸收：

1. **视觉呈现与“3 秒种草力”**：Netcatty 首页把“Catty Agent 单机诊断 + 多机 Docker Swarm 编排”两张高清实战图放在最显眼位置，配合 Trendshift 趋势榜徽章、自动定时更新的 Star History 曲线工作流（`star-history.yml`）、13 个 Linux 发行版彩色 SVG 徽标墙以及独立官网文档站（`netcatty.app`），第一眼就传递出“活跃、现代、大团队打磨”的信任感。ArcSSH 虽然也有 3 张高质量截图和非常坦诚的竞品对比表（这一点口碑极好，不吹牛、敢写短板），但缺少动态 GIF/WebP 演示（尤其是“13.86 MB 秒开 + 7 层 MCP 拦截生产高危命令弹窗”这种一眼震撼的动图）。
2. **微信群与双渠道赞助的实用主义增长**：Netcatty 极其懂中文开发者生态，直接在 README 放出了官方微信交流群二维码（`docs/assets/readme/wechat-group.jpg`）、GitHub Sponsors 与 Ko-fi，更重要的是引入了两家大模型 API 中转商（华龙算力、真API）作为赞助商，并直接把它们做成软件内置的头两位默认供应商预设（带注册赠金链接）——这同时解决了两个痛点：**作者获得持续开源资金反哺，普通新用户不用折腾海外信用卡就能在 1 分钟内体验到内置 AI 运维**。
3. **社区治理自动化**：Netcatty 在 `.github/workflows/` 中配齐了 `issue-format.yml`（Issue 格式校验）、`spam-comments.yml`（垃圾评论过滤）、`grokbot-issue-relay.yml`（自动化问答分流）以及 `generate-release-note.js`（发版说明自动生成），把个人维护者从繁琐的杂务中解放出来。
4. **版本节奏与透明沟通**：Netcatty 已经迭代到 `v1.1.84+`，发版高频、遇到插件不稳定直接把公告置顶在 README 首屏，反而赢得了用户包容；ArcSSH 刚走到 `v0.11.0`，从 `CHANGELOG.md` 能看出其工程基本功极为扎实（实测 218ms 首屏、单版本精简近 4,000 行前端代码和 16% 产物体积），眼下最缺的不是底层功力，而是把这些硬核成果包装成让普通用户“1 分钟看得懂、用得爽”的上手体验与分发触达。

---

## 四、ArcSSH 尚不具备的 AI、扩展与生态细节清单

以下清单基于双方真实源码逐项核对，已严格剔除 ArcSSH 已经具备的能力（例如 ArcSSH 已有受控 SSH MCP 7 层防线、8 客户端一键写入、Pi 抽屉与 3 源隔离技能管理器、免 Agent 实时主机监控与服务发现、终端右键询问 AI、Windows 托盘等，均不误列）：

| 编号 | 分类 | ArcSSH 尚不具备的细节 | 竞品对应源码依据 | 对用户体验的实际影响 | 建议取舍 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **G-01** | AI 零压迫上手与协议扩展 | **本机已安装代理自动识别 + 界面协助一键安装 + 可配置标准 ACP 协议驱动（默认支持 Pi）**：坚持不自带 Node/CLI 运行时，全平台自动扫描已安装的 Pi 及主流 ACP/CLI 工具；未安装时提供清晰的环境自检与一键在本地终端安装引导，并支持自由配置自定义 ACP 协议驱动 | `infrastructure/ai/managedAgents.ts`、`infrastructure/ai/types.ts`、`electron/bridges/aiBridge/sdk/` | **致命落差**：当前 ArcSSH 不自带 Node/Pi CLI 却缺乏全路径自动扫描与协助安装引导，新用户打开 AI 抽屉直接遭遇冷冰冰的“未就绪”红框，还需手填 CLI 路径与原始环境变量键值对 | **P0 必补**（坚持零捆绑路线） |
| **G-02** | AI 对话体验 | **真正的多轮对话记忆 + 历史会话抽屉 + 本地持久化**：支持新建/搜索/重命名/删除/导出历史对话，关闭软件再开不丢记录 | `components/AIChatSessionHistoryDrawer.tsx`、`components/AIChatSidePanel.tsx` | **致命落差**：当前 `internal/piagent/runtime.go:186` 每次发送以 `--no-session` 启新进程，实质是单轮问答，无法连贯追问 | **P0 必补** |
| **G-03** | AI 内容渲染 | **流式 Markdown 排版 + 按需代码高亮 + 代码块一键交互**：清晰渲染标题/表格/列表/高亮代码，并支持复制、一键填入当前终端输入框（不直接执行）或安全执行 | `components/ai-elements/messageResponse.tsx`、`streamdownCodePlugin.ts`（注：竞品仅支持复制与文件卡片，填入终端是我方可借机反超的细节） | **高频痛点**：当前 `PiAgentDrawer.tsx:411` 为纯文本裸显，长排查报告和配置片段极难阅读 | **P0 必补** |
| **G-04** | AI 面板状态 | **按终端/工作区作用域记忆对话 + 切换保活（`parked` 停泊态）**：切标签或收起抽屉不丢输入草稿与流式进度，且自动跟随当前工作区上下文 | `components/AIChatSidePanel.tsx:211-244`、`components/AIChatPanelContent.tsx` | **高频痛点**：多主机排查频繁切标签时，当前全局单一列表容易把 A 主机和 B 主机对话混成一锅粥 | **P1 建议补** |
| **G-05** | AI 审批体验 | **按风险分层的行内审批卡片与外部非阻塞悬浮审批**：普通写操作在聊天流内或右下角轻量卡片就地审批，高危/生产操作仍保留全屏红线强弹窗 | `components/ai-elements/tool-call.tsx`、`components/ai/ExternalMcpApprovalsHost.tsx` | **高频摩擦**：全屏模态框守生产红线很棒，但连续执行多条普通非生产写操作时打断感偏强 | **P1 建议补** |
| **G-06** | AI 运维编排 | **长耗时异步命令三件套（启动/轮询/中止）与多机批量原子执行**：突破单次 30 秒超时，优雅处理编译、抓包、持续日志追踪与多机批量检查 | `electron/bridges/mcpServerBridge/backgroundJobs.cjs`、`execBulk.cjs`、`jobBulk.cjs` | **能力瓶颈**：复杂排障与多机巡检经常因 30 秒超时中断，或需要模型逐台串行调用极慢 | **P1 建议补** |
| **G-07** | AI 上下文注入 | **富主机画像自动注入 + 快捷引用（`@主机` / `/技能` / `/快捷提示`）**：把主机 OS、跳板机拓扑、当前目录、运行中的服务探针摘要结构化喂给模型，支持在输入框用 `/` 直接点名调用技能 | `infrastructure/ai/cattyAgent/systemPrompt.ts`、`components/ai/ChatInput.tsx` | **效率差距**：当前仅传简单主机名串，模型每轮都要先花 1–2 次工具调用去探测系统环境 | **P1 建议补** |
| **G-08** | AI 会话高级操控 | **撤销上一轮、消息处分叉会话、上下文占用提示与手动压缩、可下载文件回复卡片** | `domain/aiUndoLastTurn.ts`、`domain/aiSessionFork.ts`、`components/ai/ChatFileReply.tsx` | **进阶爽点**：长排障走偏时一键回退或分叉探索非常省 Token，排查报告可一键存成 `.md`/`.csv` | **P2 择机补** |
| **G-09** | 隐私脱敏 | **可选的双向可逆假名脱敏**：送模型前把公网/内网 IP、域名和自定义敏感词替为会话级随机假名，工具执行前自动还原回真实目标 | `electron/shared/aiPrivacyService.cjs`、`electron/mcp/externalMcpRedaction.cjs` | **企业刚需加分项**：金融/政企客户使用外部云端大模型时，既不想暴露真实内网 IP 段，又希望 AI 能照常排障 | **P1 建议补** |
| **G-10** | 外部 CLI 专有适配 | **在标准 ACP 协议之外，针对特定外部 AI CLI（如 Claude Code / Codex / CodeBuddy）的专有交互卡片深度适配** | `infrastructure/ai/managedAgents.ts`、`electron/bridges/aiBridge/sdk/` | **生态加分项**：基础的本机外部代理自动发现与标准 ACP 协议纳管已纳入 G-01（P0）核心落地；此处仅保留针对各厂商私有 SDK 扩展字段与专有卡片的按需适配 | **P2 按需补** |
| **G-11** | 国际化多语 | **前端完整 i18n 架构与至少中/英双语切换 + 词条一致性单测** | `application/i18n/I18nProvider.tsx`、`infrastructure/config/i18n.ts` | **出海死门槛**：英文用户下载后看到纯中文界面会立刻卸载 | **P0 必补** |
| **G-12** | 分发与更新 | **多渠道包管理器（Homebrew Cask / WinGet / Scoop / Nix Flake）+ Windows 免安装 ZIP + Linux ARM64 + 应用内一键静默升级** | `.github/workflows/build.yml`、`electron-builder.config.cjs`、`nix/package.nix` | **增长与留存痛点**：开发者习惯一行命令装软件和自动更新，手动去 Releases 找包显著拉低复购与推荐意愿 | **P1 建议补** |
| **G-13** | 系统级整合 | **协议深度链接（`ssh://`）与命令行直连参数（`arcssh --connect`）+ SignPath 开源代码签名申请** | `electron-builder.config.cjs:25-38`、`CODE_SIGNING_POLICY.md` | **信任与顺手度**：无签名 Windows 安装包被 SmartScreen 蓝屏拦截直接劝退一半新手 | **P1 建议补** |
| **G-14** | 社区与增长 | **独立文档站、实战动态演示图、中文用户交流群、GitHub 自动化发版与 Issue 治理脚本** | `README.zh-CN.md`、`.github/workflows/star-history.yml` 等 | **传播效率差距**：酒香也怕巷子深，缺少一眼看懂“为什么选它”的视觉演示与交流阵地 | **P1 建议补** |
| **G-15** | 重型沙箱插件 | **Electron 离线浏览器沙箱 + 远程 DOM 宿主代画 + 113 种数据库原生插件平台** | `electron/plugins/`、`components/plugins/`（157 文件 / 46,885 行） | 工程维护成本极高（竞品自身仍处不稳定阶段且背负 773 条类型债），且与 Go + Wails v2 轻量化架构根本冲突 | **明确不做**（改走轻量化生态） |

---

## 五、举一反三：ArcSSH 靠“企业级安全 AI + 轻量化生态”反超 Netcatty 的具体方案

追平交互短板只是底线，真正要让用户说出“ArcSSH 比 Netcatty 更稳、更轻、更适合生产运维”，必须把 ArcSSH 独有的 **Go 单体原生内核 + 14 MB 极速体量 + 7 层安全 SSH MCP + 内建免 Agent 监控/服务发现 + 原生 Android 端** 拧成一股绳，在 Netcatty 因为 Electron 与重插件包袱极难做轻的领域打出代差。

```mermaid
flowchart TB
  subgraph UI["ArcSSH 前端工作台（React + 按需懒加载）"]
    DRAWER["常驻 AI 运维抽屉（多轮会话持久化 + Markdown/代码高亮 + 一键填入终端/仅预览执行）"]
    CARD["分层审批交互（中风险：聊天流内嵌卡片 ｜ 高危/生产：全屏红色硬锁弹窗）"]
    MKT["轻量扩展与技能中心（Ops 技能包 / 外部 MCP 挂载 / 主题与高亮 JSON 包）"]
    I18N["轻量中英双语 i18n（懒加载字典 + CI 词条对齐检查）"]
  end

  subgraph GO["ArcSSH 原生 Go 内核（极速、低内存、零运行时捆绑、可脱离桌面端独立运行）"]
    LLM["升级 internal/piagent（全平台自动识别已安装代理 + 协助安装引导 + 可配置 ACP 协议默认支持 Pi + 多轮持久化）"]
    PRIV["增强 internal/mcpcore/redact.go（可选会话级双向假名 IP/内网脱敏）"]
    BULK["扩展 internal/mcpcore 工具集（长任务异步 start/poll/stop + 多机并发检查）"]
    SEC["核心护城河：7 层 MCP 安全防线 + 独立 arcssh-mcp + 合规审计账本"]
    SKILL["升级 internal/piagent/skills.go（声明式 Ops 技能包：只读巡检 + 卡片模板）"]
  end

  DRAWER --> LLM --> SEC
  CARD <--> SEC
  MKT --> SKILL
  MKT --> SEC
  LLM --> PRIV --> BULK --> SEC
```

### 方案一：坚持“不自带运行时”极简包体——用“自动识别 + 协助安装 + 可配置 ACP 协议（默认支持 Pi）”打通开箱体验

> **最终产品拍板口径**：ArcSSH **不捆绑自带 Node.js 或任何 CLI 运行时**，也**不重复造自建直连大模型客户端**；而是全面做好本机已安装代理工具的自动识别、未安装时的友好界面协助安装引导，以及用户可自由配置的标准 ACP（Agent Client Protocol）协议驱动（默认内置支持 Pi），把开箱摩擦降到最低同时守住 14–20 MB 原生极简包体。

- **为什么这套路线最契合 ArcSSH**：要求用户自己查文档装 CLI、手动翻目录填路径和原始环境变量，会让大量新用户止步在抽屉第一屏；但若为了迎合新手就塞进庞大的 Node 运行时或维护十几家大模型供应商 SDK，又会背离 ArcSSH 轻快纯净的初衷。借助“全路径自动探测 + 一键送入内置本地终端协助安装 + 标准 ACP 协议驱动”，既保持安装包零膨胀，又能让已装有 Pi / Claude / Codex / OpenCode / Gemini 等工具的开发者秒级即用、未安装的新手点一下按钮就能完成安装并自动复检就绪。
- **具体落地路径**：
  1. **全平台自动探测本机已安装代理与环境（升级 `internal/piagent/resolve.go`）**：保持不自带任何运行时；自动扫描 `$PATH`、Windows `%APPDATA%\npm` / `%LOCALAPPDATA%\pnpm` / `volta` / `fnm` / `nvm` / `%USERPROFILE%\.local\bin`、macOS/Linux Homebrew / `~/.npm-global` / `~/.nvm` / `~/.local/bin`，默认优先探测 **`pi`**，并同步识别本机已安装的常见支持 ACP/CLI 的代理工具（如 `claude`、`codex`、`opencode`、`gemini` 等），返回结构化 `AgentEnvironmentCheck`（含 Node/npm/pnpm/brew/winget 可用状态、各工具版本、可执行路径与精准安装命令）；
  2. **零压迫“协助安装引导卡片”（升级 `frontend/src/components/pi/PiAgentDrawer.tsx`）**：当未检测到可用代理时，绝不冷冰冰抛红框报错，而是呈现清晰的“环境自检与协助安装卡片”——直观展示本机 Node/npm 状态与已识别工具，提供**“在本地终端一键安装 Pi”**、**“复制安装命令”**、**“配置自定义 ACP 驱动”**与**“重新扫描已安装工具”**按钮；
  3. **可配置标准 ACP 协议驱动 + 默认支持 Pi（升级 `internal/piagent/config.go` & `runtime.go`）**：默认内置并自动启用 `pi` 驱动（`protocol: "pi-rpc"`，持续优化现有桥接与 `arcssh-mcp` 自动注入）；同时完整支持标准 **`acp-stdio`**（JSON-RPC 2.0 over stdio：`initialize` / `session/new` / `session/prompt` / 流式通知），允许用户在设置页一键启用自动识别到的外部代理，或自由新增/编辑任意自定义 ACP 协议驱动（名称、命令、参数、环境变量、工作目录）；
  4. **零重复代码守住 7 层安全与技能内核**：无论使用默认 Pi 还是用户配置的任意 ACP 协议驱动，所有远端主机操作均统一通过受控 `arcssh-mcp` 路由至 `internal/mcpcore/executor.go`（`Engine.Call`），天然继承全部 7 层权限防线、生产硬锁、输出脱敏与 `mcp-audit.jsonl` 审计账本；同时直接复用 `internal/piagent/skills.go` 的 3 源隔离技能库；
  5. **彻底终结 `--no-session` 单轮失忆（新增 `internal/piagent/sessions.go`）**：将每次多轮对话（用户提问、AI 流式回复、工具调用卡片、时间戳、关联主机、所用驱动）持久化到 `<DataDir>/ai-sessions/`（复用 `internal/paths/datadir.go` 三态数据目录解析，兼容便携模式与 Android），支持按会话延续驱动上下文或自动注入最近多轮摘要，并配套历史抽屉支持搜索、新建、重命名、删除与切换。
- **反超点**：既通过“自动识别 + 一键协助安装 + 开放 ACP 协议”抹平了上手门槛，又保持 **安装包零运行时膨胀、复用用户已有模型/代理订阅、且全驱动统一收口至 7 层企业安全防线** 的架构纯净度。

### 方案二：把“7 层 MCP 安全防线”打造成用户看得见的“企业运维信赖体验”

Netcatty 的 AI 虽然顺手，但企业运维负责人不敢放心把生产服务器交出去（右下角审批框甚至能手滑点“永久放行该主机全部能力”，且缺乏目录白名单、生产硬锁和审计账本）。ArcSSH 应该把现有安全优势升级为**“日常顺手、红线铁壁”的分层交互**：

- **具体落地路径**：
  1. **回复渲染与安全回填（反超 Netcatty 的细节）**：在 `frontend/src/components/pi/PiAgentDrawer.tsx` 引入轻量流式 Markdown 渲染器（复用已按需拆包的 CodeMirror 6 高亮或极简高亮方案，控制包体增长 < 150 KB），并为每段 Shell 代码块提供三个按钮：**“复制”**、**“填入当前终端（仅输入不回车，人眼复核后再敲回车）”**、**“审查后执行”**。这是 Netcatty 目前都没有的实用微交互，完美契合运维“先看清命令再拍回车”的肌肉记忆；
  2. **按风险分级审批**：在 `internal/mcpcore/executor.go` 与前端审批流中，普通非生产写操作支持在 AI 抽屉**行内卡片**就地点击放行（免全屏打断），而命中 `IsProduction` 生产主机、`high_risk` 高危分类器或自定义风控规则的操作，强制拉起现有的红色 `McpApprovalDialog.tsx` 模态弹窗，并坚持禁止限时放行；
  3. **把双向可逆假名脱敏做成可选项**：扩展 `internal/mcpcore/redact.go`，在保留现有“已知主机密码/私钥单向抹除”底线的基础上，增加“企业隐私模式开关”——将公网 IP、用户指定内网 CIDR 与主机域名在会话内动态映射为 `[HOST-1]`、`[IP-1]` 送往云端大模型，执行工具前在 Go 内存层精准还原，并沿用 `Policy.Generation` 机制，策略一变立即作废映射表。
  4. **补齐长耗时与多机批量工具**：在 `internal/mcpcore/executor.go` 增加 `arcssh_exec_start` / `arcssh_exec_poll` / `arcssh_exec_stop`（复用 Go 协程管理后台命令缓冲）与 `arcssh_exec_batch_readonly`（仅限只读白名单的多机并发巡检，全量校验主机权限后用 Go 并发池秒级汇总），让“一键巡检 10 台线上节点磁盘与 Nginx 状态”比竞品更快、更安全。

### 方案三：用“MCP 市场 + 声明式 Ops 技能包 + 纯数据外观包”轻装超越重插件

坚决不碰 4.6 万行代码的浏览器沙箱，而是把 ArcSSH 已有基础放大成一套**零崩溃、零安全漏洞、人人可写**的轻量化扩展体系：

- **第一层：声明式运维技能包（升级 `internal/piagent/skills.go` 与 `PiSkillsManagerModal.tsx`）**
  - 在现有 `SKILL.md` 基础上支持轻量 YAML 头部声明：绑定适用场景（如 Nginx / Docker / Redis / MySQL / K8s / 系统排障）、预置一键触发的“只读巡检快捷按钮”与输出展示模板；
  - 在 AI 抽屉输入框支持 `/` 唤出已启用的运维技能，并支持从 GitHub 仓库或单个 `.md` URL 一键导入分享，继续坚守“外部技能默认隔离、预览后手动开启”的安全底线；
  - 将官方精挑细选的 10–15 份高频运维技能做成静态索引清单，零二进制执行、全平台通吃，连 **Android 端都能共享同一套运维技能**！
- **第二层：外部 MCP 工具聚合（反向借力整个开源生态）**
  - Netcatty 花几万行代码在沙箱里重写 76 个数据库驱动，ArcSSH 完全不必重造轮子：通过现有代理驱动（默认 Pi 及任意可配置 ACP 协议驱动）配合受控网关，允许用户按需协同挂载本机已有的外部只读/受控 MCP Server（如 Postgres MCP、MySQL MCP、Redis MCP、K8s MCP），由 ArcSSH 统一套上桌面审批和审计记录；
  - 同时继续做强 `arcssh-mcp` 作为**对外输出口**（已支持 8 款主流 AI 编程助手一键配置 + 离线只读可用），让 ArcSSH 成为开发者工具箱里“最稳的 SSH 能力网关”。
- **第三层：纯数据社区主题与语义高亮包**
  - 围绕现有 `frontend/src/lib/themes.ts` 与 `terminalHighlighter.ts`，定义标准 JSON 导入导出格式（主题配色包、Java/Go/Nginx/K8s 日志语义高亮规则包、常用命令片段包），零代码执行，安全零负担，又能快速激活社区贡献与二次传播。

### 方案四：2 周低成本打通“中英双语国际化”与“一键包管理器分发”

这两项投入产出比极高，是打开全球开源增长阀门的直接钥匙：

1. **轻量 i18n 落地（拒绝过度工程）**：
   - 在 `frontend/src/lib/i18n/` 建立极简类型安全字典机制（初期只需 `zh-CN` 与 `en` 两个按需加载文件，约 600–900 条词条，相比 Netcatty 4,755 条极好维护），默认根据系统语言自动切换，并在设置 → 通用中提供语言下拉框；
   - 学 Netcatty 加一条极轻的 Vitest 校验单测：CI 自动断言 `zh-CN` 与 `en` 的键集合完全一致、占位符 `{count}` 等完全匹配，永不出现漏译白屏。
2. **打通开发者最常用的 4 条命令行分发渠道**（全部挂载到现有 `.github/workflows/release.yml` 发版流水线尾部自动更新）：
   - **macOS**：建立 `homebrew-arcssh` Tap，发版自动更新 Cask，支持 `brew install --cask arcssh`；
   - **Windows**：提交官方 **WinGet** 清单（`winget install ArcSSH.ArcSSH`）与 **Scoop** Bucket，同时增发 Windows 免安装 `.zip` 便携压缩包，并公开提交 **SignPath Foundation** 免费开源代码签名申请（同步补齐 `CODE_SIGNING_POLICY.md` 与 `PRIVACY.md`），彻底消除 SmartScreen 红蓝屏拦截；
   - **Linux**：增补 ARM64 构建、`.pacman` 或 AUR `arcssh-bin`，外加极简 `flake.nix`；
   - **应用内原地升级**：利用现有 `latest.json` 与 `SHA256SUMS.txt`，在 `internal/app/updater.go` 中补齐“下载安装包 → 本地校验 SHA-256 → 拉起静默更新参数 `/S`（Windows）或替换重启”，实现轻量版原生自动更新。

### 方案五：低成本放大“轻、快、稳、安全 + 四端原生”的口碑传播

- **打造 2 组“3 秒看懂”的动态演示图**：
  1. **极速对比动图**：13.86 MB 安装包冷启动 218ms 秒开 + 终端/SFTP/免 Agent 监控同屏流畅操作；
  2. **生产安全防线实战动图**：在 Cursor / Claude Code 或内置 AI 中让模型排查线上故障，只读诊断丝滑通过，当模型试图执行高危或修改生产配置命令时，ArcSSH 瞬间弹出红色生产审批弹窗拦截并记录脱敏审计——这是 Netcatty 等同类产品目前讲不出来的差异化核心故事。
- **把“共享 Go 内核的 Android 端”纳入生态叙事**：Netcatty 只有 Electron 桌面端，短期内绝不可能用同一套代码做出原生移动端；ArcSSH 已经跑通了 Android 原生客户端，未来配合加密云同步（WebDAV/S3）把主机库、命令片段和只读运维技能同步到手机端，在移动值班排障上拉开明显差距。
- **建立轻量化社区阵地**：用 VitePress/Starlight 在 GitHub Pages 搭一个极简中英双语文档站（重点放“1 分钟接入 8 款 AI 助手”和“7 层生产安全防线指南”），README 补上微信交流群/GitHub Discussions 入口，并保留 ArcSSH 原先备受好评的“坦诚列短板”务实风格，用真实性能数据与安全工程口碑赢得企业开发和运维团队的长期信任。

---

### 落地优先级与可验证里程碑建议（已拍板在当前代码库全面工程落地）

> **执行更新**：用户已明确拍板不再分多个版本拖延，上述核心能力（含自动识别已安装代理 + 协助安装 + 可配置 ACP 协议默认支持 Pi + 多轮持久化 + 流式富文本 + 风险分层审批 + 双向假名脱敏 + 长任务异步与批量巡检 + 中英双语）已在当前代码库直接并行工程落地，下表作为分批次验收优先级基准。

| 优先级批次 | 核心交付 | 重点改动目录 | 量化验收标准 |
| :--- | :--- | :--- | :--- |
| **第一批次（止血与破冰）** | ① 零捆绑自动探测本机已安装代理与包管理器环境 + 界面协助一键安装引导<br>② 可配置标准 `acp-stdio` 协议驱动（默认内置支持 `pi`）<br>③ 多轮对话本地持久化（`<DataDir>/ai-sessions/`）与历史抽屉<br>④ 流式 Markdown 高亮与代码块“一键填入终端（不回车）”<br>⑤ 前端中/英双语 i18n + CI 词条对齐单测 | `internal/piagent/`（升级 `resolve.go`/`config.go`/`runtime.go`，新增 `sessions.go`）<br>`frontend/src/components/pi/`<br>`frontend/src/stores/piStore.ts`<br>`frontend/src/lib/i18n/`（新增） | ① 安装包不自带任何 Node/CLI，已装 Pi/ACP 工具秒级自动发现，未安装时点击卡片即可在本地终端一键安装并复检就绪<br>② Windows 安装包体积仍严格控制在 **< 16.5 MB**（全量核心特性落地后 **≤ 20 MB**）<br>③ 中英双语词条覆盖率 100%，切换无残余硬编码中文 |
| **第二批次（安全体验跃升）** | ① 按风险分层审批（非生产行内卡 + 生产/高危红线弹窗）<br>② 可选双向可逆假名脱敏（公网/内网 CIDR）<br>③ 长任务异步执行与多机并发只读巡检工具<br>④ 声明式 Ops 技能包与 `/` 快捷唤出 | `internal/mcpcore/redact.go`<br>`internal/mcpcore/executor.go`<br>`internal/piagent/skills.go`<br>`frontend/src/components/mcp/` | ① 开启隐私模式后，发往模型抓包 0 真实内网 IP 泄漏，工具执行还原率 100%<br>② 10 台主机并发只读巡检 < 3 秒完成汇总<br>③ 生产主机误放行防护 100% 通过自动化单测 |
| **第三批次（生态与增长放大）** | ① Homebrew Cask / WinGet / Scoop / Nix 自动发版接入<br>② SignPath 开源签名申请与 `updater.go` 一键校验更新<br>③ 外部只读 MCP 协同挂载 + JSON 主题/高亮/片段导入导出<br>④ 双语文档站与 2 组核心场景演示动图 | `.github/workflows/release.yml`<br>`internal/app/updater.go`<br>`CODE_SIGNING_POLICY.md`（新增）<br>`docs/` | ① macOS/Windows 支持一行命令安装与升级<br>② 保留 218ms 级别首屏速度与极低闲置内存，不引入任何重沙箱组件 |
