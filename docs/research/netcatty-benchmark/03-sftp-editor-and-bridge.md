# 03｜文件传输、在线编辑与本地 IDE 桥接深度对标报告（ArcSSH vs Netcatty）

> **调研范围**：双方 SFTP 文件浏览与导航、上传下载与传输中心、远程压缩与打包加速、内置编辑器与外部程序联动、本地 IDE 远程桥接（SSH Bridge）。  
> **核查基线**：ArcSSH `v0.11.0`（纯 Go 引擎 + Wails v2 + React 19）；Netcatty 本地源码快照（Electron + Node.js `ssh2` + React + Monaco）。以下所有对比判断均经双方源码核实，并标注相对路径。

## 执行摘要：为什么 ArcSSH 引擎更快，但用户主观觉得 Netcatty 更顺手？

在底层性能与运维安全设计上，**ArcSSH 的 SFTP 与内联编辑引擎并不逊色于 Netcatty，在多个维度甚至明显领先**：ArcSSH 用纯 Go 实现了每会话 4 条独立传输通道、单文件 64 路并发读写包、16 路元数据并发、4 MiB 内存零落盘跨机中转管线，以及 SWR `0 ms` 目录缓存、悬停预取、单往返保存（带远端修改冲突检测、逐行 Diff 对比、自动 `.bak` 备份、GBK/UTF-8 双编码与只读保护锁），实测首次目录加载 `7 ms`、悬停预取 `29–32 ms`、单次保存 `53 ms`（`CHANGELOG.md:16-17`）。

但真实运维与开发用户上手对比后，往往会觉得 Netcatty 的文件工作流“更完整、更顺手、少跳出”，根本原因不在于底层传输慢，而在于 **5 个高频工作流体验落差**：

1. **缺少独立的“本地 ↔ 远端”经典双栏管理器**：ArcSSH 只有终端伴随单栏（左侧树/底部宽表）和分屏后的远端↔远端双栏，无法像 Netcatty 的独立 SFTP 视图那样直接左边浏览本机盘符目录、右边浏览服务器目录并多标签互拖。
2. **传输中心缺少“暂停 / 断点续传 / 冲突询问”护栏**：ArcSSH 的传输记录按会话隔离且重启清空，只能取消不能暂停续传；更关键的是，上传与下载直接原子覆盖目标文件，**没有任何重名冲突决策弹窗**（跳过 / 保留副本 / 合并 / 替换 / 应用到全部），操作生产服务器时心理压力更大。
3. **缺少本地 IDE 零配置远程桥接与外部软件自动回传**：面对大项目或复杂配置，用户更想直接用本机 VS Code / Cursor / Windsurf / Zed 打开远端目录或文件。Netcatty 通过 `*.netcatty` 进程内 SSH 多路复用桥接（零凭据写入 `~/.ssh/config`）加上远端终端 `OSC 7337` 命令唤起，实现了真正的“零配置一键本地 IDE 直连”；普通单文件也能用系统软件打开并在保存后自动监听回传。ArcSSH 在这两条路径上目前完全空白。
4. **海量小文件缺少“打包压缩传”加速通道**：传包含几千个小文件的构建产物或代码目录时，逐文件 SFTP 的元数据往返开销远大于带宽本身。Netcatty 同时做了“本地打包压缩上传 + 远端原子解压”与“远端流式打包下载 + 本地校验解压”（服务器不留残余压缩包），并支持 `.zip` 远端压缩与 SCP 协议自动回退。
5. **高频微交互细节的累积差距**：系统剪贴板 `Ctrl+V` 直接粘贴上传文件、内置编辑器三态流转（弹窗 → 主窗口标签 → 独立系统窗口）、文件列表列宽拖拽与列显隐、带远端目录自动补全的“移动到”、同目录一键复制副本、远端文件名编码切换等小细节，叠加在一起拉开了日常使用的顺手度。

---

## 一、总体定位与架构对照

双方在产品定位与底层架构上走了两条截然不同的路线：ArcSSH 以“轻量原生、终端伴随、低内存高响应”为核心；Netcatty 则在 Electron 架构下把 SFTP 做成了对标独立专业传输软件（如 Transmit / FileZilla）的重型工作台。

```mermaid
flowchart LR
    subgraph ArcSSH["ArcSSH（Go 原生 + Wails v2）"]
        A1["SftpPane 终端伴随栏 / 多窗格独立栏"] --> A2["sftpCache SWR 缓存与乐观更新"]
        A2 --> A3["internal/app/sftp.go Wails 绑定"]
        A3 --> A4["internal/sshclient/files.go（1 浏览通道 + 最多 4 传输通道）"]
        A4 --> A5["internal/sftp（64 并发读写 / 4 MiB 内存跨机管线）"]
        A1 --> A6["InlineFileEditorPane（CodeMirror 6 懒加载）"]
        A5 --> A7["SSH MCP（arcssh_sftp_list/read/tail/write/relay）"]
    end

    subgraph Netcatty["Netcatty（Electron + Node.js ssh2）"]
        N1["SftpView 独立双栏多标签 + SftpSidePanel 伴随栏"] --> N2["GlobalSftpTransferCenter 跨窗口全局传输中心"]
        N2 --> N3["transferBridge.cjs（断点续传 / 冲突机 / 落盘跨机）"]
        N3 --> N4["sftpBridge（SFTP / SCP 回退 / 流式打包下载 / 压缩上传）"]
        N1 --> N5["TextEditorPane（Monaco 弹窗 / 主标签 / 独立窗口）"]
        N1 --> N6["FileOpenerDialog + fileWatcherBridge 自动回传"]
        N1 --> N7["sshChannelBridge.cjs（*.netcatty 本地 IDE 零配置桥接）"]
    end
```

### 核心架构与参数硬核对比

| 对比维度 | ArcSSH（源码依据） | Netcatty（源码依据） | 差异本质 |
| --- | --- | --- | --- |
| **底层运行时与协议栈** | 纯 Go `github.com/pkg/sftp`（`internal/sftp/service.go`） | Node.js `ssh2` + `ssh2-sftp-client` + 自研 SCP 协议栈（`electron/bridges/sftpBridge/scpBackend.cjs`） | ArcSSH 内存、冷启动和纯并发吞吐占优；Netcatty 协议兼容性（含无 SFTP 子系统的 SCP 设备、Sudo 模式）更广 |
| **单文件读写并发管线** | 64 个在飞请求 × `32 KiB` 包大小 = 约 `2 MiB` 窗口（`internal/sftp/service.go:32-34`） | 64 个在飞请求 × `32 KiB` 包大小 = 约 `2 MiB` 窗口，对 `TERM-SSHD` 网关自动降级为 1（`electron/bridges/transferLimits.cjs:5-28`） | 双方都踩过 `>32 KiB` 服务端截断坑，窗口设计一致；Netcatty 多一层异常网关特征降级 |
| **通道隔离与并发上限** | 1 条浏览长通道（断管自动重置）+ 最多 4 条独立传输通道（`internal/sshclient/files.go:17,103-198`）；目录批量传输 4 协程 + 元数据 16 协程（`internal/sftp/service.go:25-26`） | 浏览通道 + 专用传输连接池；单会话大文件快速下载默认 1 通道排队，小于 `2 MiB` 的小文件免排队直接复用浏览通道（`electron/bridges/transferLimits.cjs:40-55`） | ArcSSH 多文件并发通道数更高且实现简洁；Netcatty 对小文件避免重复开 SFTP 子进程做了专门分流 |
| **目录缓存策略** | 模块级 LRU（每 `sessionId+showHidden` 桶 48 目录），SWR `0 ms` 即时渲染 + 后台静默比对 + `120 ms` 悬停单并发预取 + 乐观更新失败自动回滚（`frontend/src/components/sftp/sftpCache.ts`） | LRU 目录缓存（上限 128 目录且总文件数不超过 20,000，默认 TTL `10s`，超大目录不缓存防爆内存）（`application/state/sftp/directoryListingCache.ts`） | ArcSSH 导航回切与子目录展开“跟手度”更好；Netcatty 的 TTL 过期策略与总条数硬上限更防内存膨胀 |
| **内置编辑器选型** | CodeMirror 6 懒加载，16 个语言包按需拆包，首屏零解析开销（`frontend/src/components/sftp/CodeMirrorDocument.tsx`） | Monaco Editor 本地静态包，45+ 语言、Minimap、代码折叠、三态窗口切换（`components/editor/TextEditorPane.tsx`） | ArcSSH 轻量且运维安全机制更完善；Netcatty 接近完整桌面编辑器观感但内存和包体积沉重 |

---

## 二、浏览与导航体验深度对比

### 1. 视图形态：独立双栏多标签 vs 终端伴随单栏

- **Netcatty 同时提供两种入口，职责清晰**：
  - **独立双栏视图**（`components/SftpView.tsx`）：占据主工作区独立顶栏页签，左右两侧均支持多标签页（`SftpTabBar.tsx`），每侧可自由连接**本机文件系统**或**任意远程主机**，天然覆盖“本地 ↔ 远端”、“远端 ↔ 远端”和“本地 ↔ 本地”三种组合；标签页可拖拽重排、复制到新标签、跨左右栏移动；且支持快捷键将焦点栏一键放大为全屏视图（`SftpView.tsx:310-366`），左上角带蓝色三角焦点指示器（`SftpView.tsx:62-77`）。
  - **终端伴随侧栏**（`components/SftpSidePanel.tsx`）：在终端页签旁作为可调宽侧栏出现，复用同一套 `SftpPaneView` 组件，自动连接当前聚焦终端对应的主机（甚至支持本地 WSL 终端直接映射到 Windows 下的 WSL 路径，见 `SftpSidePanel.tsx:666-671`）。侧栏关闭后，若仍有活跃传输或外部编辑器临时文件监听，组件会自动保持后台挂载不中断任务（`SftpSidePanel.tsx:314-319`）。
