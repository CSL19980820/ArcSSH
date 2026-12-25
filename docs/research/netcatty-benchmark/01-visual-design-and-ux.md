# Netcatty 与 ArcSSH 视觉外观、设计系统与界面微交互深度对标报告

> **调研范围**：逐帧对比双方共 13 张官方界面截图（ArcSSH 3 张、Netcatty 10 张），并深读双方核心样式、主题系统、字体打包、图标资产、窗口壳体、顶栏标签、主机列表、工作区与微交互组件源码。
> **核心目标**：说清楚用户为什么第一眼就觉得 Netcatty 更精致、更像一线商业软件，准确列出 ArcSSH 已经做对的克制设计与真正缺失的细节，并给出一套契合 ArcSSH（Wails v2 + React 19 + Tailwind CSS v4）技术栈的追平与反超方案。

---

## 核心结论速览

把两款产品摆在一起看，**差距并不在“会不会写样式”——ArcSSH 的底层 CSS 令牌、动效曲线和组件工程其实相当扎实**（拥有四层表面分层、字号独立缩放、三档行高密度、GPU 合成层弹窗自由拖动、终端悬停微监控浮层等不少细节）。用户第一眼觉得 Netcatty 更高级、更像一线商业桌面软件，根本原因在于以下 5 点结构性差异：

1. **视觉锚点与色彩焦点的有无**：Netcatty 在干净的中性灰白/炭黑底盘上，给品牌 Logo、主操作按钮、在线圆点和每台主机都放了高辨识度的色彩锚点（尤其是 28 种发行版/网络设备厂商实底圆角头像）；ArcSSH 有意把主按钮做成纯黑白中性色、主机行只用五角星加小圆点，大屏展开后显得过于冷峻和同质化。
2. **开箱即用的跨平台字体打包**：Netcatty 直接把 `Sarasa Mono SC`（4.9 MB）、`Symbols Nerd Font Mono`（1.15 MB）和 `Noto Color Emoji Flags`（822 KB）打进安装包，根治了终端中文 2:1 网格错位、Powerline/图标乱码、Windows 国旗显示成字母代码三大顽疾；ArcSSH 只打包了英文 `Inter` 与 `JetBrains Mono`，中文和终端图标全靠用户本机碰运气。
3. **顶栏与终端画布的建筑级融合**：进入终端会话后，Netcatty 会把左侧固定标签平滑收缩成图标，自动腾出与左侧主机树等宽的留白槽，让第一个会话标签的左边缘精准对齐下方终端左边缘；活跃标签底部与终端画布打通，并且支持按住修饰键原地浮现 `1-9` 数字角标。
4. **“壳体”与“终端”解耦的庞大个性化能力**：Netcatty 内置 124 套界面主题 + 198 套终端配色（其中 14 套自动匹配界面主题、184 套供用户手动点选）、右侧实时调色预览面板、21 色槽可视化自定义主题编辑器、`.itermcolors` 导入、窗口透明/毛玻璃、12 套可换应用图标，以及官方承诺稳定的 `Custom CSS` 钩子；ArcSSH 目前是 11 套壳体与终端强绑定的内置主题，且不支持跟随系统深浅色自动切换。
5. **主机管理视图的丰满度与多工具协同**：Netcatty 主机库提供网格卡片、舒适列表、分组树三种视图，加上带折线面积图的多机监控墙和可嵌套分栏的右侧工具抽屉；ArcSSH 桌面端主机库目前只有单调的表格视图，后端已经探测出的系统名称（`probe.osName`）只藏在鼠标悬停提示里，没有转化为视觉识别符号。

### 双方核心视觉与交互资产量化对比

| 对比维度 | Netcatty（源码实测） | ArcSSH（源码实测） | 体感差距核心 |
| --- | --- | --- | --- |
| 内置界面主题 | **124 套**（62 浅 + 62 深）+ 插件主题 | **11 套**（8 深 + 3 浅），壳体与终端强绑定 | 覆盖面与浅色质感层次 |
| 跟随系统深浅色 | 支持（`light / system / dark` 三态） | 暂不支持（仅手动选定具体主题） | 昼夜自动切换体验 |
| 内置终端配色 | **198 套**（用户手动可选 **184 套** + 自动匹配界面 **14 套**） | 随 11 套应用主题联动，无法单独切换 | 浅色壳体配深色终端等高频组合受限 |
| 自定义终端主题 | 21 色槽可视化编辑器 + `.itermcolors` 导入 | 无 | 极客用户迁移既有配色受阻 |
| Custom CSS 钩子 | 内置实时编辑器 + 20+ 稳定 `data-section` 钩子 + 文档 | 无 | 深度定制与社区主题传播能力 |
| 打包内置字体 | 6 套（Mona Sans / Space Grotesk / JetBrains Mono + Sarasa Mono SC + Symbols Nerd Font Mono + Noto Color Emoji Flags） | 2 套（仅英文 Inter Variable + JetBrains Mono Variable） | 中文终端对齐、Nerd Font 图标与 Windows 国旗显示 |
| 发行版/主机图标 | 28 种 OS/网设厂商自动识别 + 20 种自定义图标 × 16 色 + 自定义色 | 无发行版图标（仅 5 色环境小圆点 + 生产/只读文字标） | 主机列表与标签栏扫视效率 |
| 品牌与衍生视觉资产 | 随主题染色的矢量 Logo + 固化路径字标 + 12 套可选应用图标 + 10 种 Shell + 169 种容器 + 45 种 AI 图标 | 单色线条终端图标 + 普通文本 `ArcSSH` + 1 套固定应用图标 | 第一眼商业完成度与情绪价值 |
| 窗口视觉特性 | 窗口状态持久化、透明度滑块（50%-100%）、macOS 毛玻璃、独立设置窗、托盘透明圆角浮窗 | 固定默认尺寸启动、无边框透明/模糊选项、模态设置窗、原生托盘菜单 | 桌面端“原生精致感” |
| 主机管理视图形态 | 网格卡片 / 列表 / 分组树三视图 + 拖拽排序 + 套索框选 | 桌面端仅单一表格视图（仅移动端切卡片） | 大屏空间利用率与浏览愉悦度 |

---

## 一、像素级第一眼拆解：为什么 Netcatty 看起来更“贵”？

在看代码之前，先站在普通开发者和运维工程师的“3 秒第一印象”视角，逐张对照双方官方截图（ArcSSH：`docs/screenshots/hosts.png`、`workspace.png`、`mcp-governance.png`；Netcatty：`docs/assets/readme/overview.webp`、`main-window.webp`、`main-window-terminal.webp`、`vault-grid.webp`、`vault-list.webp`、`monitoring.webp`、`monitoring-columns.webp`、`split-terminals.webp`、`catty-single-host.webp`、`catty-multi-host.webp`）。

> **核实说明**：Netcatty 仓库内几张宣传图的命名与实际画面有偏差——`main-window.webp` 为深色卡片网格、`main-window-terminal.webp` 实为浅色卡片网格、`vault-grid.webp` 实为浅色列表视图、`vault-list.webp` 实为浅色树形视图。下文所有像素观察均以实际画面为准。

### 1. 主界面（主机库）对比：冷峻黑表 vs 视觉有焦点的现代资产库

* **ArcSSH（`hosts.png`）的画面观感**：
  * 整个视口是极低明度的近纯黑石墨底（`#181818` 与 `#212121`），左侧导航与右侧主表区之间几乎全靠极暗细线区分。
  * 右上角主按钮“+ 新建主机”采用纯白底黑字（`#f3f3f3` / `#171717`），左上角品牌区只是普通的单色终端线条图标配白字 `ArcSSH`，全屏几乎找不到任何高辨识度的品牌记忆色。
  * 主内容区是一个 6 列宽表，当只有 4–10 台主机时，下方露出大片空荡的黑底；每台主机最左端只有“五角星 + 6px 状态小圆点 + 文字名称”，所有机器长相完全一致，必须逐字阅读名称和备注才能区分系统类型。
* **Netcatty（`main-window.webp`、`main-window-terminal.webp`）的画面观感**：
  * 左上角一枚饱和度极佳的翠绿色圆角方形猫头图标配粗斜体字标，右上角“+ New Host”主按钮与连接状态点呼应同一抹品牌翠绿，全屏瞬间有了视觉重心。
  * 主机以 4 列圆角卡片铺开（`h-[68px] rounded-xl`），每张卡片左侧嵌着一枚 `44×44px` 的彩色圆角方形发行版图标——Ubuntu 活力橙、Rocky 翡翠绿、CentOS 紫、Fedora 钴蓝、Kali 深天蓝、Debian 玫红。哪怕不读字，眼睛一扫就能在 0.3 秒内分辨出集群里哪几台是 Ubuntu、哪几台是 Rocky、哪几台是数据库或消息队列节点。
  * 在浅色模式下（`main-window-terminal.webp`、`monitoring.webp`），侧边栏浅灰白、主画布柔和底色、纯白卡片配合极轻投影（`soft-card`）和发丝级描边，呈现出类似 Linear、Raycast、Warp 一线商业软件的通透立体感。

### 2. 终端工作台对比：极客紧凑专注 vs 高密度全能驾驶舱

* **ArcSSH（`workspace.png`）的优势与短板**：
  * 公平地说，ArcSSH 的终端工作台**完成度远高于主机页**。左侧 SFTP 文件树干净利落，右侧监控栏的分核像素进度块、内存环形图和热门进程列表很有极客质感，底部 32px 状态栏把地址、编码、行列数、路径、广播和 CPU/内存微进度条收得很整齐，整体非常克制、不吵眼睛。
  * 但视觉短板也同样明显：顶部标签是悬浮灰胶囊（`bg-selected rounded-md`），和下方黑底终端之间隔着一道横贯全屏的边框，缺少“标签页就是下方终端延伸”的物理连续感；标签里只有绿点 + 文字，开 6 个以上会话时，必须靠读文字才能找机器；此外截图里的终端正文略显平淡，缺少更丰富的语义图标与分屏焦点层次展示。