- **ArcSSH 以“终端伴随”为主，无独立本地文件系统面板**：
  - 单窗格时，`SftpPane` 停靠在工作区左侧（默认 `260 px`，树形/列表双视图）或底部宽表模式（5 列固定网格：文件名、大小、修改时间、权限、操作，见 `SftpPane.tsx:1719-1815`、`SessionWorkspace.tsx:201-212`）。
  - 多窗格分屏时，`SplitPaneTree.tsx:89-253` 会自动切换为每窗格各自内置独立 `SftpPane`（不再共享外层单一文件栏），从而直接实现“远端 ↔ 远端”左右并排互拖。
  - **体验落差**：ArcSSH **完全没有本机文件系统浏览面板**。每次想对比本地目录与服务器目录结构、或者挑几个本地不同子目录里的文件传上去，都只能反复点“上传文件”调系统原生对话框，或者手动打开系统资源管理器再拖拽进来，少了双栏文件管理器那种一目了然的掌控感。

### 2. 跟随终端目录（CWD 同步）与终端双向联动

- **双方均已具备 CWD 跟随与双向联动**，不能误判 ArcSSH 缺失：
  - **ArcSSH**：支持每个主机记忆 `followCwd` 默认开关（`SftpPane.tsx:328,470-479`），`120 ms` 防抖跟随终端 CWD 变化并在面包屑栏给出蓝色脉冲反馈（`SftpPane.tsx:838-885`）；工具栏有一键“同步终端目录”，右键和行悬停快捷按钮支持“在终端打开此目录（`cd`）”、“插入路径到终端（带 POSIX 安全引号转义）”、“终端 `tail -f` 追踪日志”（`SftpContextMenu.tsx:290-308,414-418`），还支持终端中点击路径触发 `arcssh:sftp-reveal` 反向定位并滚动高亮对应文件（`SftpPane.tsx:664-749`）。
  - **Netcatty**：在 `application/state/sftp/useSftpFollowTerminalCwd.ts` 中做了极严谨的状态机防护——当用户正在编辑、有活跃任务或终端 CWD 尚不可信（未收到 OSC 7 或后端严格探测结果）时不乱跳目录；在向终端注入 `cd` 或路径前，甚至检查终端当前是否处于敏感输入态（密码提示）或已输入半截命令草稿（`SftpSidePanel.tsx:80-95`），避免把 `cd /var/log` 误敲进 `sudo` 密码框或未执行的命令里！
  - **细粒度落差**：ArcSSH 的“在终端打开此目录”和“插入路径”虽方便，但在“检测终端是否正在输密码 / 是否处于交互全屏 TUI 程序（如 vim/htop）中”的防误注入保护上不如 Netcatty 细密。

### 3. 面包屑、路径编辑、书签与工具栏定制

- **面包屑与路径编辑**：
  - **ArcSSH**（`SftpBreadcrumbBar.tsx`）：支持深路径自动折叠为 `…` 下拉菜单（可直接点选中间任意层级）、双击或点空白处进入编辑态、支持 `~` 与相对路径解析（`resolveRemotePathInput`）；但编辑路径时**没有历史路径下拉和远端目录自动补全建议**。
  - **Netcatty**（`SftpBreadcrumb.tsx` + `SftpPaneToolbar.tsx:203-216`）：固定保留 Home、根路径与首段在滚动视口之外，Windows 本地盘符（如 `C:`）支持下拉一键切换所有系统盘符（`SftpBreadcrumb.tsx:210-232`），支持 UNC 路径；双击编辑路径时弹出**历史路径 + 实时目录自动补全候选列表**，上下键和 `Tab` 直接补全，深层路径跳转效率高出一截。
- **书签/收藏夹**：
  - **ArcSSH**（`SftpBookmarksPopover.tsx`）：已支持“当前主机 / 全局共享”双维度分类、自定义名称编辑、一键跳转和直接“终端进入书签目录”，体验已很清爽；但不支持书签拖拽排序与本地路径书签。
  - **Netcatty**（`SftpPaneToolbar.tsx:295-490`）：支持主机级、本地级、全局级书签，提供管理模式支持**拖拽重排、上下微调按钮、原位内联重命名**，且删除带确认保护。
- **工具栏自适应**：
  - **ArcSSH**：侧栏模式把常用按钮折叠进一个固定的“更多操作”下拉菜单（`SftpPane.tsx:1873-1994`），顺序固定不可调。
  - **Netcatty**（`SftpPaneToolbar.tsx:36-117,756-800`）：13 个工具栏项支持用户右键自定义“显示 / 折叠 / 隐藏”与排序，且监听面板宽度，窄于 `400 px` 时自动将次要按钮溢出收纳到 `⋮` 菜单，既照顾大屏一击直达又保证窄栏不拥挤。

### 4. 过滤排序、隐藏文件、列定制与文件名编码

- **排序与过滤**：
  - **ArcSSH** 支持按名称（自然数字排序）、修改时间、大小、权限排序，固定目录优先，支持 `useDeferredValue` 防卡顿过滤（`SftpPane.tsx:148-164,315`）。但左侧栏模式下没有表头列，只能点进 `…` 下拉菜单改排序；底部宽表列宽固定死（`grid-cols-[minmax(180px,1fr)_80px_132px_68px_88px]`），无法拖拽调列宽或隐藏列，也不显示属主（Owner）与文件类型列。
  - **Netcatty**（`SftpPaneFileList.tsx:631-745`）：表头列宽支持鼠标拖拽调节，右键表头可自由勾选显隐“修改时间 / 大小 / 类型 / 属主”列以及切换“目录置顶”开关；支持中文输入法（IME）防打断的过滤输入框（专门处理了拼音组合态切换目录导致残余字母回填的顽疾，见 `SftpPaneToolbar.tsx:555-641`），支持列表密度多档切换（如舒适 `44 px` / 紧凑 `24 px`）。
- **隐藏文件**：双方均支持一键切换，但 ArcSSH 是全局偏好（`prefs.sftpShowHidden`），一个面板切换全部会话同步变更；Netcatty 支持按单个标签页独立切换（`SftpView.tsx:383-389`），默认值从全局设置继承。
- **远端文件名编码**：
  - **ArcSSH** 未在 SFTP 协议层处理非 UTF-8 文件名编码，连接老旧 GBK/GB18030 中文命名的 Linux/Windows 服务器时目录列表易乱码。
  - **Netcatty** 工具栏内置“文件名编码”切换（支持 `auto` / `utf-8` / `gb18030` 等），并在 `electron/bridges/sftpBridge/fileOps.cjs:146-282` 中基于原始字节自动检测升级为 `gb18030` 或回落 `utf-8`，对国内政企与传统工业服务器非常友好。

### 5. 权限、符号链接与大目录虚拟滚动性能

- **符号链接展示与解析**：
  - **ArcSSH** 做得非常聪明：目录内软链接 `<= 64` 个时，后端 Go 开 16 路并发自动 `ReadLink + Stat` 解析指向目标并判断是否为目录；超过 `64` 个时跳过急切解析，避免 `2*N` 次网络往返拖死大目录，等用户点击时再通过 `SftpStat` 按需解析并回填缓存（`internal/sftp/service.go:84-107`、`SftpPane.tsx:984-1007`）。UI 上既显示角标又在文件名后直接标出 `→ linkTarget`（`SftpEntryRow.tsx:298-302,414-417`）。
  - **Netcatty** 在 SFTP 模式下同样解析符号链接目标类型（`link → folder` 或文件），但在 SCP 回退模式下是循环串行 `await resolveSymlinkTargetType`（`scpBackend.cjs:135-147`），大目录含大量软链接时会明显偏慢。
- **大目录虚拟滚动性能**：
  - **ArcSSH** 列表视图与树形视图统一走 `@tanstack/react-virtual`（`overscan: 10`，行高由 CSS 变量 `--sftp-row-height` 驱动），搭配 `arc-list-contain` / `arc-row-contain` 渲染隔离与模块级 SWR 缓存（`SftpPane.tsx:955-965`）。在 `internal/sftp/bench_test.go` 中专门设有 2,000 文件含 300 软链接的基准压测，列表渲染几乎无卡顿。
  - **Netcatty** 采用自研固定窗口虚拟滚动（`useSftpPaneVirtualList.ts`，超过 50 项启用虚拟化，`overscan: 6`）。值得注意的是，Netcatty 曾在大目录虚拟化上踩过重坑：其自身调研文档 `docs/research/sftp-browser-window-performance.md` 坦承，旧版在 5,000 文件目录挂载耗时 `1,309 ms`、切走隐藏时竟卸载窗口重渲染全部 5,001 行耗时 `696 ms`；直到近期修复后才在 5,000 文件场景下把首屏挂载压到 `61 ms`、挂载行数稳定在 `<= 39` 行。这从侧面印证了 Electron 下复杂多状态树的渲染治理成本远高于 ArcSSH。

---

## 三、上传下载、传输中心与跨机中转深度对比

### 1. 拖拽与文件投递交互全景

| 拖拽/投递场景 | ArcSSH（源码依据） | Netcatty（源码依据） | 体验差距分析 |
| --- | --- | --- | --- |
| **桌面拖入上传** | ✅ 已支持：Wails `OnFileDrop` 捕获真实本地路径，按坐标命中 `[data-sftp-drop-session]` 与 `[data-sftp-drop-dir]`（支持精确拖放到某子文件夹行），走 `SftpUploadPaths` 并发上传（`main.go:324`、`App.tsx:710-728`、`SftpEntryRow.tsx:178-179`）。浏览器/移动端降级走 `FileReader` Base64（`SftpPane.tsx:1538-1540`） | ✅ 已支持：Electron 原生文件路径直传 + 大文件夹自动弹出传输中心展示扫描进度（`GlobalSftpTransferCenter.tsx:831-835`） | 桌面拖入体验基本齐平；但 ArcSSH 拖入大型文件夹时不会自动展开进度面板，也无冲突询问 |
| **系统剪贴板粘贴上传** | ❌ **不支持**：文件列表 `handleListKeyDown` 未监听 `Ctrl+V` 读取 OS 文件剪贴板（`SftpPane.tsx:1148-1189`） | ✅ **支持**：`electron/bridges/clipboardFiles.cjs` 读取系统剪贴板复制的文件路径，`SftpClipboardUploadDialog.tsx` 预览文件清单后点确认立即非阻塞后台上传 | 运维从资源管理器 `Ctrl+C` 到 SFTP 里 `Ctrl+V` 是极高频动作，Netcatty 显著更顺手 |
| **双栏互拖** | ⚠️ **仅限远端 ↔ 远端**：需先打开多窗格分屏，通过 `ARCSSH_REMOTE_DRAG_MIME` 跨栏拖拽触发跨机中转（`SftpEntryRow.tsx:180-218`）；无本地栏故无本地↔远端互拖 | ✅ **全组合支持**：本地↔远端、远端↔远端、本地↔本地任意双栏互拖；同栏拖放到子文件夹直接执行移动（`docs/local-file-drag-validation.md`） | 少了本机面板，ArcSSH 无法实现“看着左右两边直接拖”的经典 FTP/SFTP 操作直觉 |
| **拖出到本地桌面/其他软件** | ❌ **不支持**：`SftpEntryRow.tsx:180-191` 仅写入 `text/plain` 路径和内部 MIME，拖到 Windows 资源管理器或 macOS Finder 无效 | ✅ **本地面板支持原生拖出**：通过 Electron `startDrag` 把本地面板文件/文件夹直接拖给桌面文件管理器或第三方工具（如 KeyStore Explorer），并严格保留软链接路径拼写与防误删（`electron/bridges/localFileDragBridge.cjs`、`docs/local-file-drag-validation.md`）。远端面板目前同样未做拖出到本地 | 双方在“远端直接拖出到桌面”上均未实现（受限于拖出前需同步落盘）；Netcatty 的本地面板原生拖出比 ArcSSH 多一层便利 |

### 2. 传输中心：跨窗口全局队列 vs 会话级轻量弹层

ArcSSH 在 `v0.11.0` 已经把传输队列拆成独立订阅组件 `TransferFooter.tsx` + `TransferManagerPopover.tsx`，解决了 100 ms 高频进度刷新拖累文件树重渲染的问题，也支持上传/下载/失败/已完成分类筛选、定位所在目录、取消和重新发起重试。但与 Netcatty 的 `GlobalSftpTransferCenter.tsx`（977 行）+ `transferBridge.cjs`（8,627 行）对照，差距仍是**工程代差级**的：

- **作用域与生命周期**：
  - **ArcSSH**：任务记录按 `sessionId` 存在内存 `telemetryStore.transfersBySession` 中（每会话最多保留 50 条，见 `telemetryStore.ts:10`）；切换会话看不到其他主机的活跃传输，关闭会话即清空（`clearSessionTelemetry`），重启应用记录归零。
  - **Netcatty**：主进程统一广播 `netcatty:sftp:global-transfer` 到所有打开窗口（`transferBridge.cjs:173-200`），顶栏右上角常驻全局传输中心入口与红点/数字角标；关闭 SFTP 面板甚至关闭某个标签页不中断传输；**未完成任务会持久化断点到本地**，应用异常崩溃或重启后重新打开，传输中心自动将其标为 `interrupted`（已中断），点击“恢复”可自动重连主机并从断点续传（`SftpSidePanel.tsx:374-475`、`GlobalSftpTransferCenter.tsx:469-482`）。
- **暂停、断点续传与队列调度**：
  - **ArcSSH**：后端 `internal/sftp/service.go` 只有 `Cancel(id)`，**完全没有暂停、恢复、断点续传和优先级置顶**；点击“重试”本质是把原文件从 0 字节重新传一遍（`TransferManagerPopover.tsx:167-202`）。
  - **Netcatty**：
    - 支持单个任务与全局“全部暂停 / 全部恢复 / 全部取消”，支持排队任务“优先传输”（`prioritize`，`GlobalSftpTransferCenter.tsx:596-600,900-910`）；
    - **大文件真正的断点续传**：远端使用确定性暂存路径 `.${base}.netcatty-${safeId}.part`（`transferBridge.cjs:334-358`），暂停时执行 `50 ms` 软排空并做稀疏截断整理，恢复前对已传输字节前缀做哈希校验（`verifyResumeContent` + `hashRemotePrefix` / `hashLocalPrefix`，`transferBridge.cjs:7264-7281`），确认源文件未被篡改才接着续传；
    - 进度区除百分比和实时速率外，还计算**剩余时间估算（ETA）**（`GlobalSftpTransferCenter.tsx:256-259`）。
- **重名冲突策略（生产环境安全的关键缺口）**：
  - **ArcSSH**：普通上传与下载在 `internal/sftp/service.go:852,883` 中直接用临时文件 `replace` / `os.Rename` **静默覆盖**目标文件，完全没有冲突检测与弹窗！（仅跨机中转在检测到目标已存在时会弹一个二选一“确认覆盖 / 取消”框，见 `SftpPane.tsx:1499-1507,2316-2340`）。
  - **Netcatty**：拥有全套冲突状态机（`SftpConflictDialog.tsx` + `GlobalSftpTransferCenter.tsx:696-764`）：
    - 精确区分“文件冲突”与“目录冲突”（甚至识别目标现有条目是文件、目录还是符号链接）；
    - 弹窗并排展示已有文件与新文件的**体积与修改时间**；
    - 提供 **5 种动作**：`停止（stop）`、`跳过（skip）`、`保留副本（duplicate）`、`合并（merge，仅目录对目录）`、`替换（replace）`，并支持勾选“**应用到其余同类冲突**”；
    - **防误操作细节**：当遇到“目录替换已有目录”时，默认键盘焦点自动落在安全的“合并”按钮上，并给“替换”按钮加红色边框和警示文案（防止运维手快敲回车清空远端原有目录）。而且冲突决策可以直接在全局传输中心行内点选，不必切回原面板。
- **批量文件夹子项性能与清理提醒**：
  - **ArcSSH**：目录上传合并为单条聚合任务（`UploadDirectory` 显示 `dirname (done/total 个文件)`，无法展开查看里面具体哪个文件卡住或失败）；目录下载（`DownloadPaths`）则把每个子文件都注册成一条平铺顶层任务（`internal/sftp/service.go:1016-1030`），下载一个 200 文件的目录会瞬间把每会话 50 条的传输列表刷爆且截断丢记录！
  - **Netcatty**：目录传输建立严格的“父任务 + 子文件任务”树形关系：收起父任务时只显示最多 2 条正在传输的子文件迷你进度行（暂停时冻结快照防界面闪烁抖动）；展开后若子文件 `> 20` 条自动启用 `@tanstack/react-virtual` 虚拟滚动，顶层任务 `> 20` 条同样虚拟滚动，且每行独立订阅自身字节变化不触发整表重排——实测展开 5,000 个子文件仅需 `14 ms`、挂载 DOM 恒定 12 行（`GlobalSftpTransferCenter.tsx:378-405,770-820`、`docs/research/sftp-folder-list-performance.md`）。对于后台自动完成的任务默认折叠收起，若存在临时文件清理失败等告警，则在行内展示黄色 `SftpTransferWarning` 提醒条。

### 3. 跨主机传输（远端 ↔ 远端）底层深度对决

这是双方设计哲学碰撞最激烈的一处，**ArcSSH 在跨机直传性能与零落盘上其实更有优势，但 Netcatty 在同机复制与断点容错上更周全**：