* **Netcatty（`overview.webp`、`split-terminals.webp`、`catty-multi-host.webp`）的高级感来源**：
  * **四区无缝协同与网格对齐**：在 `overview.webp` 中，左侧窄列是带 `24×24px` 彩色发行版小图标的主机树，顶部第一个终端标签精准对齐终端左边界；右侧停靠抽屉竟然上下一分为二——上方跑 AI Agent 对话，下方同时开着 SFTP 目录树，而且侧栏色调与终端底色和谐统一。
  * **零废话的终端窗格微顶条**：看 `split-terminals.webp`（双栏分别跑着 Claude Code 与 Codex），每个分屏窗格顶部仅一条极窄的微顶条，左显示 `root@10.2.0.70:22` 与微状态图标，右排一串细线条高频图标，底部不放厚状态条，把每一行垂直像素都让给了终端输出。
  * **字符与符号锐度**：`split-terminals.webp` 里的表格框线、警告三角、绿色对勾、终端提示符箭头全部严丝合缝，无一错位或方框。

### 3. 监控与设置界面对比

* **监控页**：Netcatty 的 `monitoring.webp` 和 `monitoring-columns.webp` 把多机监控做成了独立商业级看板——4 列纯白/深色圆角卡片，自带大号等宽百分比数字、蓝绿渐变面积趋势图、按阈值绿/黄/红变色的磁盘分区进度条，点击卡片右侧直接滑出单机详情抽屉（含双路网络波形与底部通栏翠绿 `Open terminal` 按钮）。ArcSSH 虽有优秀的单机右侧监控栏（`MonitorPane.tsx`）和表内微进度条，但缺少可视化多机监控大屏卡片墙。
* **设置页**：ArcSSH 的 `mcp-governance.png` 展现了很好的克制美感（左树右内容、单层浅灰分组块、清晰权限卡片），但打开时仍受限于居中模态弹窗，在修改外观或终端配色时被大面积遮罩挡住，难以像 Netcatty 的 `ThemeSidePanel.tsx` 那样直接对着真实终端实时看换肤效果。

---

## 二、六大核心维度深度对标（像素视角 + 工程源码视角）

```mermaid
flowchart LR
  A["用户第一眼高级感"] --> B["窗口与顶栏融合"]
  A --> C["主题解耦与Custom CSS"]
  A --> D["内置三字体零乱码"]
  A --> E["28+发行版/服务图标资产"]
  A --> F["多视图与嵌套抽屉"]
  A --> G["克制而精准的微交互"]

  B --> B1["固定标签入终端缩图标"]
  B --> B2["动态留白槽对齐终端左缘"]
  B --> B3["按修饰键图标变1-9数字"]
  C --> C1["124界面主题 x 198终端配色"]
  C --> C2["可视化21色编辑器+itermcolors"]
  D --> D1["Sarasa 2:1中文+Nerd Font+国旗"]
  E --> E1["SSH握手自动识别OS/网设厂商"]
  F --> F1["网格/列表/树 + 右栏上下再分屏"]
  G --> G1["非活跃分屏降暗 + 菜单防误暗"]
```

### 2.1 窗口壳体、标题栏与多标签栏融合设计

#### 跨平台窗口壳体与物理细节

* **Netcatty 做法**：
  * **窗口状态记忆与自适应最小尺寸**：`electron/bridges/windowManager.cjs` 将窗口的 `x / y / width / height / isMaximized / isFullScreen` 持久化到 `window-state.json`，并且最小尺寸根据当前显示器工作区动态钳位，适配半屏/四分之一屏平铺。
  * **窗口透明度与 macOS 背景模糊**：`SettingsAppearanceTab.tsx` 提供 50%–100% 透明度滑块与 `100% / 85% / 70%` 快捷档，macOS 支持开启原生毛玻璃模糊（`index.css` 第 1041–1048 行通过 `html.window-background-blur` 置透明并控制 `--window-content-opacity`）。
  * **macOS 窗口圆角与焦点框贴合**：`index.css` 第 822–827 行定义 `--window-corner-radius: 10px`（仅非全屏 macOS 生效），让多窗格分屏时紧贴窗口左下/右下角的焦点高亮框自动倒出 10px 圆角，不会用尖锐直角刺破系统窗口圆角。
  * **Windows 标题栏三键的“满高悬停热区”与极限省空间选项**：`index.css` 第 751–800 行有两个极细致的 Windows 打磨：
    1. 顶栏总高 `h-9`（36px），标签行高 `h-7`（28px），窗口最小化/最大化/关闭按钮用 `::before` 伪元素向上多延伸 `8px`（`top: calc(1.75rem - 2.25rem)`），鼠标悬停时色块能严丝合缝铺满从屏幕最顶边到标签底边的完整 36px 高度；
    2. 提供 `removeTopTabsDragArea` 开关，允许 Windows 用户去掉顶部 8px 拖拽留白，将标签与窗口三键直接顶到物理顶边，把标题栏压到极限的 28px！
  * **最小化/最大化防抢焦点**：`components/top-tabs/TopTabItems.tsx` 第 358–360 行特意给最小化与最大化按钮加上 `onMouseDown={(e) => e.preventDefault()}`——防止点击窗口按钮把 DOM 焦点从终端输入框抢走，从而避免恢复窗口后敲键盘没反应；而关闭按钮特意不加，确保正在行内重命名的输入框能正常失焦保存。
  * **独立托盘透明浮窗与多窗口支持**：托盘点击弹出透明圆角快捷面板（`index.html` 专门为 `#/tray` 移除开屏与底色避免圆角四角露白），并支持把任意会话复制或移出到独立新窗口。

* **ArcSSH 现状**：
  * 窗口配置在 `main.go`、`wails_platform_windows.go` 和 `wails_platform_darwin.go` 中：Windows 使用 `Frameless = true` 且保留系统窗口阴影与圆角装饰（`DisableFramelessWindowDecorations: false`），macOS 使用 `mac.TitleBarHiddenInset()` 并禁用 Esc 退出全屏，启动前读取 `prefs.json` 预设原生窗口背景色与深浅模式（`resolveBootAppearance`），防启动白闪做得很好。
  * 顶栏（`frontend/src/components/chrome/TitleBar.tsx`）固定高度 `40px`（`h-10`），Windows 右侧平铺了标准的 `46×40px` 原生三键且关闭按钮采用 Windows 11 标准的 `#C42B1C` 悬停红，macOS 非全屏左留 `76px`（`w-19`）交通灯占位。
  * **差距**：尚无窗口位置/大小持久化（每次重启都回到 `1280×800`）；无窗口透明度与背景模糊；最小化/最大化按钮未做防抢焦点处理；没有多窗口或标签页拖出成独立窗口能力。

#### 多标签栏融合与空间利用率

| 微细节 | Netcatty（`TopTabs.tsx` / `TopTabItems.tsx` / `index.css`） | ArcSSH（`TitleBar.tsx`） |
| --- | --- | --- |
| **固定导航标签进入终端态的行为** | `.top-tab-root-label-compact` 平滑将“Vaults / SFTP”文字宽缩为 0 并淡出成纯图标，同时滑出主机树开关（220ms 缓动） | 左侧 `ArcSSH` 品牌文字与“主机”文字按钮始终占满全宽，不随进入终端工作区收缩 |
| **顶栏与下方终端左边缘对齐** | 通过 `computeHostTreeTabGutter` 实时测量左侧主机树宽，插入动态留白槽，让首个会话标签左缘精准对齐下方终端画布左缘 | 会话标签紧跟在“主机”按钮后，与下方左侧文件树和终端的边界无对齐关系 |
| **活跃标签与终端画布的视觉融合** | 活跃标签圆角在上方、底部直连终端；且 `terminalTopTabsTheme.ts` 支持顶栏随当前终端主题联动变色，宛如一体 | 活跃标签是四边圆角浮起胶囊（`bg-selected rounded-md`），与下方终端被整条 `border-b` 割裂 |
| **按住修饰键显示 `1-9` 数字角标** | `TabIconSlot` 监听 `Ctrl/⌘` 按住状态，图标原地瞬变为紧凑数字徽章，松手还原；零常驻噪音 | 支持 `1-9` 切标签快捷键（`App.tsx`），但标签栏无任何按修饰键触发的数字角标提示 |
| **标签溢出交互** | 1. 鼠标垂直滚轮自动转横向滚动；2. 左右 22% 舒适区自动居中滚入；3. `.top-tab-scroll-viewport` 左右边缘 CSS 渐变遮罩淡出；4. `TopTabOverflowMenu` 溢出列表下拉菜单 | `no-scrollbar overflow-x-auto` 纯横向滚动，无边缘渐隐遮罩、无滚轮转横滚、无溢出下拉菜单 |
| **标签内识别信息** | 发行版/Shell/AI 编程工具彩色图标（支持 CLI 忙碌脉动）+ 动态标题 + 活动呼吸绿点 + 分屏工作区计数徽章 | 状态小圆点 + 生产红标 + 文本标题 + 分屏数徽章 + 固定图钉/悬停关闭（支持双击原地重命名与未保存文件拦截，这点做得很好） |

---

### 2.2 色彩体系、明暗主题、自定义主题与 Custom CSS 钩子

#### 色彩哲学与表面分层

* **ArcSSH 的地基其实很严谨**（`frontend/src/index.css`、`frontend/src/lib/themes.ts`）：
  * 建立了清晰的 4 层表面系统：`--surface-0`（窗口底）→ `--surface-1`（标题栏/状态栏/侧栏）→ `--surface-2`（主内容）→ `--surface-3`（卡片/弹层），并利用 CSS `color-mix()` 自动派生边框、悬停、选中、按下、控件背景和滚动条色，减少硬编码维护负担。
  * 内置 **11 套精选主题**（8 深：曜石石墨、Tokyo Night、Catppuccin Mocha、Nord Polar、Rosé Pine、Gruvbox Dark、One Dark Pro、Linear Graphite；3 浅：Catppuccin Latte、静白文档、GitHub 亮白），搭配 7 种预设强调色 + 手填 Hex 色值，且内置 WCAG 相对亮度函数 `contrastingTextColor` 自动算前景色。
  * **为什么看起来却显得“沉闷、偏灰”？** 源码 `themes.ts` 第 717 行一句话道破了原因：
    > `// 自定义强调色只替换品牌色（焦点、选中、开关、进度），主按钮保持中性`
    在默认“曜石石墨”暗色里，`--surface-1` 是 `#181818`、`--surface-2` 是 `#212121`、`--terminal-bg` 是 `#151517`，三者明度跨度极小；同时主按钮 `default` 强行绑定中性的 `--primary: #f3f3f3`（白底黑字），导致品牌色 `--brand` 在主界面上几乎隐身，整个页面成了纯粹的黑灰白单色块。