| 维度 | ArcSSH 跨机中转（`internal/sftp/relay.go` + `pipeline.go`） | Netcatty 远端↔远端（`electron/bridges/transferBridge.cjs:7164-7300`） |
| --- | --- | --- |
| **同主机跨目录复制** | 走完整 SFTP 读出再写回（经本机内存绕一圈），防路径重叠（`relay.go:122-124`） | **优先走 SSH exec `cp -a`** 直接在服务器本地瞬间完成，不走网络！若服务器无 `cp`（exit 127）则缓存标记并自动回退 SFTP 通道（`transferBridge.cjs:7171-7238`） |
| **跨主机数据传输机制** | **纯内存双工流水线零落盘**：`relayPipe` 维护 16 块 × `256 KiB` 复用块池（总内存封顶 `4 MiB`），A 机并发读与 B 机并发写同时推进，带背压流控，不消耗任何本地硬盘空间（`pipeline.go:12-133`） | **两阶段落盘中转**：先从 A 机下载到本地托管临时目录（占进度 0–50%），下完后再上传到 B 机（占进度 50–100%）。大文件会双倍耗时且要求本机临时盘有足够剩余空间 |
| **目录并发与软链接** | 单个目录内文件为 `for` 循环**串行逐个搬运**（`relay.go:231-278`），未复用 4 路并发池；保留原始文件与目录权限，失败自动清理远端暂存树 | 由前端任务调度器按并发上限调度目录子文件并发传；支持**两阶段断点续传**（分别记录下载检查点与上传检查点，并校验前缀哈希防脏续传） |
| **AI / MCP 联动** | ✅ 独有优势：通过 `arcssh_sftp_relay` 暴露给受控 SSH MCP，AI 可在审批后直接完成跨机分发（`internal/app/mcp.go:51-133`） | ❌ MCP 侧无专门的跨机流式中转工具 |

---

## 四、杀手级效率功能对比

### 1. 远程压缩与原地解压

- **ArcSSH**（`internal/app/sftp_archive.go`、`SftpContextMenu.tsx:29,340-342,419-428,448`）：
  - **已经具备**右键远程压缩与原地解压能力，且路径严格做 POSIX 单引号转义防命令注入（`shellQuote`），超时 5 分钟；
  - **局限**：
    1. 压缩**仅支持 `.tar.gz` / `.tgz`**（`validateArchiveName` 会强行给非 `.tar.gz`/`.tgz` 名称追加 `.tar.gz`），**不支持压缩为 `.zip`**（即便解压支持 `.tar.gz`/`.tgz`/`.tar`/`.tar.bz2`/`.tar.xz`/`.zip` 6 种格式）；
    2. 压缩命令直接写向目标文件名 `tar -czf archivePath`，没有临时目录暂存和存在覆盖确认，如果同名归档已存在会静默覆盖，中途失败还会在目标目录留下一半的残缺包。
- **Netcatty**（`components/sftp/SftpCreateArchiveDialog.tsx`、`electron/bridges/sftpBridge/archiveCreate.cjs`）：
  - 支持右键将单个或多个选中项打包为 **`.tar.gz` 或 `.zip`**；
  - **极其考究的远端安全落盘脚本**（`archiveCreate.cjs:55-116`）：先用 `mktemp -d "./.netcatty-archive.XXXXXXXXXX"` 在私密临时目录（`umask 077`）中完成压缩并设 `trap` 异常自动清理；检查目标是否已存在或与源条目硬链接别名冲突；未勾选覆盖时用原子 `ln` 发布，若目标已存在则返回 `NETCATTY_ARCHIVE_RESULT:EEXIST` 并在弹窗中给出醒目的红色“确认覆盖”二步保护；超时上限放宽到 30 分钟。

### 2. 流式打包下载（服务器不留残余包）

- **ArcSSH**：❌ **完全不具备**。下载目录只能靠 `DownloadPaths` 走 SFTP 逐文件读取（虽然有 4 路并发，但面对 `node_modules` 或几千个日志/静态文件时，每文件都要 `Open + Read + Close` 多次 RTT，耗时极长）。
- **Netcatty**（`electron/bridges/sftpBridge/packedDownload.cjs`、`docs/features/sftp-packed-download.md`）：
  - **核心原理**：
    1. **能力探测**：先通过轻量 SSH exec 探测远端是否支持 `tar -czf -`（Gzip 压缩流）或 `tar -cf -`（无压缩 tar 流）；
    2. **零残余流式传输**：远端执行 `cd <dir> && export COPYFILE_DISABLE=1 && exec tar -czf - ./item1 ./item2`，**服务器磁盘不产生任何压缩文件**，二进制流直接通过独立 SSH exec 通道吐给客户端；
    3. **本地安全校验与还原**：客户端用 `tar-stream` + `gunzip` 解包到托管临时区，严格校验 tar 结尾两个 512 字节零块、文件真实字节数、阻止路径穿越（`..`）和逃逸选区的危险软/硬链接；
    4. **原子发布与回滚**：本地目标目录与临时区同盘时先独占预留所有根名称再 `rename` 原子提交；跨盘时逐文件独占创建并记录每个 `inode` 与已写字节前缀，失败或取消时精确回滚自己创建的条目而不误删其他程序并发写入的文件。
  - **必须客观指出的 Netcatty 边界限制**（避免神化竞品）：
    - 源码 `packedDownload.cjs:550` 明确写死 **`process.platform === "win32"` 直接返回 `unsupported`**——即 **Windows 客户端完全不支持流式打包下载**，只能降级为逐文件普通下载！
    - 单通道 SSH、Sudo 模式、仅 SFTP 账号、非 UTF-8 编码、跨父目录树形多选、选区含逃逸软链接时均自动降级为普通下载；
    - 流式打包下载**不支持暂停与断点续传**，且本地临时盘需要同时容纳“压缩流 + 解压内容”双倍空间。

### 3. 文件夹压缩上传（本地打包 → 远端原子解压）

- **ArcSSH**：❌ **完全不具备**。`UploadDirectory` 始终按单文件 4 路并发上传，无法开启“打包上传”。
- **Netcatty**（`electron/bridges/compressUploadBridge.cjs`）：
  - 全平台支持（**包含 Windows**，专门调用 `C:\Windows\System32\tar.exe` 并通过 `cwd` + 文件描述符规避 Windows ANSI 路径编码坑，`compressUploadBridge.cjs:405-535`）；
  - 分 3 阶段展示进度：本地打包（0–30%，自动排除 `.DS_Store` / `._*` / `.Trashes`）→ 上传隐藏归档 → 远端**暂存目录原子解压与回滚脚本**（`buildAtomicRemoteExtractionCommand`：如果目标目录已存在，先 `cp -a` 到 `.stage` 保留合并语义，再解压、旧目录移入 `.backup`、`.stage` 原子 `mv` 上位，失败触发 `trap` 自动把 `.backup` 移回原位！）。

### 4. 权限修改、文件操作与协议兼容

| 功能项 | ArcSSH | Netcatty | 胜负结论 |
| --- | --- | --- | --- |
| **权限修改（chmod）** | ✅ **支持多选批量改权限**、4 位八进制（保留 Setuid/Setgid/Sticky）、手动输入八进制联动复选框、6 个常用预设按钮（`0644`/`0755`/`0600` 等）、**支持递归应用到子目录（16 路并发）**（`ChmodDialog.tsx`、`internal/sftp/service.go:326-377`） | ⚠️ 仅支持**单文件**、仅 3 位八进制（不支持手输数字、无预设按钮、**不支持批量与递归修改**）（`SftpPermissionsDialog.tsx`） | **ArcSSH 明显领先** |
| **同目录复制副本（Duplicate）** | ❌ 无快捷菜单项 | ✅ 右键一键生成同目录副本（支持单选与多选，`SftpPaneFileList.tsx:437-444`） | Netcatty 胜 |
| **移动到指定路径 / 移至上级** | ❌ 只能重命名修改当前目录内名称，无“移动到”弹窗 | ✅ 右键支持“移至上级目录”以及“移动到...”弹窗（带远端目录实时自动补全与 `Tab` 选择，`SftpMoveToDialog.tsx`） | Netcatty 胜 |
| **批量重命名** | ❌ 双方均仅支持单条重命名（`F2`），均无正则/模板批量重命名 | ❌ 同样仅单条重命名（`SftpPaneFileList.tsx:494-497`） | 平手（均可做差异化亮点） |
| **复制路径 / 终端直达 / 日志追踪** | ✅ 支持多选批量复制路径（换行分隔）、终端 `cd`、插入路径、独有右键 **`tail -f` 追踪日志**（`SftpContextMenu.tsx:327-331,414-418`） | ✅ 支持单条复制路径、终端 `cd`、插入路径（带敏感输入/草稿态防误注入校验）；无一键 `tail -f` | 各有优势 |
| **无 SFTP 子系统的 SCP 回退与 Sudo 模式** | ❌ 仅支持标准 SFTP 子系统；服务器拒绝 `subsystem sftp` 直接不可用（`internal/sshclient/files.go:93-95`） | ✅ 完整内置 **SCP 协议 + Shell 列表回退引擎**（`scpBackend.cjs` + `scpProtocol.cjs`）和 **Sudo 提权浏览模式**（`openConnection.cjs:92-105,588-635`，按 6 个常见路径探测远端 `sftp-server`，通过 `sudo -S` + `SFTPWrapper` 建连，且 `openRequiredSudoSftp` 契约明确绝不自动降级为非 sudo） | Netcatty 兼容性远胜 |

---

## 五、内置编辑器、外部软件联动与本地 IDE 远程桥接深度对比

### 1. 内置在线编辑器：CodeMirror 6 轻量安全派 vs Monaco 全功能窗口派

这是一个非常容易被表面观感误导的板块。深查源码后，双方的真实能力对比如下：

| 对比细项 | ArcSSH（`InlineFileEditorPane.tsx` + `CodeMirrorDocument.tsx` + `FileEditModal.tsx`） | Netcatty（`TextEditorPane.tsx` + `TextEditorModal.tsx` + `EditorWindowPage.tsx`） |
| --- | --- | --- |
| **编辑内核与启动代价** | **CodeMirror 6 懒加载** + 16 语言包动态拆包（核心包 `357 kB`，首屏零解析开销，`CHANGELOG.md:23`） | **Monaco Editor 本地静态包**（完整 VS Code 编辑器内核，支持 45+ 语言含自定义 Nginx 语法、Minimap 缩略图、代码折叠、彩色括号对、多光标粘贴分发） |
| **窗口形态流转** | 3 种工作区形态：内联上方分屏、内联右侧分屏（窄屏自动回退上方）、模态弹窗；支持多标签 + 预览态斜体 + 双击固定 + 一键放大铺满。**不支持弹出独立操作系统窗口** | **独有三态流转**：快速弹窗 → 一键升级为主窗口顶级标签页 → **一键弹出为独立 OS 窗口（支持多标签并拖到副屏，还可一键停靠回主窗口）**，且切换形态保留光标/滚动 `viewState`（`EditorWindowPage.tsx`） |
| **内容编码与换行符** | ✅ **自动识别 UTF-8 / GB18030(GBK)**，状态栏随时切换编码重载或转码保存；自动识别并保留 `LF`/`CRLF`，支持一键切换换行符（`internal/sftp/editable.go:137-198`） | ❌ 读文本固定 `buffer.toString()` 按 UTF-8 解码（`fileOps.cjs:418`，SCP 回退模式读文本流同样按 UTF-8 解码），无内容编码切换；写入时**硬编码强行把所有 `\r\n` 替换成 `\n`**（`fileOps.cjs:481`），编辑 Windows 远端脚本有格式破坏风险 |
| **运维改配置安全护栏** | ✅ **全面领先**：① 保存前单 RTT 基线冲突检测（比对 `modTime + size`，发现远端被人改过弹冲突对比框）；② 内置**未保存修改逐行 Diff 对比弹窗**（LCS 算法 + 仅看变更行）；③ 可配置**保存前自动生成 `.bak` 备份**；④ 自动感知主机只读标记、系统受保护路径（`/etc/` 等）和权限位，默认只读锁定需点击解锁；⑤ 二进制前 `8 KiB` NUL 字节检测防误改 | ⚠️ 仅保留原文件权限位（`0o7777`）、保存时禁用输入防并发写、关闭时提示未保存确认；**无远端并发覆盖冲突检测、无未保存 Diff 预览、无 `.bak` 自动备份、无只读保护锁** |
| **大文件限制与快捷打开** | 默认 `5 MiB`（可在设置调整，`> 1 MiB` 自动关闭括号匹配降级）；独有 **`QuickOpenRemoteFileDialog`**（`Ctrl+Shift+O` / 编辑器内 `Ctrl+P` 像 IDE 一样模糊检索当前目录与已开标签，或直输绝对路径秒开） | 硬编码上限 `10 MiB`（`sftpEditorFileLimits.ts:1`），超限提示下载或用外部软件打开；无专门的远端文件快速打开弹窗 |

**客观小结**：如果你只是改几行 `nginx.conf`、`.env`、`docker-compose.yml`，**ArcSSH 的内置编辑器实际上比 Netcatty 更轻、更安全、更懂运维**；但如果你要边看终端日志边在副屏对照阅读一份几千行的源码文件，Netcatty 的 Monaco 小地图、代码折叠、45+ 语言手动切换与“弹出独立窗口”体验确实更舒适。

### 2. 打开方式选择（FileOpenerDialog）与外部程序自动回传

- **ArcSSH**：双击或右键远端文件**只能用内置编辑器打开**，没有“用系统默认程序打开 / 选择外部应用打开”，也没有文件后缀打开方式记忆和临时文件保存监听回传。遇到图片、PDF、Excel 或习惯用 Notepad++ / Sublime 编辑的文件，用户只能先手动下载到本地，改完再手动上传覆盖。
- **Netcatty**：
  - **`FileOpenerDialog.tsx`**：首次打开某类文件时弹出选择框——“内置编辑器”或“选择本机系统应用”，并默认勾选“记住 `.xxx` 扩展名的打开方式”（持久化在 `useSftpFileAssociations` 中）；右键菜单也始终提供“用默认应用打开”与“打开方式...”。
  - **外部应用编辑自动回传机制**（`electron/bridges/fileWatcherBridge.cjs`）：
    1. 点击外部应用打开后，后台先将远端文件下载到托管临时目录并注册引用计数；
    2. 开启 `fs.watchFile` 每 `1000 ms` 轮询（刻意避开 Windows 上部分编辑器原子替换保存导致 `fs.watch` 丢事件的坑！），检测到 `mtimeMs` 或 `size` 变化后经过 `500 ms` 防抖，通过内部传输管线自动流式回传远端并弹系统原生通知；
    3. 会话关闭或窗口销毁时，自动停止监听并对被占用临时文件按 `[100, 250, 500, 1000, 2000] ms` 阶梯重试清理（`fileWatcherBridge.cjs:20,488-511`）。

### 3. 杀手级王牌：Netcatty SSH Bridge（零配置本机 IDE 直连远程）

这是 Netcatty 相比 ArcSSH **最具差异化优势的杀手级特性**，也是重度开发用户口碑极高的核心原因。让我们从源码彻底拆解它的工程原理（`electron/bridges/sshChannelBridge.cjs` + `externalEditorBridge.cjs` + `electron/cli/netcatty-ssh-proxy.cjs` + `domain/externalEditor.ts`）：

```mermaid
sequenceDiagram
    participant User as 开发者（SFTP 右键 / 远端终端敲 code .）
    participant App as Netcatty 主进程（sshChannelBridge）
    participant Editor as 本机 IDE（Zed / VS Code / Cursor / Windsurf）
    participant Proxy as OpenSSH + netcatty-ssh-proxy
    participant Remote as 远端服务器（已认证 SSH 连接池）

    User->>App: 1. SFTP 右键“用 IDE 打开”或远端触发 OSC 7337
    App->>App: 2. 生成确定性伪域名 alias-hash.netcatty 并注册目标映射
    App->>Editor: 3. 结构化 spawn（shell:false）传入 ssh:// 或 vscode-remote:// URI
    Editor->>Proxy: 4. IDE 调用本机 OpenSSH，匹配 ~/.ssh/config 中 Host *.netcatty
    Proxy->>Proxy: 5. 读取 0600 发现文件，获取本地管道/Socket 地址与 256-bit Token
    Proxy->>App: 6. 连接本机 IPC，发送 JSON 握手（token + targetHost）
    App->>App: 7. 常量时间校验 Token，向连接池借用 Transport 租约防休眠断连
    App-->>Proxy: 8. 注入进程内 ssh2.Server（Ed25519 主机密钥严格校验）
    Editor<<->>App: 9. 标准 SSH 会话（exec/shell/sftp/正向 -L/反向 -R 端口转发）
    App<<->>Remote: 10. 零重登直接多路复用到已过跳板机/MFA/硬件密钥的远端连接
```

**它的 6 个精妙工程设计值得逐条拆解**：
1. **零凭据落盘的静态 `~/.ssh/config` 注入**（`externalEditorBridge.cjs:74-96,218-257`）：
   - 只向 `~/.ssh/config` 写入一段被注释标记包裹的静态规则（`Host *.netcatty` + `ProxyCommand` + 专属 `UserKnownHostsFile` + `StrictHostKeyChecking yes` + `BatchMode yes`），**绝不把任何主机 IP、端口、跳板机、密码或私钥写到磁盘**；
   - 智能检测配置文件中是否已有更早生效的通配规则（如 `Host *` 或 `Match all`），自动把 `Host *.netcatty` 插入到它前面，且保留符号链接目标不破坏用户的 dotfiles 管理工具（`externalEditorBridge.cjs:150-257,324-366`）。
2. **跨平台原生 IPC + 256-bit 随机令牌 + 独立 Ed25519 主机密钥**（`sshChannelBridge.cjs:119-184,1203-1275`）：
   - Windows 使用命名管道 `\\.\pipe\...`，macOS/Linux 使用 `0600` 权限 Unix Domain Socket；
   - 每次启动生成 256 位随机令牌写入 `0600` 发现文件，使用 `crypto.timingSafeEqual` 校验；本地虚拟 SSH 服务端持有每安装实例独立的 Ed25519 密钥对并写入专属 `known_hosts`，既免去“Are you sure you want to continue connecting?”弹窗，又不关闭主机密钥校验。
3. **全协议通道透明多路复用**（`sshChannelBridge.cjs:624-1019`）：
   - 不只支持 SFTP 和 `exec`——还完整转发 `shell`、`pty`、`env`、`window-change`、`signal`，以及 IDE Remote-SSH 高度依赖的**本地端口转发（`direct-tcpip` / `ssh -L`）与反向端口转发（`tcpip-forward` / `ssh -R`）**，甚至针对 Windows 上 Zed 立即发 `CHANNEL_EOF` 的边界行为做了同步 `accept()` + `64 KiB` 早期缓冲防死锁处理（`sshChannelBridge.cjs:718-808`）！
   - 当本机 IDE 连接时，桥接服务向连接池借用 `LEASE_KINDS.forward` 租约，即便用户把 Netcatty 里原终端或 SFTP 面板关了，只要 IDE 窗口还开着，底层 SSH 连接就会继续保活不掉线。
4. **多编辑器跨平台自动探测与安全启动**（`externalEditorBridge.cjs:495-800`）：
   - 自动探测本机已安装的 **Zed、VS Code、Cursor、Windsurf**（覆盖 Windows/macOS/Linux 常见路径与 `PATH`，支持自定义参数模板）；
   - 全程使用 `spawn(cmd, args, { shell: false })` 杜绝命令注入，并对 macOS `.app` 包优先解析内置 CLI 二进制，避免 `open -a` 在应用已运行时静默丢弃 `--args`。