* **Netcatty 的色彩体系更像“精致的商业消费级软件”**（`infrastructure/config/uiThemes.ts`、`terminalThemes.ts`、`index.css`）：
  * **124 套界面主题 + 198 套终端配色完全解耦**：
    * 界面主题按明暗分阵营，各含 7 套核心预设 + 55 套扩展预设（总计 62 浅 + 62 深 = **124 套**），用户可分别为浅色模式和深色模式独立指定最喜欢的主题，再通过 `Light / System / Dark` 三态跟随操作系统日夜自动切换。
    * 终端配色独立成库（`infrastructure/config/terminalThemes.ts:12-48`）：内置 `TERMINAL_THEMES` 总计 **198 套**（`classic.ts` 24 + `modern.ts` 24 + `extra.ts` 31 + `systemPresets.ts` 110 + `core.ts` 2 + `uiMatch.ts` 7）；其中 `UI_MATCH_TERMINAL_THEME_IDS` 标记了 **14 套**自动匹配界面主题的配色（7 套浅色在 `uiMatch.ts:10-58`、7 套深色在 `modern.ts:4-52`），经 `USER_VISIBLE_TERMINAL_THEMES` 过滤掉这 14 套后，实际在主题列表中供用户手动点选的为 **184 套**。既支持“自动跟随界面”或“界面用浅色/深色、终端用独立经典暗色”，更支持**按单个主机或分组单独覆盖终端配色**（如给生产服务器单独配深红微调底色，物理防误操作）。
  * **平滑的视口换肤过渡**：`index.css` 第 509–536 行结合 View Transitions API（`::view-transition-old/new(root)`）与 `html[data-theme-transition]`，在 220ms 内让所有背景、文字、边框平滑渐变，同时专门屏蔽非活跃后台表面的过渡（`[data-inactive-app-surface]`）防止多表面同时重绘卡顿。
  * **所见即所得的终端右侧调色面板 + 可视化编辑器 + `.itermcolors` 导入**：
    * 在任意终端右侧直接滑出 `ThemeSidePanel.tsx`，一边点选主题/字体/字号/字重（100–900 九档），一边直接把背后正在工作的真实终端当实时画布预览，无需隔着遮罩弹窗盲调。
    * `CustomThemeEditor.tsx` 提供 21 个独立色槽（背景、前景、强前景开关、光标、选区 + 标准 8 色 + 高亮 8 色），原生 `<input type="color">` 与实时 Hex 文本输入双向联动；还内置 `parseItermcolors` 解析器，支持直接导入社区海量的 `.itermcolors` 文件。
  * **官方级 Custom CSS 钩子与安全面隔离**：
    * `SettingsAppearanceTab.tsx` 提供带防抖即时生效（`onDraftChange={applyCustomCssToDocument}`）的自定义 CSS 输入框和内置富文本帮助手册。
    * 专门编写了自动化契约测试 `components/customCssHooks.test.tsx`，锁死 20+ 个 `data-section` 稳定区域钩子（如 `top-tabs`、`terminal-toolbar`、`terminal-side-panel-tabs`、`terminal-sftp-list-row`、`terminal-host-tree-sidebar` 等），确保版本升级不轻易破坏用户样式。
    * 更难得的是**安全面主题隔离**（`index.css` 第 995–1039 行）：当激活第三方插件主题时，所有弹窗、锁屏遮罩、主机详情、密钥安全面板、密码选择器都会被强制锁定回 `--host-security-*` 宿主安全色，杜绝恶意插件把高危确认按钮藏成背景色的视觉钓鱼风险。

---

### 2.3 字体排版策略与中文/图标乱码根治

这是 Netcatty 相比绝大多数开源 SSH 客户端最具工程含金量、也最容易被普通评测忽略的暗功夫。

* **Netcatty 的“三套内嵌字体 + 分离式回退引擎”**：
  1. **中英等宽 2:1 精确对齐**：在 `public/fonts/SarasaMonoSC-Regular.woff2`（4.9 MB）打包了子集化的更纱黑体等宽简体中文。源码 `infrastructure/config/cjkFonts.ts` 的注释点透了痛点：macOS 系统自带的苹方（PingFang SC）和 Windows 的微软雅黑（Microsoft YaHei UI）都是**比例字体**，在终端网格里既撑宽 ASCII 又对不齐 2 倍字符宽；Netcatty 不仅在终端主字体列表里明确剔除比例字体（甚至做了旧配置自动迁移 `migrateDeprecatedFontOverride`），还把“拉丁主字体”和“中日韩回退字体”拆开，内置了 23 种主流编程等宽字体到推荐 CJK 等宽字体的配对表（`PER_FONT_CJK_PAIRING`），并由 `composeFontFamilyStack()` 按“用户主字体 → 内置 JetBrains Mono（拉丁兜底，避免 macOS 通用 `monospace` 抢先拉入苹方）→ 用户/推荐 CJK 等宽 → 系统 CJK 等宽 → Nerd Font 符号 → `monospace`”精确编排！
  2. **终端符号与 Powerline 永不乱码**：内置 `public/fonts/SymbolsNerdFontMono-Regular.woff2`（1.15 MB，MIT 协议的纯符号版 Nerd Font）。无论用户选 Consolas、Menlo 还是任何没打补丁的原版字体，Oh My Zsh / Starship / Lazygit / Claude Code 里的箭头、分支、文件夹、对勾符号都能 100% 正常显示。
  3. **根治 Windows 国旗 Emoji 显示成字母代码**：内置 `public/fonts/noto-color-emoji-flags.woff2`（822 KB），用 `unicode-range: U+1F1E6-1F1FF` 严格限定仅作用于区域指示码点，并只在 `html.platform-win32` 时前置到 `--font-sans` 栈首（`infrastructure/config/uiFonts.ts`）。于是 Windows 用户给节点起名 `🇭🇰 香港网关` 或 `🇺🇸 美西节点` 时，看到的再也不是丑陋的 `HK` / `US` 字母，而是彩色国旗。
  4. **界面字体与跨平台云同步防污染**：打包了 `Mona Sans`、`Space Grotesk`、`JetBrains Mono` 三套现代商业感字体；终端默认主字体使用平台无关哨兵值 `auto`（macOS 解析为瞬时无闪烁的系统 `Menlo`、Windows 为 `Consolas`、Linux 为 `DejaVu Sans Mono`），既避免了冷启动 WebFont 替换晚于 xterm 网格测量导致的字符错位，又防止跨 OS 云同步把一个平台的字体污染到另一台设备；同时还支持**编程连字**（`@xterm/addon-ligatures`）与**Unicode 字素簇**（`@xterm/addon-unicode-graphemes`）插件。

* **ArcSSH 的字体现状与隐患**：
  * `frontend/src/main.tsx` 仅引入了拉丁子集 `@fontsource-variable/inter/latin.css` 和 `@fontsource-variable/jetbrains-mono/latin.css`，且启用了 Inter 的精美 OpenType 特性 `font-feature-settings: 'cv02', 'cv03', 'cv04', 'cv11'`（这点审美品味很棒）。
  * `frontend/src/components/settings/TerminalFontStackInput.tsx` 做了一个交互很好的“标签式字体回退栈编辑器”，默认栈里写了 `'Sarasa Mono SC'`，还提供了 `Sarasa Term SC` 预设——**但仓库并未打包更纱黑体、Nerd Font 符号字体或国旗 Emoji 字体**。
  * **实际体感后果**：在未手动安装更纱黑体和 Nerd Font 的干净 Windows/macOS 电脑上，ArcSSH 终端里的中文会跌落到系统非严格 2:1 字体（导致 `tmux` / `htop` / 表格框线轻微错位），Starship/Oh My Zsh 的图标会变成“豆腐块”，Windows 列表里含国旗的主机名会退化为两字母代码；此外 `package.json` 未引入 `@xterm/addon-ligatures`，即便用户安装了 JetBrains Mono 或 Fira Code 也无法开启编程连字。
  * **ArcSSH 独有的排版亮点**：`frontend/src/index.css` 通过 `--ui-font-scale` 仅缩放字阶与行高、保持控件间距与圆角固定像素（支持 11px–18px 精细调节 + `12/13/14/15` 四档快选），且在设置页终端字体区自带一行带粗细/行高/字距实时联动的命令预览条，这是 Netcatty 界面字号设置里不具备的精细控制。

---

### 2.4 图标与视觉识别资产：情绪价值与扫视效率的放大器

视觉识别资产是商业软件与工程师自用工具之间最直观的一道分水岭。人眼处理彩色图形锚点的速度比纯文本快 3–5 倍，这也是为什么看一眼 Netcatty 的主机墙或左侧树就觉得“一目了然、精致耐看”。

* **Netcatty 的分层视觉资产体系**：
  1. **28 种操作系统与网络设备厂商自动识别头像**（`components/DistroAvatar.tsx` + `public/distro/`）：
     * 覆盖 15 个主流 Linux 发行版（Ubuntu、Debian、CentOS、Rocky、Fedora、Arch、Alpine、Amazon、openSUSE、RedHat、Oracle、Kali、AlmaLinux、Alibaba Cloud Linux、openEuler）、4 个系统级标识（macOS、FreeBSD、Windows、Linux），以及 **9 个网络设备厂商**（Cisco、Juniper、Huawei、H3C、HPE、MikroTik、Fortinet、Palo Alto、Zyxel，颜色表另预留 Ruijie 锐捷），可通过 SSH 服务端握手版本串自动识别网设厂商！
     * 精心打磨了 **6 档超椭圆感圆角比例**（`xs: 16px/4px`、`sm: 20px/5px`、`tree: 24px/6px`、`md: 32px/8px`、`log: 36px/10px`、`lg: 44px/12px`，圆角始终稳定在边长的约 27%，避免小尺寸缩成难看的圆球），统一使用高辨识度品牌实底 + 反白单色 Logo（对 H3C 等白底图标做专属豁免处理）。
  2. **自定义主机角色图标与调色盘**（`components/HostIconPicker.tsx` + `domain/hostIcon.ts`）：
     * 如果主机用途比发行版更重要（例如数据库、路由器、防火墙、容器宿主机），支持在“自动识别 / 手动选发行版 / 自定义类型图标”之间切换，内置 **20 种设备职能图标 × 16 种预设色 + 任意 Hex 取色器**，并在选择面板顶部提供 44px 实时大预览框。
  3. **全场景专属品牌图标库**：
     * `public/shells/`：**10 种本地 Shell 图标**（bash、zsh、fish、pwsh、powershell、cmd、git-bash、cygwin、nushell、terminal），且区分单色图标在深色模式下自动反色（`isMonochromeShellIcon`）。
     * `public/docker-icons/`：**169 种容器/服务生态矢量图标**（nginx、redis、postgres、kafka、traefik、mysql 等常见中间件全覆盖）。
     * `public/ai/`：**45 种 AI 生态图标**（17 个 Coding CLI/Agent + 23 个模型厂商 + 5 个搜索源），在终端标签里自动识别当前运行的 Claude Code / Codex 等工具并附带忙碌脉动状态。
     * `components/AppLogo.tsx` & `components/AppWordmark.tsx`：**品牌 Logo 背景直接读取 `hsl(var(--primary))`** 随主题实时变色；品牌字标固化为纯矢量 SVG 轮廓路径，跨任何操作系统绝不退化变形。
     * `infrastructure/config/appIconVariants.ts` + `public/icons/variants/`：**12 套应用图标变体**（经典 5 套、白底彩猫 6 套、彩虹 1 套，含 Windows/Linux 与 macOS 独立切图共 24 个文件），允许用户直接更换 Dock/任务栏图标，情绪价值拉满。

* **ArcSSH 的图标现状**：
  * `frontend/src/components/icons/index.tsx` 做了非常用心的**自研内联 Phosphor 图标集**——实体与语义图标用双色 `duotone` 层次（20% 透明底面 + 精细主线），操作按钮用 `regular` 线条，收藏星标/图钉传入 `fill-*` 自动切实心，而且按需内联零外部图标库包体积冗余。这套系统图标本身的水准不输甚至优于普通 Lucide 单色线稿。
  * **真正的空白在于“业务对象视觉资产”几乎为零**：
    * 品牌区仅复用了一枚通用的单色 `<Terminal />` 图标配普通无衬线文字 `ArcSSH`，没有独立品牌徽标与字标；
    * **最可惜的半步之遥**：`frontend/src/types/arcssh.ts` 里已有 `osHint` 字段，后端资源探测也会返回 `probe.osName`（`workspace.png` 右侧监控栏已显示 `Rocky Linux 9.4`，`HostManagerView.tsx` 第 431 行已读取 `const osDetail = probe?.osName || host.osHint`），但前端**仅仅把它拼进了鼠标悬停 `title` 字符串里**，界面上一枚发行版图标都没画；
    * 服务监控（`frontend/src/components/services/serviceMeta.ts`）刻意采用了“纯中性灰底 + 6px 分类小圆点 + 短缩写（如 `Java`、`Redis`、`DM8`）”，虽然克制，但缺少品牌图标带来的瞬间辨识度。

---

### 2.5 信息层级、多视图密度与可拖拽面板架构

#### 主机管理页的信息层级与密度控制

* **Netcatty（`VaultView.tsx`、`VaultHostCard.tsx`、`VaultNavSidebar.tsx`、`VaultPageHeader.tsx`）**：
  * **三视图自由切换**：卡片网格（`main-window.webp` / `main-window-terminal.webp`）、舒适列表（`vault-grid.webp` 实图）、层级分组树（`vault-list.webp` 实图，支持一键全部展开/收起和分组计数胶囊），让 10 台主机的小团队和 200 台主机的运维团队都能找到最舒服的密度。
  * **顶部工具栏与发丝级质感**：`VaultPageHeader.tsx` 用 `scaleY(0.5)` 伪元素画 0.5px 高分屏发丝底边；把搜索框与快捷直连合二为一（占位符直接教用法：`Find a host or ssh user@hostname / ssh -p 2222 user@hostname...`）；主按钮“+ New Host”自带下拉分裂箭头（新建分组/导入等），并列快捷 `Terminal` 与 `Serial` 入口；窄半屏平铺时优雅折行不裁切。
  * **左侧导航栏可高度定制**：支持折叠为纯图标栏（折叠时自动启用右侧 Tooltip）、**拖拽调整导航项顺序**（带“圆点+2px 主色线”精准落位指示器）、右键菜单隐藏/上移/下移/重置任意模块。
  * **交互式框选多选（Marquee）**：在主机列表空白处拖动鼠标即可拉出选框批量圈选主机（`useVaultHostMarquee.ts`），同时支持拖拽排序和拖入分组（`.vault-drop-indicator-row` 在横纵两轴画出带柔和光晕的 2px 插入指示线，拖入文件夹内部则亮起主色内描边与 8% 浅底）。

* **ArcSSH（`HostManagerView.tsx`）**：
  * **已有扎实优势**：支持 3 档全局行高密度（紧凑 36px / 标准 40px / 宽松 44px）、左侧分组树宽度可拖拽（200–320px）并持久化、右侧宽表具备**智能响应式断点**（`<1020px` 隐藏备注、`<900px` 压缩资源指标、`<760px` 地址自动折到名称下方）、支持实时行内微进度条（CPU/内存/网速/磁盘）、一键隐私打码（录屏演示神器）、以及搜索框内直接识别 SSH 语法弹出直连条。
  * **核心视觉短板**：
    1. **桌面端仅有表格单视图**，没有卡片网格和扁平树形展开视图，大屏下主机不多时显得空旷刻板；
    2. **表格居中对齐造成扫视视线跳跃**：从 `hosts.png` 和 `HostManagerView.tsx` 第 547–598 行可见，地址列、延迟列、实时资源列、备注列均采用了居中对齐（`justify-center` / `text-center`），而名称列左对齐，导致人眼横向扫描一行信息时缺少齐整的左基准线；
    3. **无右键/框选的卡片化分组浏览**：子分组只能在左侧树点选，主内容区顶部不展示“当前分组下的子分组卡片”和面包屑导航（对比 Netcatty `All hosts > AWS` 面包屑 + `Groups` 横排卡片组 + `Hosts` 卡片区）。

#### 工作区与可拖拽停靠面板架构

* **Netcatty 的“统一右侧多工具停靠抽屉 + 抽屉内部再分栏”**（`TerminalLayerSidePanelSection.tsx`、`aside-panel.tsx`）：
  * 右侧停靠栏集成了 AI Chat、SFTP、Snippets、Scripts、History、Theme、Monitoring、Browser 与插件工具；顶部一排工具图标支持**拖拽排序**、**右键自定义显示/折叠/隐藏**、以及**把抽屉停靠到不同边缘**。
  * **杀手级布局能力**：右侧抽屉内部本身就是一棵可递归分栏树（`SidePanelSplitView`），如 `overview.webp` 所示，用户可以把右侧抽屉上下一分为二——**上面开着 AI Agent 对话，下面同时开着 SFTP 文件浏览器**，并且连内部面板分隔条都支持键盘方向键微调（`role="separator" tabIndex={0}`）和拖拽期抑制终端重绘（`terminalLayoutSuppressStore`）保证 60fps 丝滑无掉帧！
  * 编辑主机、密钥、代理详情时，Netcatty 普遍使用右侧滑入的 `AsidePanel`（支持 `overlay` 浮层和 `inline` 挤出两种模式，且可拖拽改宽并记忆宽度），视野不完全被中央黑遮罩打断。
* **ArcSSH 的工作区架构**（`SessionWorkspace.tsx`、`SplitPaneTree.tsx`、`TerminalPane.tsx`）：
  * **独到长处**：单窗格支持 SFTP 左侧边栏 / 底部宽表一键切换、内置代码编辑器支持“终端上方 / 右侧分栏”自适应（宽度不足 900px 自动回退上方防压扁终端）、右侧 `MonitorPane` 紧凑精美、底部 `TerminalStatusBar` 集成了悬停微监控浮层与目录单击复制/双击定位 SFTP；**多窗格分屏时每个窗格自带独立 SFTP 栏且支持左右跨机直传**，这是运维实操的强差异化设计。
  * **差距与噪音点**：
    * AI 助手（`PiAgentDrawer.tsx`）、监控栏、SFTP、编辑器、命令片段分别散落在顶栏、左栏、右栏、底栏和弹窗中，**缺乏统一的右侧停靠槽与上下堆叠机制**；
    * 每个终端窗格顶部有一条 `36px`（`h-9`）顶条（`TerminalPane.tsx` 第 195 行），叠加顶栏 `40px` + 底部状态条 `32px`，纵向固定占用达到 `108px`（如果开启快捷命令常驻栏或广播条还会更高），单窗格场景下标题栏和窗格顶条重复展示了两次主机名与状态绿点。

---

### 2.6 界面微交互与细节打磨