5. **远端终端反向唤醒本机 IDE（`OSC 7337`）**（`domain/externalEditor.ts:490-800`）：
   - 支持一键（或手动）向远端 shell 注入 `~/.netcatty/bin` 包装脚本（兼容 bash/zsh/fish 与 tmux DCS 透传）。用户在远程终端里直接敲 `zed .`、`code /etc/nginx` 或 `ncedit app.yaml`，远端脚本把绝对路径 base64url 编码进 `OSC 7337` 转义序列回传给 Netcatty；
   - Netcatty 解析白名单字段、按**逐主机信任策略**（`ask` / `allow` / `deny`，见 `ExternalEditorSettingsSection.tsx:370-434`）鉴权后，直接在本机拉起对应 IDE 打开该远程路径！
6. **同样支持传统 `direct` 模式回退**：对于用户已在自己 `~/.ssh/config` 配好别名的环境，也可切到直连模式不走本地桥。

---

## 六、客观评估：ArcSSH 现有优势与 Netcatty 的真实代价

做竞品对标既不能护短掩盖短板，也不能盲目神化竞品。从源码实证来看，**ArcSSH 在底层工程质量与运维安全上握有几张 Netcatty 在 Electron 架构下极难复制的王牌**：

### ArcSSH 已经具备且领先的核心优势

1. **纯 Go 4 路独立传输通道 + 64 并发管线 + 16 路元数据并发**（`internal/sshclient/files.go:17`、`internal/sftp/service.go:25-34`）：
   - 浏览通道与最多 4 条传输通道物理隔离，取消传输瞬间关闭对应子通道而不影响终端和文件浏览；目录创建、递归删除、递归 `chmod` 与软链接解析全部原生协程并发，没有 Node.js 单线程事件循环阻塞与 IPC 跨进程序列化损耗。
2. **SWR `0 ms` 目录缓存 + `120 ms` 悬停预取 + 乐观更新无损回滚**（`frontend/src/components/sftp/sftpCache.ts`、`SftpEntryRow.tsx:158-165`）：
   - 鼠标在文件夹上停顿 `120 ms` 即静默预取子目录；展开和后退命中缓存 `0 ms` 出结果，同时后台静默比对更新；新建/重命名/删除/改权限先即时更新界面，远端报错再自动回滚快照。发布版实测首次目录加载 `7 ms`、悬停预取 `29–32 ms`、单 RTT 保存 `53 ms`（`CHANGELOG.md:17`）。
3. **纯内存零落盘跨机中转管线**（`internal/sftp/pipeline.go` + `relay.go`）：
   - 用 `16 × 256 KiB`（封顶 `4 MiB`）复用的内存块池直连两台服务器，A 机读出立即喂给 B 机写入，不占本机硬盘、不产生双倍等待时间；对比 Netcatty 先全量下载到本地临时盘再上传的两阶段模式，在搬运数 GB 备份包或镜像时优势巨大。
4. **更懂一线运维安全的内置编辑器**（`CodeMirrorDocument.tsx` + `internal/sftp/editable.go`）：
   - 首屏 `0` 解析开销（`357 kB` 懒加载核心）；自带远端并发修改基线冲突检测与 Diff 对比、未保存逐行 Diff 预览、自动 `.bak` 备份、只读路径保护锁、UTF-8/GBK 双向无损切换、原样保留与切换 `LF/CRLF`、多选递归 4 位八进制 `chmod`、以及右键 `tail -f` 和 `QuickOpenRemoteFileDialog` 模糊直开。
5. **受控 SSH MCP 文件读写与跨机中转联动**（`internal/app/mcp.go:51-225`、`internal/sftp/editable.go:328-445`）：
   - 通过独立 `arcssh-mcp` 二进制把 `arcssh_sftp_list`、`arcssh_sftp_read`、`arcssh_sftp_tail`（支持按尾部行数或字节偏移分段读取大日志而不撑爆内存）、`arcssh_sftp_write` 和 `arcssh_sftp_relay` 接入 7 层权限管控体系（只读主机硬拦截、生产主机二次桌面弹窗审批、敏感输出脱敏、审计日志留痕），让外部 AI 工具安全操作远端文件。
6. **极致轻量的安装包与跨端同核**：Windows 安装包仅 `13.86 MB`（`CHANGELOG.md:25`），且 Android 端共用同一套 Go SSH/SFTP 内核。

### Netcatty 丰富功能背后的真实工程代价

1. **极高的状态复杂度与渲染治理成本**：仅 SFTP 状态与传输层就拆出了 80+ 个 TypeScript 状态文件和一个 **8,627 行的 `transferBridge.cjs`**；Electron 渲染进程频繁跨 IPC 同步进度、虚拟列表和折叠子项导致历史上多次出现 5,000 文件卡顿 `1.2–1.3 秒` 的性能故障（见 `docs/research/sftp-browser-window-performance.md` 与 `sftp-folder-list-performance.md`）。
2. **包体积与内存开销沉重**：Electron 运行时 + 完整 Monaco Editor 本地静态包 + 多独立编辑器 `BrowserWindow` 窗口，冷启动与常驻内存远高于 ArcSSH 的 Go + WebView2 原生组合。
3. **跨平台功能并不完全对等**：其主打的“流式打包下载”在 Windows 客户端直接禁用回退（`packedDownload.cjs:550`）；本地临时区需预留“归档 + 解压”双倍磁盘空间；跨机传输大文件需本机中转盘有充足空余空间。
4. **内置编辑器安全护栏偏弱**：缺远端并发冲突检测、缺未保存 Diff 预览、缺 `.bak` 自动备份、缺 GBK 内容编码支持、保存时强制改写 `CRLF → LF`、权限弹窗弱于 ArcSSH。

---

## 七、ArcSSH 尚不具备的 SFTP 与文件工作流细节清单

下表严格剔除了 ArcSSH 已实现的能力（如 CodeMirror 6 懒加载、InlineFileEditorPane、QuickOpenRemoteFileDialog、SftpBookmarksPopover、SftpBreadcrumbBar、TransferManagerPopover、跨机中转、`.tar.gz` 远程压缩与解压、批量递归 `chmod` 等），仅列出**经双方源码核实 ArcSSH 确实尚不具备的细节缺口**：