| 微交互类别 | Netcatty 工程与体感细节 | ArcSSH 工程与体感细节 | 评判 |
| --- | --- | --- | --- |
| **分屏焦点态与视觉降噪** | 默认将**非活跃分屏的终端文字降到 82% 不透明度**（`.workspace-pane:not(:focus-within) .xterm-screen { opacity: 0.82 }`）；打开右键菜单时挂 `data-menu-open` 保持 100% 不误暗；还可选切“边框焦点模式”（带 1px 主题色描边 + macOS 10px 底角圆角贴合）。 | `TerminalPane.tsx` 仅靠窗格顶条背景 `bg-surface-1` 与 `bg-surface-1/75` 及标题字重微差区分焦点，终端正文区域本身无降暗或外框视觉区分，四分屏时一眼难找光标在哪格。 | Netcatty 明显更贴心 |
| **悬停与按压反馈** | 卡片带 `.elevate` 悬停上浮 `-2px`（140ms）；导航按钮用 `RippleButton` 点按扩散水波纹；新主机入列带 `pop-in` 弹性回弹动画；AI 代码块操作按钮悬停才淡入（0→1，150ms）。 | `button.tsx` 全站统一 `active:scale-[0.985]`（图标钮 `0.94`）配合 `125ms` 弹性按压曲线；收藏星标按压缩放 `0.75`；行内复制按钮与多选框悬停渐显；分隔条平时 1px 隐身、悬停亮出 2px 品牌引导线。 | 双方各有千秋：ArcSSH 克制跟手，Netcatty 更有灵动感 |
| **过渡与仪式感动效** | 1. 切换主题 220ms View Transition 全屏渐变；2. FIDO2 硬件密钥认证双波纹扩散环（`.fido-touch-ring`）+ 呼吸状态点；3. AI 思考文字流光渐变（`.thinking-shimmer`）；4. AI 接管远程桌面时的极光旋转边框（`.rd-ai-aurora-border`）；5. 设置搜索命中项 1.6s 主色高亮脉冲定位。 | 1. 弹层/浮层 105–145ms 指数缓出 + 毛玻璃 `.arc-glass-popover`；2. 连接中状态点雷达波纹 `.arc-status-pulse`；3. 完整支持 `prefers-reduced-motion: reduce`；4. 缺少主题切换过渡与设置搜索跳转脉冲。 | ArcSSH 干净利落，Netcatty 场景反馈更细腻 |
| **启动加载态与空状态** | `index.html` 自带品牌圆角 Logo + 主色微旋转指示器的 Splash 开屏页，首帧无白闪且加载完优雅淡出；设置、插件等重视图配有轻量淡入（`.netcatty-lazy-fade-in`）。 | 首帧靠内联脚本设底色消白闪，无品牌开屏过渡；`EmptyState.tsx` 遵循反废话原则（弱色图标 + 一句标题 + 行动钮），简洁干净，但列表加载占位动效偏少（多用文字 `采集中…` 或旋转图标）。 | Netcatty 启动更有商业成品感 |
| **弹窗与抽屉体验** | 高频查看/编辑用右侧 `AsidePanel` 抽屉（可改宽持久化）；设置页支持独立原生窗口；弹窗内容可随主题安全隔离。 | **ArcSSH 的隐藏王牌**：`useDraggableDialog.ts` 让**所有模态弹窗**都支持按住标题栏零重渲染 GPU 合成层自由拖动，自动钳制屏幕边界防拖丢，**双击标题栏一键复位居中**！`TabbedModal` 锁定高度保证切页 0px 抖动。 | ArcSSH 弹窗拖动体验反超 Netcatty，但缺少非模态侧抽屉 |
| **快捷键提示与无障碍** | 1. 按住 `Ctrl/⌘` 顶栏标签原地显示 `1-9`；2. 右键菜单统一使用 `<BoundMenuShortcut />` 自动按当前方案动态显示热键；3. 侧栏分隔条支持键盘方向键缩放并带完整 ARIA 属性。 | 1. 终端右键菜单带自定义快捷键实时映射（`TerminalOverlays.tsx`），但主机列表、SFTP、标签栏的右键菜单均未显示快捷键提示；2. `TitleBar` 的工具按钮 Tooltip 带快捷键；3. 命令面板每项底部/右侧有清晰的 `Enter / Shift+Enter` 操作提示。 | Netcatty 全局一致性更强 |
| **右键菜单与工具栏自定义** | 1. 终端顶部微工具栏的 15 个图标支持**右键菜单自定义**（显示 / 折叠进 `⋮` / 隐藏 / 调整顺序）；2. 左侧导航栏支持右键隐藏、上移、下移、自定义；3. 终端菜单按连接类型动态显隐（本地/串口/SSH/插件）。 | 终端右键菜单、划词浮条（`TerminalSelectionBar`，能自动识别选区是不是路径并动态多出“左侧定位”按钮！）、路径右键菜单（定位/编辑/复制路径）、标签右键菜单、主机右键菜单都已成型，但不支持用户自定义工具栏按钮显隐和排序。 | ArcSSH 划词识别路径极实用，缺工具栏自定义 |

---

## 三、ArcSSH 尚不具备的外观与微交互细节清单

以下清单逐条核实双方源码与截图，剔除 ArcSSH 已经具备的能力（例如 ArcSSH 已有双色图标集、三档密度、GPU 弹窗拖动、标签双击重命名、终端语义高亮实时预览、底部悬停微监控卡片、隐私打码等，此处不误报），仅列出**ArcSSH 确实尚不具备**且直接拉开用户体感差距的 22 项细节：

| 优先级 | 编号 | 细节项 | Netcatty 竞品做法 | 竞品源码 / 截图依据 | ArcSSH 现状（源码依据） | 用户体感差异 |
| --- | --- | --- | --- | --- | --- | --- |
| **P0** | 01 | **发行版/系统与网设厂商彩色识别头像** | 自动识别 28 种 OS/网设厂商（含 SSH 握手识别思科/华为等），在卡片、主机树、顶栏标签渲染约 27% 圆角比例的品牌色实底 Logo，并支持 20 种自定义角色图标 × 16 色 | `components/DistroAvatar.tsx`、`components/HostIconPicker.tsx`、`public/distro/`、`main-window.webp`、`overview.webp` | 后端探测已拿到 `probe.osName`、数据模型已有 `osHint`（`types/arcssh.ts:77`），但 `HostManagerView.tsx:431` 仅拼进 `title` 悬停文字，列表与标签均无系统图标 | 从“千篇一律的黑底纯文字行”变成“0.3 秒彩色视觉锚点扫视”，一眼决定是否像一线商业软件 |
| **P0** | 02 | **开箱即用内嵌中文等宽、Nerd Font 与国旗 Emoji 字体** | 安装包内嵌 `SarasaMonoSC-Regular.woff2`、`SymbolsNerdFontMono-Regular.woff2`、`noto-color-emoji-flags.woff2`，并按拉丁+CJK+图标分离编排回退栈，剔除比例中文字体 | `index.css:13-60`、`public/fonts/`、`infrastructure/config/cjkFonts.ts`、`uiFonts.ts`、`split-terminals.webp` | `frontend/src/main.tsx:3-4` 仅打包英文 `Inter` 与 `JetBrains Mono`；`themes.ts:77` 仅在字体栈中引用本机 `Sarasa Mono SC`，未内置字体文件 | 干净系统下彻底根治终端中文网格错位、Oh My Zsh/Starship 图标豆腐块、Windows 主机名国旗显示成字母代码三大痛点 |
| **P0** | 03 | **界面主题与终端配色解耦 + 跟随系统深浅色** | 124 套界面主题（分浅/深两组）+ 198 套终端配色（184 套手动可选 + 14 套自动匹配界面），支持 `Light / System / Dark` 自动跟随系统昼夜切换，且支持按单主机/分组覆盖终端配色 | `infrastructure/config/uiThemes.ts`、`terminalThemes.ts:12-48`、`SettingsAppearanceTab.tsx:214-218` | `lib/themes.ts:99-620` 仅 11 套壳体与终端强绑定的内置主题；全仓无 `prefers-color-scheme` 监听，无单主机主题覆盖 | 满足“浅色界面配深色终端”“昼夜自动换肤”“生产主机独立深红底色警示”三大高频诉求 |
| **P0** | 04 | **主机管理页多视图切换（网格卡片 / 列表 / 分组树）** | 桌面端一键切换卡片网格、舒适列表、可展开分组树三种视图，顶栏带分组面包屑与子分组卡片区 | `VaultHostCard.tsx`、`main-window.webp`、`vault-grid.webp`、`vault-list.webp` | `HostManagerView.tsx` 桌面端仅提供单一表格列表（仅移动端 `<768px` 切 `MobileHostCard`），无视图切换器 | 机器少时告别大片空黑表格，机器多时按喜好在视觉卡片墙与紧凑树形间切换 |
| **P0** | 05 | **顶栏融合度升级（固定标签入终端缩图标 + 终端左缘对齐 + 活跃标签底部打通）** | 切到终端会话后，固定根标签平滑缩为图标，计算动态留白槽让首会话标签对齐下方终端左缘，活跃标签底部与终端画布融合且可随终端主题染色 | `components/TopTabs.tsx:73-89,463-587`、`terminalTopTabsTheme.ts`、`index.css:190-233`、`overview.webp` | `TitleBar.tsx:451-480,574-576` 左侧品牌与“主机”按钮恒定占宽，活跃标签为悬浮圆角胶囊，与下方终端被 `border-b` 割裂 | 垂直与横向空间利用更极致，视觉上具备 Safari/Chrome/Warp 级的“一体壳体建筑感” |
| **P0** | 06 | **分屏非活跃窗格视觉降暗 / 边框焦点模式** | 未聚焦分屏默认终端内容降至 `opacity: 0.82`（打开右键菜单挂 `data-menu-open` 保持 100% 防误暗），并支持切为带 macOS 10px 底角圆角贴合的主题色边框焦点 | `index.css:822-869`、`split-terminals.webp` | `TerminalPane.tsx:196-198` 仅窗格顶条微调灰度和标题字重，终端正文区域在多窗格下视觉权重完全相同 | 2–4 分屏敲命令时瞬间锁死焦点所在窗格，显著降低误把命令敲错机器的概率 |
| **P1** | 07 | **按住修饰键标签图标原地变 `1-9` 数字角标** | 按住切标签修饰键（`Ctrl/⌘`）时，各标签图标槽原地切换为 `1..9` 等宽数字徽章，松手还原，局部订阅零重渲染 | `components/top-tabs/TopTabItems.tsx:381-414`、`TopTabs.tsx:307-319` | `App.tsx:319-337` 支持 `1-9` 切标签快捷键，但 `TitleBar.tsx` 无任何按修饰键触发的角标提示 | 平时零视觉噪音，需要盲切第 5、6 个标签时按住修饰键一瞄即中，不用数数 |
| **P1** | 08 | **标签栏溢出渐隐遮罩 + 滚轮横滚 + 溢出下拉列表** | 垂直滚轮在标签栏转横滚、活跃标签靠近左右 22% 边缘自动居中滑入、左右端 CSS `mask-image` 渐隐、提供 `TopTabOverflowMenu` 下拉全览 | `TopTabs.tsx:384-395`、`TopTabItems.tsx:416-475`、`TopTabOverflowMenu.tsx`、`index.css:736-749` | `TitleBar.tsx:484` 仅为 `no-scrollbar overflow-x-auto`，无边缘渐隐、无滚轮转横滚、无溢出菜单 | 开 10+ 个终端标签时不再被生硬截断，鼠标单手滚轮即可丝滑切换 |
| **P1** | 09 | **真实终端旁的实时调色侧边栏（所见即所得）** | 终端右侧呼出 `ThemeSidePanel`，一边点配色/字体/字号/字重，一边把背后真实终端当实时预览画布，支持单机覆盖与一键恢复全局 | `components/terminal/ThemeSidePanel.tsx` | `SettingsDialog.tsx` 以居中大遮罩模态弹窗呈现主题设置，改配色时真实终端被弹窗和暗遮罩挡住 | 挑主题和调字号从“盲猜关窗看效果”变成“零阻断实时所见即所得” |
| **P1** | 10 | **可视化自定义终端主题编辑器 + `.itermcolors` 导入** | 21 色槽取色器 + Hex 双向编辑，支持直接导入社区 `.itermcolors` 文件 | `components/terminal/CustomThemeEditor.tsx`、`ThemeSidePanel.tsx:257-275` | `SettingsDialog.tsx:1706-1747` 终端 ANSI 16 色盘仅作只读展示色块，无法编辑也无法导入外部配色 | 重度终端用户可无缝把 iTerm2 / Warp 习惯多年的配色带进来 |
| **P1** | 11 | **独立品牌视觉标识（随主题变色 Logo + 固化字标）** | 矢量猫头 Logo 底色读取 `hsl(var(--primary))` 随主题联动，字标固化为矢量轮廓路径；另有 12 套可选应用图标变体 | `components/AppLogo.tsx`、`components/AppWordmark.tsx`、`appIconVariants.ts`、`main-window.webp` | `TitleBar.tsx:452-453` 仅用普通 `<Terminal />` 线框图标 + 纯文本 `ArcSSH`；应用图标仅固定 1 套（`build/appicon.png`） | 品牌记忆点与“一线商业产品气场”立竿见影 |
| **P1** | 12 | **主题切换 220ms 视口平滑过渡动画** | 使用 `::view-transition-old/new(root)` + `[data-theme-transition]` 实现 220ms 丝滑过渡，且自动避开非活跃后台表面 | `index.css:509-554` | `lib/themes.ts:701-754` 直接同步改写 CSS 变量，无过渡动画，深浅切换略显生硬瞬闪 | 切换深浅主题时如原生 macOS/iOS 般温润顺滑 |
| **P1** | 13 | **终端编码连字（Ligatures）与字素簇渲染** | 集成 `@xterm/addon-ligatures` 与 `@xterm/addon-unicode-graphemes`，支持 `!=`、`=>`、`->` 编程连字与复杂复合 Emoji 准确占宽 | `package.json:155,158`、`split-terminals.webp` | `frontend/package.json:32-37` 仅装 `unicode11`，无 `addon-ligatures` 与 `addon-unicode-graphemes` | 终端里写代码/看日志更锐利美观，复杂 Emoji 不再吞字错位 |
| **P1** | 14 | **窗口几何状态持久化（位置/尺寸/最大化）** | 将窗口坐标、宽高、最大化与全屏状态存入 `window-state.json`，下次启动精确原位恢复 | `electron/bridges/windowManager.cjs:79,175-271` | `main.go:318-319` 固定以 `1280×800` 启动，重启后丢失用户摆好的窗口位置与大小 | 多显示器或固定分屏办公用户不再每次重启软件都重新拖窗口 |
| **P1** | 15 | **最小化/最大化窗口按钮点击防抢焦点** | Windows 最小化/最大化按钮 `onMouseDown` 阻止默认焦点转移，窗口还原后键盘仍直接打进终端 | `components/top-tabs/TopTabItems.tsx:355-360` | `TitleBar.tsx:814-831` 普通 `<button>` 点击会夺走焦点，窗口恢复后需重新鼠标点击终端 | 高频切窗/最小化用户消除“恢复后打字没反应”的隐性烦躁 |
| **P1** | 16 | **右侧多工具停靠抽屉与抽屉内上下分栏** | 右侧停靠栏统一承载 AI/SFTP/脚本/历史/主题/监控，且支持内部再拆分（如上 AI 下 SFTP 并存）与键盘调节分隔线 | `components/terminalLayer/TerminalLayerSidePanelSection.tsx`、`overview.webp` | `SessionWorkspace.tsx` 与 `App.tsx` 中文件、监控、编辑器、AI 抽屉彼此分立，AI 与 SFTP 无法在同侧上下叠放 | 宽屏下按工作流自由组合伴随工具，视觉分区更规整 |
| **P1** | 17 | **多机监控卡片墙与右滑详情抽屉** | 独立监控页以 4 列卡片墙呈现多台主机 CPU/内存折线面积图、阈值变色分区条与网速，点开右侧滑出单机详情抽屉直达终端 | `components/vault/MonitorPanels.tsx`、`monitoring.webp`、`monitoring-columns.webp` | 仅在主机表格内有迷你进度条、单会话内有右侧 `MonitorPane.tsx`，无独立多机图表卡片墙 | 巡检整个集群时从“看密密麻麻的小数字”升级为“一眼扫清全集群健康走势” |
| **P2** | 18 | **官方 Custom CSS 实时编辑与稳定钩子契约** | 设置页提供带防抖实时注入的 Custom CSS 编辑器、富文本选择器文档，以及受单测保护的 20+ `data-section` 稳定钩子 | `SettingsAppearanceTab.tsx:604-651`、`components/customCssHooks.test.tsx` | 全仓无 Custom CSS 入口及文档化区域钩子 | 极客用户和社区玩家能自由微调圆角、行距、字体与隐藏元素，形成口碑传播 |
| **P2** | 19 | **窗口不透明度调节与毛玻璃半透明背景** | 50%–100% 透明度滑块 + `100%/85%/70%` 快捷档，macOS 支持原生背景毛玻璃模糊 | `SettingsAppearanceTab.tsx:287-341`、`index.css:1041-1048` | `wails_platform_windows.go` / `wails_platform_darwin.go` 未启用透明窗体与模糊效果 | 桌面发烧友对照底层文档敲终端命令时获得极高的视觉通透感 |
| **P2** | 20 | **活动会话呼吸点与 Coding CLI 运行态脉动图标** | 后台会话有终端输出时绿点轻柔呼吸；运行 Claude Code / Codex 等 CLI 时标签自动换品牌图标并按忙碌/等待态脉动 | `TopTabItems.tsx:82-92,208-226`、`index.css:656-691`、`split-terminals.webp` | `TitleBar.tsx:90-94` 仅连接中闪烁，已连接后绿点完全静止，无后台输出活动提示或 CLI 状态识别 | 多任务跑构建/跑 AI Agent 时，余光扫一眼顶栏就知道哪个后台终端出结果或等确认了 |
| **P2** | 21 | **工具栏与侧边导航右键自定义显隐及排序** | 终端微工具栏 15 个按钮支持右键设置“显示/折叠/隐藏”，左侧导航支持右键隐藏/上移/下移与拖拽重排 | `components/terminal/TerminalToolbar.tsx:49-91`、`VaultNavSidebar.tsx` | `TerminalPane.tsx:242-363` 与 `HostManagerView.tsx` 工具栏按钮位置与显隐均为代码写死 | 兼顾“极简零干扰”与“高频一键直达”，用户按习惯裁减界面噪音 |
| **P2** | 22 | **主机列表鼠标框选多选（Marquee）与开屏品牌过渡** | 主机库支持空白处拖拽拉框批选；应用冷启动带品牌 Logo + 微旋转器的淡出 Splash 过渡 | `useVaultHostMarquee.ts`、`index.html:129-177,243-250` | 仅支持逐行勾 Checkbox 批选（`HostManagerView.tsx:494-498`）；冷启动直接白/黑底切主界面无品牌开屏 | 批量运维和冷启动第一秒的精致完成度更接近原生桌面大厂水准 |

---

## 四、举一反三：ArcSSH 视觉追平与反超改造方案

### 4.1 改造总原则：追平精致度，守住克制与轻量

Netcatty 基于 Electron，走的是“视觉重装备、大而全”路线。在决定借鉴哪些亮点之前，必须先看清这套重装备在源码与真实社区反馈中付出的 **4 项现实代价**：

1. **包体与多窗内存开销显著**：仅 `public/fonts/` 下三套静态字体就占去 **6,884 KB（约 6.88 MB）**（`SarasaMonoSC-Regular.woff2` 4,912.5 KB + `SymbolsNerdFontMono-Regular.woff2` 1,149.9 KB + `noto-color-emoji-flags.woff2` 822 KB），叠加 `public/` 下 270+ 静态图标资源（`distro/` 28 + `docker-icons/` 169 + `ai/` 45 + `icons/variants/` 24 + `shells/` 10 + `import/` 5）、Electron 壳体以及独立的设置窗口与托盘浮窗，直接推高 60–100+ MB 安装包体积与常态数百 MB 内存占用；源码 `electron/bridges/globalShortcutBridge.cjs:525-560` 中，托盘透明浮窗甚至不得不专门设置 `DEFAULT_TRAY_PANEL_IDLE_DESTROY_MS = 20_000`（隐藏空闲 20 秒即主动销毁窗体）来压制独立渲染进程吃内存。
2. **选择疲劳与跨表面维护成本**：124 套界面主题加上 198 套终端配色（用户手动可见 184 套），在展示层面虽然有视觉冲击力，但对日常运维用户很容易造成选择疲劳，同时研发侧需要长期维护海量配色在弹窗、表格、侧抽屉与高危按钮上的对比度适配。
3. **第三方插件外观体系尚处不稳定期**：支持自定义主题扩展的插件平台在官方中文文档 `README.zh-CN.md:49` 中明确提示：“插件系统和现有的官方插件（Netcatty 数据库、Netcatty 监控）目前仍处于不稳定阶段，使用时请多加留意”，重度依赖插件分发外观与界面模块的稳定性仍有风险。
4. **高频工具密集停靠引发“界面偏密”争议**：左侧导航栏、顶部多标签栏，再加上右侧停靠区十余个并排工具图标，在部分海外运维社区（如 Reddit `r/homelab` 讨论）已出现“界面元素偏密、略显臃肿”的反馈。