| 编号 | 优先级 | 缺失细节 | Netcatty 源码依据 | ArcSSH 现状（源码依据） | 真实运维/开发场景痛点 |
| --- | :---: | --- | --- | --- | --- |
| **G01** | **P0** | **独立“本地 ↔ 远端”双栏多标签 SFTP 视图**（含本地盘符下拉、多标签、左右互拖、单栏放大） | `components/SftpView.tsx`、`SftpBreadcrumb.tsx:210-232` | 仅伴随栏及分屏远端↔远端，无本机文件系统面板（`SessionWorkspace.tsx`、`SplitPaneTree.tsx`） | 无法并排对照本地与服务器目录结构做筛选上传/下载，频繁切换系统资源管理器体验割裂 |
| **G02** | **P0** | **上传/下载重名冲突决策策略**（跳过 / 保留副本 / 合并 / 替换 / 应用到全部，目录替换危险警示） | `components/sftp/SftpConflictDialog.tsx`、`GlobalSftpTransferCenter.tsx:696-764` | 普通上传与下载直接临时文件原子重命名静默覆盖（`internal/sftp/service.go:852,883`）；仅跨机中转有简单覆盖二选一 | 拖入同名配置或目录时无任何提醒直接覆写生产文件，误操作风险极高 |
| **G03** | **P0** | **本地 IDE 零配置 SSH Bridge 远程直连**（进程内 SSH 多路复用 + 静态 `Host *.arcssh` + 自动探测 VS Code/Cursor/Windsurf/Zed） | `electron/bridges/sshChannelBridge.cjs`、`externalEditorBridge.cjs`、`electron/cli/netcatty-ssh-proxy.cjs` | 完全无本地 IDE 远程桥接能力 | 在跳板机/MFA/动态端口环境下，想用本机 VS Code / Cursor 看远端代码仓，不得不手工重写 `~/.ssh/config` 并重新登录鉴权 |
| **G04** | **P0** | **全局跨会话传输中心 + 暂停/恢复 + 真实断点续传 + 重启恢复**（含 ETA 估算与目录父子展开虚拟化） | `components/GlobalSftpTransferCenter.tsx`、`electron/bridges/transferBridge.cjs:334-358,7249-7281` | 按会话隔离在内存 `telemetryStore.ts:10`（限 50 条、关会话即清）；仅支持取消，无暂停与断点续传；目录下载平铺炸队列（`service.go:1016-1030`） | 传几 GB 镜像或数据库备份遇到弱网断连必须从 0 重传；下载 200 文件目录会把会话队列刷满截断且无法查看单个失败子项 |
| **G05** | **P0** | **流式打包下载 & 文件夹压缩上传**（远端 `tar` 流直出不留残余包；上传本地打包 + 远端暂存原子解压） | `electron/bridges/sftpBridge/packedDownload.cjs`、`compressUploadBridge.cjs` | 全部走逐文件 SFTP（`service.go:757,917`），无打包传输模式 | 上传/下载含数千小文件的前端构建产物、源码目录或日志目录耗时数分钟，远慢于单流压缩传输 |
| **G06** | **P1** | **外部程序打开单文件 + 自动监听保存回传 + 后缀打开方式记忆** | `components/FileOpenerDialog.tsx`、`electron/bridges/fileWatcherBridge.cjs` | 右键“打开方式”仅限内置编辑器与 `tail -f`（`SftpContextMenu.tsx:401-430`） | 查看远端图片、PDF、Excel 或用本机 Notepad++/Sublime 临时修改文件时，必须手动下载再手动上传 |
| **G07** | **P1** | **远端终端反向唤醒本机 IDE（类 `OSC 7337`）**（带逐主机信任策略与 tmux 透传） | `domain/externalEditor.ts:490-800`、`ExternalEditorSettingsSection.tsx:346-434` | 无终端反向唤起本地编辑器的转义协议 | 在远程终端 `cd` 到项目目录后，无法直接敲 `code .` / `zed .` 拉起本机 IDE |
| **G08** | **P1** | **系统剪贴板 `Ctrl+V` 粘贴上传文件** | `components/sftp/SftpClipboardUploadDialog.tsx`、`electron/bridges/clipboardFiles.cjs` | 文件列表快捷键不支持读取系统文件剪贴板（`SftpPane.tsx:1148-1189`） | 在 Windows 资源管理器复制文件后，进文件栏按 `Ctrl+V` 没反应，打断直觉操作 |
| **G09** | **P1** | **无 SFTP 子系统时的 SCP 回退浏览/传输 & Sudo 提权文件模式** | `electron/bridges/sftpBridge/scpBackend.cjs`、`scpProtocol.cjs`、`openConnection.cjs:92-105,588-635` | `openFiles` 请求 `subsystem sftp` 被拒即直接报错（`internal/sshclient/files.go:93-95`） | 连接精简嵌入式设备、OpenWrt 路由器、禁用 SFTP 的堡垒机或需 root 权限编辑的目录时完全无法操作文件 |
| **G10** | **P1** | **远程压缩支持 `.zip` 格式 + 临时暂存防残缺 + 同名覆盖确认** | `components/sftp/SftpCreateArchiveDialog.tsx`、`electron/bridges/sftpBridge/archiveCreate.cjs` | 压缩强行后缀 `.tar.gz`，直接写向目标文件无覆盖确认与中途清理（`internal/app/sftp_archive.go:30-33,110-120`） | 需要给 Windows 同事发 `.zip` 包时只能切终端手敲命令；同名压缩包会被静默覆盖 |
| **G11** | **P1** | **同主机跨目录复制走远端 `cp -a` 零网络加速 & 右键同目录“复制副本”** | `electron/bridges/transferBridge.cjs:7164-7238`、`SftpPaneFileList.tsx:437-444` | 同机中转仍经本机内存绕行一遍；右键无“复制副本（Duplicate）”快捷动作 | 改配置前想在同目录快速拷一份 `nginx.conf.copy` 或同服务器移动大文件时操作繁琐且白耗带宽 |
| **G12** | **P1** | **“移动到...”弹窗（带远端目录自动补全）& 右键“移至上级目录”** | `components/sftp/SftpMoveToDialog.tsx`、`SftpPaneFileList.tsx:474-493` | 仅有同目录 `Rename`（`SftpPane.tsx:1269-1291`） | 在单栏视图中想把文件挪到另一个深层目录时只能切终端手敲 `mv` |
| **G13** | **P1** | **面包屑编辑路径自动补全（历史路径 + 远端目录建议）** | `components/sftp/SftpPaneToolbar.tsx:203-216` | 仅普通文本输入框（`SftpBreadcrumbBar.tsx:258-276`） | 手打深层路径（如 `/opt/apps/service-prod/conf`）无补全提示容易拼错 |
| **G14** | **P1** | **远端文件名编码自动检测与手动切换（GB18030 / UTF-8）** | `electron/bridges/sftpBridge/fileOps.cjs:146-282`、`SftpPaneToolbar.tsx:747` | 仅编辑器文件内容支持 GBK，目录列表文件名未做非 UTF-8 解码 | 维护老旧国企/政务 Windows 或 GBK Linux 服务器时中文目录名乱码且无法进入 |
| **G15** | **P2** | **内置编辑器“弹出独立系统窗口”与停靠回主窗口** | `components/editor/EditorWindowPage.tsx`、`TextEditorPane.tsx:558-592` | 仅支持内联分屏或模态弹窗，锁在主窗口内部（`InlineFileEditorPane.tsx`、`FileEditModal.tsx`） | 双屏开发者无法把正在对比修改的远端配置文件拖到副屏独立摆放 |
| **G16** | **P2** | **表头列宽拖拽、列显隐定制（含属主/类型列）、目录置顶开关、自定义工具栏编排** | `SftpPaneFileList.tsx:631-745`、`SftpPaneToolbar.tsx:36-117` | 底部宽表列宽写死、无属主与类型列；工具栏按钮位置写死（`SftpPane.tsx:2104`） | 长文件名被截断无法手动拉宽文件名列；需要看文件属主（`root`/`www-data`）时必须回终端敲 `ls -l` |
| **G17** | **P2** | **向终端发送 `cd` / 路径前的安全态检测**（避开密码输入态与半截命令草稿） | `components/SftpSidePanel.tsx:80-95` | 直接向活动终端写入 `cd` 或路径（`SftpPane.tsx:1546-1567`） | 终端正停在 `sudo` 密码输入或已敲一半命令时，误点“终端打开此目录”会造成输入污染 |
| **G18** | **P2** | **按标签页独立的隐藏文件开关 & 书签拖拽排序 / 原位重命名** | `SftpView.tsx:383-389`、`SftpPaneToolbar.tsx:295-490` | `sftpShowHidden` 为全局共享偏好；书签不支持拖拽排序（`SftpBookmarksPopover.tsx`） | 想只在一台主机的 `/etc` 看隐藏文件会影响所有会话窗口 |
| **G19** | **P2** | **本地面板原生文件拖出到系统桌面 / 其他软件** | `electron/bridges/localFileDragBridge.cjs` | 无本地面板及原生拖出 API | 无法直接把文件拖给桌面其他工具（如密钥查看器、聊天窗口） |

---

## 八、举一反三：ArcSSH 文件体验追平与反超方案

单纯“照抄 Netcatty”既会拖慢进度，也会把 ArcSSH 变成又一个臃肿工具。正确打法是：**用纯 Go 原生引擎的先天速度与安全优势，去从底层重构 Netcatty 最受好评的 5 大体验，同时把 ArcSSH 独有的受控 SSH MCP 和运维安全能力融进去，做出 Netcatty 做不到的反超体验。**

### 方案 1：用纯 Go 打造“跨平台原生 SSH Bridge”，一举超越 Netcatty 的 Node.js 桥接

- **为什么能反超**：Netcatty 的 `sshChannelBridge.cjs` 用 Node.js `ssh2.Server` 写了一千四百多行胶水代码来处理背压、提前 EOF 死锁和流清理；而 **ArcSSH 本身就是纯 Go 应用**，且已经具备现成的 `arcssh-mcp` 独立二进制安装器（`internal/app/mcp_install.go`）与原生 `golang.org/x/crypto/ssh`！
- **具体改造落点**：
  1. **后端新增 `internal/sshbridge/`**：在 ArcSSH 主进程内直接用 Go `golang.org/x/crypto/ssh` 起一个极轻量的本地 SSH 服务端（监听 Windows Named Pipe `\\.\pipe\arcssh-bridge-<nonce>` 或 Unix `0600` Socket，生成独立 Ed25519 主机密钥与 256-bit Token 发现文件）；把外部客户端的 `session`（`exec`/`shell`/`pty`/`subsystem sftp`）、`direct-tcpip`（`-L`）与 `tcpip-forward`（`-R`）直接用 `io.Copy` 双协程透明多路复用到 `internal/sshclient/manager.go` 已认证的 `ssh.Client` 上，并复用会话引用计数保活。
  2. **复用独立二进制做零开销代理**：在现有的 `arcssh-mcp`（或同目录 `arcssh-ssh-proxy`）中增加 `proxy <alias>.arcssh` 子命令——原生 Go 二进制冷启动 `< 8 ms`、内存 `< 5 MB`，比 Netcatty 每次拉起 Node.js 跑 `netcatty-ssh-proxy.cjs` 快一个数量级！
  3. **静态 `~/.ssh/config` 托管 + 右键直连 + `OSC 7337` 终端唤醒**：写入 `~/.ssh/config` 的 `ProxyCommand` 须做好跨平台路径与引号转义（参考 `externalEditorBridge.cjs:53-72`：Windows 下路径统一转为正斜杠 `/` 避免反斜杠转义歧义，POSIX 下对双引号内的 `$`、反引号、反斜杠等 shell 元字符转义，防止用户目录含空格或中文导致 OpenSSH 调用失败）；在 `SftpContextMenu.tsx` 增加“用本地 IDE 打开（VS Code / Cursor / Windsurf / Zed）”；支持远端终端执行 `arcssh-open .`（或兼容 `code .` 包装脚本）发 `OSC` 序列，经逐主机信任策略确认后瞬间唤起本机 IDE。
  4. **反超差异化**：把 ArcSSH 独有的**主机只读保护标记与生产环境提示**带进 SSH Bridge——打开生产主机时顶部浮条醒目提示，并可选开启“Bridge 只读 SFTP 模式”防止本地 IDE 插件误改线上文件！

### 方案 2：用纯 Go `archive/tar + compress/gzip` 做出“全平台（含 Windows！）流式打包下载 & 压缩上传”

- **为什么能反超**：Netcatty 的流式打包下载在 **Windows 上直接不可用**（`packedDownload.cjs:550` 写死禁用），而 ArcSSH 的主力桌面用户中有大量 Windows 运维与开发者！用 Go 标准库 `archive/tar` + `compress/gzip` 就能在 Windows/macOS/Linux 三端完全零外部依赖实现！
- **具体改造落点**：
  1. **后端新增 `internal/sftp/packed.go`**：
     - **流式打包下载**：通过 `session.ExecCommand` 探测远端 `tar -czf -` / `tar -cf -`；直接把 SSH exec 的 `StdoutPipe` 接入 Go 的 `gzip.NewReader` → `tar.NewReader` **边下边流式解包到本地托管暂存目录**，待归档流正常 `EOF`、确认无截断且全部条目通过路径穿越、Windows 保留文件名（`CON`/`NUL` 等）及逃逸软链接校验后，再同盘原子 `rename`（跨盘则独占创建写入并支持失败回滚）发布到最终目标目录——既免去了 Netcatty 先落盘完整归档再二次解压的双倍临时盘占用，又彻底杜绝中途断网或恶意条目污染用户最终目录；失败自动降级到现有的 4 路并发 `DownloadPaths`。
     - **压缩上传文件夹**：直接用 Go 标准库在内存中流式打包本地目录（无需依赖系统 `tar.exe`，彻底免去 Windows ANSI 编码与子进程清理麻烦），通过 `session.ExecCommand` 打开远端 `tar -xzf - -C <stage>` 的 `StdinPipe`，实现**本地不落临时包、远端也不留残余压缩包、纯内存双端流式直传 + 远端暂存原子替换**！这比 Netcatty 的“本地先落盘 `.tar.gz` → 上传 → 远端再解压删包”三段式直接快一倍、零磁盘占用。
  2. **同步补齐远程压缩格式**：在 `internal/app/sftp_archive.go` 中放开 `.zip` 支持，并效仿 Netcatty 使用远端 `mktemp -d` 暂存 + `trap` 异常清理 + 同名覆盖确认。

### 方案 3：把 `TransferManagerPopover` 升级为“全局持久化传输中心 + 冲突守卫 + 断点续传”

- **具体改造落点**：
  1. **后端 `internal/sftp/service.go` 补齐 3 大基础能力**：
     - **冲突预检与决策协议**：上传/下载前做 `Lstat` 预检，发现目标已存在时向前端推送冲突事件并阻塞等待用户决策（`跳过 / 保留副本（自动生成 file (1).ext）/ 合并目录 / 覆盖 / 停止`，支持“应用到当前批次全部”），彻底终结静默覆盖隐患；
     - **断点续传与暂停/恢复**：上传改用确定性暂存名 `.arcssh-part-<hash>`，下载本地改用 `.arcssh-part-<hash>`；支持 `Pause(id)` / `Resume(id)`，恢复前校验已传文件末尾 `64 KiB` SHA-256 哈希防止源变更脏续传；未完成任务元数据持久化到本地 SQLite/JSON，重启应用可一键续传；
     - **目录下载任务树聚合**：改造 `DownloadPaths`，像 `UploadDirectory` 一样以父任务包裹子文件明细，避免下载几百个文件把前端列表冲垮。
  2. **前端新增全局顶栏 `GlobalTransferCenter`**：不再把传输按钮只藏在 `SftpPane` 里，而是挂到全局顶栏（同时保留 `TransferFooter` 轻量条），支持跨会话查看、ETA 剩余时间、父子虚拟滚动折叠，以及一键“全部暂停/恢复/取消”。
  3. **优化跨机中转**：保留 ArcSSH 独有的 `4 MiB` 零落盘内存管线优势，同时在 `internal/sftp/relay.go` 补上两点——同主机跨目录优先走 `cp -a` 零网络秒拷；跨机目录搬运改用 `runConcurrent(..., maxTransferWorkers)` 实现 4 路并发中转。

### 方案 4：推出“独立本地↔远端双栏视图”与高频微交互补全

- **具体改造落点**：
  1. **新增本地文件系统 Go 绑定（`internal/app/localfs.go`）与独立双栏页签（`SftpDualWorkspace.tsx`）**：
     - 保留用户喜爱的“终端伴随 `SftpPane`”为默认轻模式，同时在顶部导航或主机卡片提供“文件管理器”入口，打开经典双栏多标签（默认左本机含 Windows 盘符下拉，右远端；也支持远端↔远端直连），直接复用 `SftpEntryRow` 与 `sftpCache`；
     - 补齐**系统剪贴板 `Ctrl+V` 上传**（Go 读 OS 文件剪贴板如 Windows `CF_HDROP` / macOS `NSFilenamesPboardType`）、**右键“移动到...”带远端目录自动补全**、**右键“复制副本”**、**面包屑输入路径历史与目录补全**、**底部/双栏表头列宽拖拽与属主列显隐**、以及 **远端文件名 GB18030/UTF-8 编码切换**。
  2. **外部软件打开 + 自动监听回传**：
     - 在 `internal/app/external_open.go` 中实现：下载单文件到托管临时目录 → 调系统默认程序或用户指定程序打开 → Go 后台定时轮询 `Stat`（`1 s` 间隔 + `500 ms` 防抖，天然免疫 Windows 原子保存丢事件）自动流式回传远端并触发桌面提示；前端增加简洁的打开方式记忆弹窗（记住扩展名关联）。
  3. **补齐 SCP 回退后端（`internal/sftp/scp.go`）**：当 `session.openFiles` 遭遇服务端拒绝 `subsystem sftp` 时，自动提示并降级为基于 SSH exec 的 SCP + `ls` 解析模式，让老旧网络设备与嵌入式系统同样可用。

### 方案 5：差异化杀手锏——“右键用本机 IDE 打开 + AI 安全改配置自动备份回滚”

这是结合 ArcSSH 现有 **受控 SSH MCP + Pi Agent + 内联编辑器安全体系**，连 Netcatty 都还没打通的**场景级差异化优势**：

```mermaid
flowchart LR
    A["运维选中远端 nginx.conf / docker-compose.yml"] --> B{"选择修改方式"}
    B -->|"轻改配置"| C["内置 CodeMirror 6（53 ms 保存 + 基线冲突检测 + Diff）"]
    B -->|"重度开发"| D["原生 Go SSH Bridge 一键唤起本机 VS Code / Cursor"]
    B -->|"排障 / 批量改配置"| E["右键“交给 AI 安全检查/修改”（走受控 SSH MCP）"]
    C --> F["自动生成版本化快照（.arcssh-bak 时间戳）"]
    D --> F
    E --> G["生成逐行 Diff 预览 + 生产环境人工审批弹窗"]
    G --> F
    F --> H["可选一键执行校验命令（如 nginx -t）失败自动秒级回滚"]
```

- **具体玩法**：
  1. 在 `SftpContextMenu.tsx` 与 `InlineFileEditorPane.tsx` 中，把“编辑前自动备份”从覆盖式单一 `.bak` 升级为**可回溯的轻量快照历史**（支持一键查看 Diff 并回滚任意一次修改）；
  2. 右键配置文件新增“用 AI 诊断 / 修改此配置”（直接把路径与上下文带入 Pi 抽屉，只读分析免审批，写入走 `arcssh_sftp_write` 弹 Diff 审批框，写入前自动备份）；
  3. 为常见运维配置（Nginx、Systemd、Docker Compose、Caddy、HAProxy）提供保存后可选的“一键语法预检（如 `nginx -t`）”，校验失败原地弹窗提供**一键无损回滚**——把文件编辑从“改完胆战心惊”变成“可验证、可回滚的安全变更”。

### 阶段落地节奏与量化验收建议

| 阶段 | 核心交付 | 验收标准（可量化实测） |
| --- | --- | --- |
| **第一阶段（止血补齐）** | 上传/下载冲突弹窗与策略、全局传输中心（父子目录聚合 + 暂停/断点续传）、`.zip` 远程压缩与暂存发布、剪贴板粘贴上传、同机 `cp -a` 加速 | 覆盖目标前 100% 触发冲突策略；`1 GB` 文件中途断网续传不从 0 重传；下载 1,000 文件目录顶层仅显示 1 条父任务且展开流畅 `< 20 ms` |
| **第二阶段（爽点追平）** | 全平台（含 Windows）Go 流式打包下载与纯内存流式压缩上传、独立“本地↔远端”双栏多标签视图、外部软件打开自动监听回传、路径自动补全与列名/列宽定制 | Windows/macOS/Linux 下载 2,000 个小文件目录耗时较逐文件 SFTP 下降 `>= 70%` 且服务器 `0` 残余包；外部 Notepad++/Sublime 保存后 `<= 2 s` 自动回传成功 |
| **第三阶段（生态反超）** | 纯 Go 进程内 SSH Bridge（零配置唤起 VS Code/Cursor/Windsurf/Zed）+ 远端终端 `OSC` 唤起 + SCP 回退引擎 + AI 改配置安全快照与预检回滚 | 经跳板机+MFA 连接的服务器，右键 1 秒内拉起本机 VS Code/Cursor 直连目录且 `~/.ssh/config` 零明文凭据；`nginx.conf` 改错支持 1 键回滚 |