**反观 ArcSSH，基于 Wails v2 + Go，核心壁垒是 ~14 MB 原生级轻量包体、秒开低内存、界面克制，以及聚焦运维安全（生产保护、MCP 审计、跨机直传）。**因此 ArcSSH 的视觉升级**绝不应照搬 Netcatty 的数量堆砌与多独立浮窗**，而应抓住 **20% 能贡献 80% 第一眼高级感** 的杠杆点，先补齐短板，再以“克制、通透、强安全语义”反超：

```mermaid
flowchart TD
  P1["一期：第一眼质变（1-2周）"] --> P1A["点亮已有 probe.osName：内置 20 个发行版头像"]
  P1 --> P1B["重构品牌锚点与主按钮强调色层级"]
  P1 --> P1C["内嵌 Nerd Font + 国旗子集 + 智能 CJK 等宽回退"]
  P1 --> P1D["主机页新增卡片网格视图 + 表格左对齐优化"]

  P1 --> P2["二期：顶栏与工作台极致融合（2-3周）"]
  P2 --> P2A["顶栏融合：入终端缩图标 + 底部打通 + 滚轮/渐隐/溢出菜单"]
  P2 --> P2B["按住 Mod 键标签图标瞬变 1-9 数字角标"]
  P2 --> P2C["多窗格非活跃降暗 0.84 + 焦点微框 + 窗格顶条单窗格零冗余折叠"]
  P2 --> P2D["Wails 窗口几何记忆 + 窗口按钮防抢焦点 + 跟随系统深浅色"]

  P2 --> P3["三期：主题生态与反超美学（2-3周）"]
  P3 --> P3A["壳体与终端配色解耦 + 终端侧栏实时调色板 + .itermcolors 导入"]
  P3 --> P3B["稳定 data-section Custom CSS 钩子 + 生产安全面强制色锁定"]
  P3 --> P3C["集群多机监控卡片墙（复用现有 HostProbe 采集流）"]
```

---

### 4.2 样式令牌与色彩系统改造（`frontend/src/index.css` & `frontend/src/lib/themes.ts`）

#### 1. 打破“全灰白无焦点”：恢复品牌色的主次节奏

* **现状问题**：`frontend/src/lib/themes.ts` 中默认主题 `obsidian` 的 `--primary: #f3f3f3` 让主行动按钮呈冷硬白块，`--surface-1`（`#181818`）与 `--surface-2`（`#212121`）层次偏闷。
* **改造方案**：
  * 新增明确的品牌主行动语义令牌，或在默认 `obsidian` 与浅色 `paper-light` 主题中引入高辨识度但不过饱和的 **Arc 品牌主色**（例如电光靛蓝 `#3b82f6` 或温润青碧 `#10b981`），让**每屏唯一主按钮**（如主机页“+ 新建主机”、弹窗主确认钮）使用 `brand` 实底，并与左上角品牌徽标、选中状态形成色彩呼应；同时在设置页提供“主按钮跟随强调色 / 保持纯黑白极简”切换，既迎合主流审美又不失原有极简粉的偏好。
  * 拉开深浅两套默认主题的表面明度阶梯，并在浅色模式为卡片补上轻质感外描边与 0.5px 顶栏发丝线：
    ```css
    /* frontend/src/index.css 建议补充令牌 */
    :root, .dark {
      --surface-0: #0e1013; /* 更沉稳的窗体最底层 */
      --surface-1: #15171b; /* 顶栏与侧栏，带极微冷灰倾向告别死黑 */
      --surface-2: #1b1e24; /* 主工作画布 */
      --surface-3: #232730; /* 卡片与浮层，明度阶梯更清晰 */
      --hairline: color-mix(in srgb, var(--foreground) 8%, transparent);
    }
    .light {
      --surface-0: #eef0f4; /* 浅灰白侧栏与底盘，参考精品桌面端层次 */
      --surface-1: #f5f6f9;
      --surface-2: #fafbfc;
      --surface-3: #ffffff; /* 纯白浮起卡片 */
      --shadow-card: 0 1px 2px rgba(15, 23, 42, 0.05), 0 4px 12px rgba(15, 23, 42, 0.04);
    }
    ```
  * 在 `frontend/src/index.css` 加入 **200ms 主题平滑过渡**（复用 View Transitions API 与 `prefers-reduced-motion` 兜底），在 `applyAppearancePrefs` 切换主题时用 `document.startViewTransition` 包裹，告别瞬闪。

#### 2. 壳体主题与终端配色解耦 + 跟随系统深浅色

* **数据模型扩展**（`frontend/src/types/arcssh.ts`）：
  * `AppPrefs` 增加：
    * `themeMode: 'system' | 'dark' | 'light'`（默认 `'system'`）
    * `darkTheme: ThemeId`、`lightTheme: ThemeId`（分别记住用户最喜欢的深色和浅色壳体主题）
    * `terminalThemeId: string`（默认 `'follow-ui'` 跟随应用主题，可选任意独立终端配色或用户自定义主题）
    * `customCss?: string`
  * `HostPrefs` 增加可选 `terminalThemeId?: string`，支持按单主机覆盖终端配色（例如给生产库配带微暖红提示的深色终端）。
* **内置终端配色扩充与导入**：
  * 不必堆 198 套，精选开发者高频使用的 **24 套经典/现代终端配色**（Dracula、Solarized Dark/Light、Monokai Pro、Ayu Dark/Mirage、Everforest、Kanagawa、Material Ocean、Nord、Tokyo Night、Catppuccin 全家桶等）放在 `frontend/src/lib/terminalThemes.ts`，并在前端写一个不到 120 行的零依赖 `.itermcolors` XML 解析器，即可直接打通社区上千套现成主题！

---

### 4.3 字体与视觉识别资产补齐（精准控体积，效果立竿见影）

#### 1. 轻量化打包字体方案（解决 99% 中文/图标/国旗乱码）

* **直接内置两套小体量核心符号字体**（总增量仅 ~1.9 MB，放入 `frontend/public/fonts/` 并在 `index.css` 用 `@font-face` 声明）：
  1. `SymbolsNerdFontMono-Regular.woff2`（~1.15 MB，MIT 协议）：固定追加到终端 `fontFamily` 栈的 `monospace` 之前，确保全平台 Powerline、Git 分支、Starship、Lazygit 图标 100% 不乱码。
  2. `noto-color-emoji-flags.woff2`（~820 KB，OFL 协议，限定 `unicode-range: U+1F1E6-1F1FF`）：在 Windows 下前置到 `--font-sans`，彻底解决主机名里的国旗 Emoji 显示成 `HK` / `US` 字母的问题。
* **中文字体 2:1 等宽的轻量解法**：
  * `SarasaMonoSC-Regular.woff2` 完整子集约 4.9 MB。对于追求安装包精简的 ArcSSH，推荐**分两层处理**：
    1. 重构 `TerminalFontStackInput.tsx` 与 `themes.ts`，把终端字体拆为“主等宽字体 + 中文字体回退（默认自动推荐真正的 2:1 等宽字体，禁止混入微软雅黑/苹方等比例字体）”两项，并自动跳过已安装检测不到的字体；
    2. 评估将常用 3,500 汉字 + 标点精简子集化的更纱黑体等宽（约 1.8–2.2 MB）直接随包打包，或者在设置页提供“一键下载安装内置中文字体包到数据目录”的免配置按钮，兼顾首次开箱对齐与 Wails 安装包轻巧优势。
* **终端连字与复合字素**：在 `frontend/package.json` 引入 `@xterm/addon-ligatures` 与 `@xterm/addon-unicode-graphemes`，在 `SettingsDialog.tsx` 终端字体页加一个“开启编程连字”开关。

#### 2. 零额外探测开销点亮 `DistroAvatar` 与品牌标识

* **立即变现后端已有数据**：ArcSSH 后端探测早已返回 `probe.osName`（如 `Rocky Linux`、`Ubuntu`、`Debian`、`CentOS`），主机配置也已有 `osHint`。只需在 `frontend/src/components/host/DistroAvatar.tsx` 新建一个轻量组件，内置 **20 张精选单色 SVG**（覆盖 Ubuntu、Debian、Rocky、AlmaLinux、CentOS、RedHat、Fedora、Arch、Alpine、openSUSE、Kali、openEuler、Anolis/Alibaba、Amazon、macOS、Windows、FreeBSD、Cisco、Huawei、通用 Linux）——每张单色 SVG 仅 0.5–1.5 KB，20 张合计不到 **25 KB**！
* **统一 27% 圆角比例与 4 档尺寸**：
  * 顶栏标签：`16×16px`（`rounded-[4px]`）
  * 侧栏/命令面板：`20×20px`（`rounded-[5px]`）
  * 主机表格行：`26×26px`（`rounded-[7px]`）
  * 主机卡片视图：`40×40px`（`rounded-[11px]`）
* **自定义主机角色图标**：在 `HostEditModal.tsx` 基本信息页，直接复用 ArcSSH 现有的 `Phosphor` 双色图标集（Server、Database、Cloud、Shield、Container、Globe、Terminal 等 12 个常用图标 + 6 种高质感配色），零新增图标资源就能给主机配出媲美 Netcatty `HostIconPicker` 的角色视觉锚点！
* **重绘 ArcSSH 专属矢量品牌徽标与字标**：替换 `TitleBar.tsx` 里的通用 `<Terminal />` 图标，设计一枚随 `--brand` 染色的圆角弧形终端徽标 `ArcLogo.tsx` 与几何精调字标，同步更新 `build/appicon.png` 与 `build/windows/icon.ico`。

---

### 4.4 核心组件与微交互改造清单（精确到现有文件）

| 改造模块 | 目标源码文件 | 具体可落地改造点 |
| --- | --- | --- |
| **1. 主机管理多视图与表格对齐** | `frontend/src/components/host/HostManagerView.tsx` | 1. 顶部工具栏右侧增加 `SegmentedTabs` 视图切换器：**卡片网格 / 紧凑表格**（默认宽屏可选网格，满足第一眼高级感）；<br>2. 表格模式中，在主机名前嵌入 `26px` `DistroAvatar`，将地址、延迟、备注列从居中对齐改为**规范左对齐**（数值列右对齐），大幅提升横向扫视速度；<br>3. 卡片网格模式采用 `repeat(auto-fill, minmax(260px, 1fr))` 响应式铺排，每张卡片内置 `40px` `DistroAvatar` + 主机名 + `user@host` + 右上角实时在线点与微型 CPU/MEM 胶囊，支持悬停轻浮 `-1.5px` 与卡片右键菜单。 |
| **2. 顶栏融合、溢出与修饰键角标** | `frontend/src/components/chrome/TitleBar.tsx`<br>`frontend/src/index.css` | 1. **进入终端态收缩左侧**：当 `activeView === 'session'` 时，将品牌文字 `ArcSSH` 和“主机”文字平滑缩成纯图标（保留 Tooltip），释放约 `110px` 宝贵横向标签空间；<br>2. **活跃标签底部打通**：将活跃会话标签由四周悬浮圆角改为上圆角 `rounded-t-md`、底边无缝融合下方工作区背景色（取消下方 `1px` 分隔线压痕）；<br>3. **修饰键 `1-9` 数字角标**：监听 `keydown`/`keyup` 的 `Ctrl`/`Meta` 状态（独立极轻 store 仅由标签图标槽订阅），按住时标签的 `DistroAvatar` 原地变为等宽数字角标 `1..9`；<br>4. **完整溢出体验**：给标签滚槽补上 `wheel` 垂直转横向滚动、左右 CSS `mask-image` 渐隐遮罩、以及末尾溢出标签下拉菜单；<br>5. **Windows 三键防抢焦点**：给最小化、最大化按钮加 `onMouseDown={(e) => e.preventDefault()}`，恢复窗口后终端键盘直接可用。 |
| **3. 多窗格焦点降暗与单窗格省空间** | `frontend/src/components/terminal/TerminalPane.tsx`<br>`frontend/src/index.css` | 1. **非活跃窗格视觉降暗**：在 `index.css` 增加规则，多窗格模式下未聚焦的 `.xterm-screen` 降至 `opacity: 0.84`（右键菜单/搜索浮层打开时通过 `data-menu-open="true"` 保持 `1` 防误暗），并可选切换为 `1px` `--brand` 边框焦点模式；<br>2. **单窗格零冗余省出 36px 视高**：单窗格模式下，顶栏和底部状态栏已经展示了完整主机名、地址与状态，`TerminalPane.tsx` 的 36px 顶条属于重复信息，可改为默认折叠（提供极简悬浮角标或把搜索/历史/分屏并入底部状态条与快捷键，多窗格时再自动展开每个窗格的 28px 微顶条），瞬间为终端正文多放出 2–3 行可视空间！ |
| **4. 终端侧边实时调色板** | 新增 `frontend/src/components/terminal/QuickThemePopover.tsx`（或右侧滑入抽屉） | 在底部状态条或顶栏提供一个“调色板”微按钮，点击在右侧滑出宽度 `260px` 的无遮罩轻抽屉：直接切换终端配色、字号（`+/-`）、字重、开启/关闭语义高亮，背后真实终端实时变化，无需打开巨型居中设置弹窗挡住视线。 |
| **5. Wails 窗口几何记忆与系统跟随** | `main.go`、`wails_platform_windows.go`、`internal/paths/datadir.go`<br>`frontend/src/lib/themes.ts` | 1. Go 侧复用 `internal/paths/datadir.go` 的 `paths.ResolveDataDir()` 三态解析（`ARCSSH_DATA_DIR` 环境变量 > 便携模式 `<exeDir>/data` > OS 标准用户配置目录），将窗口退出前的 `x / y / width / height / maximised` 持久化至 `<DataDir>/window-state.json`（兼容便携版与自定义数据目录，并做显示器边界合法性校验，防止拔掉副屏后窗口漂到屏幕外），下次启动自动恢复；<br>2. 前端监听 `window.matchMedia('(prefers-color-scheme: dark)')`，支持 `system` 主题模式实时同步原生窗口深浅标题栏与前端色盘。 |
| **6. Custom CSS 钩子与安全隔离** | `frontend/src/components/settings/SettingsDialog.tsx`<br>`frontend/src/index.css` | 1. 给核心区域补全语义化 `data-section` 属性（`titlebar`、`host-sidebar`、`host-table`、`sftp-pane`、`monitor-pane`、`status-bar`、`terminal-pane`）；<br>2. 在设置 → 外观底部提供折叠式“自定义样式（Custom CSS）”输入框与速查提示；<br>3. 借鉴 Netcatty 安全思路，给 `HostKeyModal`、`McpApprovalDialog`、`MultiLinePasteDialog`（高危命令确认）和 `AuthPromptModal` 加上 `data-arc-security-surface` 保护，强制锁定原生高对比安全色，避免自定义样式破坏安全防线。 |

---

### 4.5 超越 Netcatty 的 3 个克制美学差异化切入点

追平之后，ArcSSH 不应变成“另一个 Netcatty”，而应把自身**“极致克制 + 运维安全优先 + 零多余装饰”**的基因放大，形成对手难以复制的高级辨识度：

1. **生产红线的“氛围级安全护栏”（Ambient Safety Chrome）**：
   * Netcatty 的色彩主要是个人审美装饰，而 ArcSSH 已内置完整的 `isProduction`、`readOnly`、高危命令拦截、MCP 审批体系。
   * **反超设计**：当活跃终端连着生产主机（`isProduction: true`）时，不必贴刺眼的红横幅，而是在终端画布最顶沿渲染一条极克制的 **`2px` 暖红微光边线**（从顶栏活跃标签底部一直延伸到终端左右边缘），并在状态栏微胶囊外圈加上极淡的 `status-danger-border` 描边。平时不干扰阅读日志，但只要切进生产机，余光立刻就能感知“正在操作线上环境”，把功能安全做成了独一无二的高级视觉语言。
2. **用“轻浮层微卡片 + 划词即动作”替代过度复杂的侧栏堆砌**：
   * Netcatty 的右侧停靠栏虽然功能强大，但同时塞下 AI、SFTP、脚本、历史、主题、浏览器、插件后，顶上图标密密麻麻接近十几个，容易产生 IDE 般的压迫感。
   * **反超设计**：放大 ArcSSH 已经做得很出色的**“按需浮现、用完即隐”**微交互哲学——保留底部状态条悬停 180ms 弹出毛玻璃微监控卡（`TerminalStatusBar.tsx`）、保留终端划词自动识别路径弹出 `TerminalSelectionBar` 一键左侧定位/编辑、保留可自由拖动双击复位的 `useDraggableDialog` 弹窗体系；同时把“实时微调配色/字体”也做成轻巧无遮罩的快捷浮层，让 90% 的时间里屏幕只属于干净的终端、必要的文件树与一两个关键面板，呈现出比 Netcatty 更安静、更接近 Linear / Ghostty 的极客美学。
3. **复用现有探针零成本落地“极简集群健康墙”**：
   * ArcSSH 主机列表已经实现了后台周期探针 `hostProbesStore`（实时采集延迟、CPU、内存、网速、磁盘和 OS 名称），只是现在全部挤在表格的一个窄单元格里。
   * **反超设计**：无需引入沉重的第三方图表库，直接复用 `MonitorPane.tsx` 里已经手写好的轻量 SVG 平滑曲线算法，在主机管理页增加一个与“表格 / 卡片”平级的 **“监控看板”视图切换**——同样一套卡片布局，切到看板态时在卡片下半区展开微型 CPU/内存双指标条、磁盘阈值点和网速箭头，一键直连终端或双机分屏。既省掉了 Netcatty 独立左侧大菜单的导航跳转成本，又让主机库瞬间拥有一线商业运维平台的视觉冲击力。

---

### 4.6 推荐实施优先级总结

* **立刻做（投入 1–2 周，第一眼观感提升 70%）**：
  1. 封装 `DistroAvatar`（20 个轻量单色 SVG，点亮后端已有 `probe.osName`），同步落地到主机页、顶栏标签与命令面板；
  2. 补齐主机页**卡片网格视图**并优化表格左对齐与浅色卡片投影层次；
  3. 打包内置 `SymbolsNerdFontMono` + `noto-color-emoji-flags`，重构终端字体回退策略解决中文与图标乱码；
  4. 设计专属 `ArcLogo` 品牌锚点，微调默认深浅主题表面明度阶梯与主按钮品牌色。
* **紧接着做（投入 2–3 周，重度日常爽感拉满）**：
  5. 顶栏融合升级（入终端收缩左侧文字、活跃标签底通、修饰键 `1-9` 数字角标、滚轮横滚 + 边缘渐隐 + 溢出下拉）；
  6. 多窗格非活跃降暗 `0.84`、单窗格 36px 重复顶条折叠、Windows 窗口三键防抢焦点、Wails 窗口几何记忆；
  7. 跟随系统深浅色 + 200ms 主题平滑过渡动画。
* **深化壁垒（投入 2–3 周，追平发烧友需求并建立差异化口碑）**：
  8. 壳体与终端配色解耦、24 套精选终端配色 + `.itermcolors` 导入 + 无遮罩侧边实时调色抽屉；
  9. 生产主机“氛围级 2px 微光护栏” + 主机页“监控看板视图” + 官方 `Custom CSS` 稳定钩子与安全面隔离。
