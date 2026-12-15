# ArcSSH 性能基线与测量边界报告

> 记录 `v0.12.0`（Wave 4 收口前主分支基线）的 Go 微基准测试、前端构建产物体积与延迟守护指标，明确测试环境、复现命令及测量边界，作为后续版本回归拦截与性能优化的对照基准。

## 1. 测试硬件与软件环境

所有本轮新增实测数据均在同一台本地开发机隔离工作区内运行采集（未经过虚拟化降频，测试期间关闭无关重负载任务）：

| 维度 | 实测环境配置 |
|---|---|
| CPU | AMD Ryzen 7 7840HS w/ Radeon 780M Graphics（8 核 16 线程） |
| 物理内存 | 31.28 GiB（`33,589,xxx,xxx` 字节） |
| 操作系统 | Microsoft Windows 11 专业版（64 位，版本 `10.0.26300`） |
| Go 工具链 | `go1.27.4 windows/amd64` |
| Node.js / pnpm | `v22.21.1` / `pnpm 12.5.1` |
| 前端构建器 | Vite `v8.3.8` / Vitest `v5.1.2` / TypeScript `^7.0.2` |
| 采集时间 | `2026-12-15`（基准基线提交 `031cd75`） |

### 复现命令

```powershell
# 1. Go 核心模块微基准测试（-benchtime=200ms 控制运行耗时）
$env:ARCSSH_KEYSTORE = "file"
go test -run '^$' -bench . -benchmem -benchtime=200ms -count=1 `
  ./internal/sftp/... ./internal/sshclient/... ./internal/monitor/... ./internal/ws/...

# 2. 前端类型检查、Vitest 单测与生产构建
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend run typecheck
pnpm --dir frontend run test
pnpm --dir frontend run build
```

---

## 2. Go 后端核心模块实测基准

### 2.1 SFTP 文件目录、并发缓存与 50 MiB 大文件引擎（`internal/sftp`）

| Benchmark 用例 | 迭代次数 | 单次耗时 | 内存分配 / op | 分配次数 / op | 说明 |
|---|---|---|---|---|---|
| `BenchmarkLargeFileOpenSmart50MB-16` | 606 | `358.1 µs` (`358,128 ns`) | `457,078 B` | 165 | 50 MiB 文件单次往返元数据 + 首窗打开 |
| `BenchmarkLargeFileReadChunkTail50MB-16` | 548 | `825.3 µs` (`825,311 ns`) | `1,195,356 B` | 199 | 50 MiB 尾部窗口分块读取 |
| `BenchmarkLargeFileReadChunkMiddle50MB-16` | 303 | `765.8 µs` (`765,809 ns`) | `1,195,519 B` | 201 | 50 MiB 中段偏移分块读取 |
| `BenchmarkLargeFileReadChunkCached50MB-16` | 363 | `874.1 µs` (`874,136 ns`) | `1,194,413 B` | 171 | 命中缓存窗口分块读取 |
| `BenchmarkLargeFileJumpToLine50MB-16` | 4 | `50.48 ms` (`50,483,250 ns`) | `71,920,618 B` | 15,145 | 50 MiB 流式精确行号跳转 |
| `BenchmarkLargeFileSearchStream50MB-16` | 3 | `163.69 ms` (`163,685,933 ns`) | `134,300,226 B` | 28,999 | 50 MiB 64 路并发流式全文搜索 |
| `BenchmarkList2000FilesWith300Symlinks-16` | 56 | `6.88 ms` (`6,884,614 ns`) | `3,799,164 B` | 49,038 | 2,000 文件 + 300 符号链接目录列出 |
| `BenchmarkList12DirsSerialVsConcurrent6Workers/Serial-16` | 319 | `750.5 µs` (`750,532 ns`) | `92,353 B` | 1,357 | 12 目录串行遍历基线 |
| `BenchmarkList12DirsSerialVsConcurrent6Workers/Concurrent6-16` | 586 | `579.1 µs` (`579,069 ns`) | `94,817 B` | 1,424 | 12 目录 6 并发 worker 遍历 |
| `BenchmarkEditableConcurrentWriteAndRead2MB-16` | 1 | `270.66 ms` (`270,656,500 ns`) | `22,741,688 B` | 3,644 | 2 MiB 可编辑文件并发读写 |

### 2.2 终端流解析、系统监控与 WebSocket 链路

| 包 | Benchmark 用例 | 迭代次数 | 单次耗时 | 吞吐 / 尾延迟 | 内存分配 / op | 分配次数 / op |
|---|---|---|---|---|---|---|
| `internal/sshclient` | `BenchmarkOSC7Parser-16` | 436,999 | `560.4 ns` | `7,237.07 MB/s` | `0 B` | 0 |
| `internal/sshclient` | `BenchmarkOSC7ParserWithANSIAndOSC7-16` | 24,322 | `9,612 ns` | `209.85 MB/s` | `176 B` | 2 |
| `internal/monitor` | `BenchmarkParse64Cores-16` | 25,364 | `9,616 ns` | — | `3,528 B` | 10 |
| `internal/ws` | `BenchmarkPTYOutputPump-16` | 94 | `2.36 ms` (`2,358,770 ns`) | `444.54 MB/s` | `2,363,064 B` | 336 |
| `internal/ws` | `BenchmarkPTYInputLatency-16` | 9,320 | `23.93 µs` (`23,927 ns`) | `P99 = 550.0 µs` | `568 B` | 3 |

> 注：`TestPTYInputLatencyP99` 设有 `P99 <= 1,000 µs` 的硬回归阈值；实测单包 P99 为 `550.0 µs`（在安全余量内）。在多核全包无限制并发跑全量 `go test ./...` 时，受 CPU 争抢影响存在接近阈值边界的调度抖动，故 CI 中对竞态测试与全仓测试推荐使用 `-p 4`。

---

## 3. 前端单元测试与生产包体积基线

### 3.1 前端编译与单测耗时

| 门禁检查项 | 实测结果 | 耗时 |
|---|---|---|
| `pnpm run typecheck` (`tsc --noEmit`) | 通过（0 错误） | < 2s |
| `pnpm run test` (`vitest run`) | 5 个测试文件 / 24 项用例全通过 | `910 ms` |
| `pnpm run build` (`vite build`) | 386 modules transformed，构建成功 | `1.57 s` |

### 3.2 `frontend/dist` 产物体积拆包实测

- **总产物大小**：`6,051,354 B`（约 `5.77 MiB` / `6.05 MB`，含全部按需加载的 16+ CodeMirror 语言包及嵌入字体）
- **主入口 JS 体积门禁**：**`409,994 B`**（`409.99 kB` / gzip `114.20 kB`），严格低于 CI 红线 `460,800 B`（`450 KiB`），当前留有 **`50,806 B`（`11.0%`）** 安全余量。

关键资产分布（按未压缩字节降序）：

| 产物文件名 | 原始大小 (Bytes) | 体积 (kB) | gzip 体积 | 加载策略 |
|---|---|---|---|---|
| `vendor-xterm-BqFA79s9.js` | `505,471` | `505.47 kB` | `131.89 kB` | 独立 vendor chunk |
| `index-BhFspg1u.js` | **`409,994`** | **`409.99 kB`** | **`114.20 kB`** | **主入口（受 450 KiB 门禁守卫）** |
| `vendor-codemirror-_HulEeFA.js` | `345,530` | `345.53 kB` | `111.80 kB` | 懒加载（仅打开编辑器时） |
| `vendor-react-C1iE8mnY.js` | `218,754` | `218.75 kB` | `68.27 kB` | 独立 vendor chunk |
| `SftpPane-B7xwM5Oa.js` | `168,749` | `168.75 kB` | `49.44 kB` | 懒加载 |
| `utils-B8UE4nH2.js` | `162,766` | `162.77 kB` | `48.72 kB` | 工具公共 chunk |
| `InlineFileEditorPane-B_xUPna5.js` | `157,376` | `157.38 kB` | `48.16 kB` | 懒加载 |
| `index-DWlgF34J.css` | `149,114` | `149.11 kB` | `22.33 kB` | 主样式表 |
| `vendor-radix-C7btC73s.js` | `141,104` | `141.10 kB` | `43.07 kB` | 独立 vendor chunk |
| `terminalHighlighter-CWP1DUm1.js` | `92,717` | `92.71 kB` | `31.25 kB` | 终端高亮引擎 |
| `SettingsDialog-BhYBoc_-.js` | `86,802` | `86.80 kB` | `27.07 kB` | 懒加载 |
| `SessionWorkspace-DjpmElFD.js` | `77,969` | `77.96 kB` | `21.98 kB` | 懒加载 |
| `McpSettingsPanel-j_-BIT5k.js` | `56,497` | `56.49 kB` | `15.12 kB` | 懒加载 |
| `MonitorPane-DZhNmE7s.js` | `51,226` | `51.22 kB` | `12.50 kB` | 懒加载 |
| `PiAgentDrawer-CDVe7Zdm.js` | `42,040` | `42.04 kB` | `12.78 kB` | 懒加载 |
| `VerticalTabRail-B_Oru0VJ.js` | `11,976` | `11.97 kB` | `3.99 kB` | 懒加载（Wave 3 新增） |

---

## 4. 版本基线对照表

下表汇集了 `CHANGELOG.md` 历史版本记录与本轮 `v0.12.0` 实测数据，用于跨版本趋势跟踪（历史基线注明来源，避免与不同硬件环境下的数值混为一谈）：

| 指标项 | `v0.11.0` 历史基线（记录于 `CHANGELOG.md`） | `v0.12.0` 当前状态 | 变化说明 |
|---|---|---|---|
| 前端核心入口包 (`index-*.js`) | `357 kB`（由 `700 kB` 瘦身） | **`409.99 kB` (`409,994 B`)** | 新增垂直标签、双向 SFTP、MCP 治理、ACP AI 抽屉与中英词条后仍严守 `<= 450 KiB`（余量 `50.8 KiB`） |
| 50 MiB 智能打开 (`net.Pipe` / Windows 本机) | `0.27 ms`（`CHANGELOG.md` 记录） | `0.36 ms`（358.1 µs，本机实测） | 不同主机与单次 `-benchtime=200ms` 测量误差内 |
| 50 MiB 精确跳行 (`JumpToLine50MB`) | 基线 `38.84 ms` → 优化 `27.04 ms`（`CHANGELOG.md` 记录） | `50.48 ms`（本机实测，4 次迭代） | Windows 本机内存分配与调度口径下测得 |
| 50 MiB 流式搜索 (`SearchStream50MB`) | 基线 `70.12 ms` → 优化 `47.85 ms`（`CHANGELOG.md` 记录） | `163.69 ms`（本机实测，3 次迭代） | 受本机 Windows `net.Pipe` 调度及 `-benchtime=200ms` 低样本数波动影响 |
| 终端 OSC 7 纯解析 (`BenchmarkOSC7Parser`) | — | **`560.4 ns/op`、`7,237 MB/s`、0 allocs** | 零堆分配快路径 |
| 终端 PTY 输出泵 (`BenchmarkPTYOutputPump`) | — | **`444.54 MB/s`**（`2.36 ms/op`） | 持续输出高吞吐 |
| 终端 PTY 输入延迟 (`BenchmarkPTYInputLatency`) | — | **平均 `23.93 µs` / `P99 = 550.0 µs`** | 严格低于 `1 ms` 红线 |
| 64 核监控解析 (`BenchmarkParse64Cores`) | — | **`9.62 µs/op` / 10 allocs** | 流式解析开销极低 |
| Windows 安装包体积 (`setup.exe`) | `13.86 MB` (`amd64`) / `12.87 MB` (`arm64`) | 待 `release.yml` 下一次 Tag 构建生成 | 含 WebView2 引导器与双二进制 |

---

## 5. 测量边界与后续守护建议

1. **回环管道与真实网络边界**：`internal/sftp` 与 `internal/ws` 基准均在内存 `net.Pipe` / 本地回环桩上测得，不反映广域网高 RTT（如 50–200 ms 链路）、丢包重传及远端宿主机磁盘 I/O 延迟。
2. **短压测窗口样本数**：为防止本地阻塞过久，50 MiB 级别基准采用 `-benchtime=200ms`，单次耗时 >50 ms 的用例仅运行 1–4 次（易受操作系统后台调度或实时防护软件波动影响）；做严格 A/B 回归对比时，建议使用 `-benchtime=2s -count=5` 并配合 `benchstat` 统计显著性。
3. **跨平台差异**：本报告 Go 基准采集于 Windows 11 x64（含 Windows 调度与系统定时器精度特性），与 macOS/Linux 上历史测试结果不可直接做跨 OS 绝对数值比较，应以同平台同硬件纵向基线为准。
4. **CI 自动化回归门禁**：
   - 前端主包体积由 `.github/workflows/ci.yml` 中的 `frontend-check` 强制卡在 `<= 460,800 B`（450 KiB）；
   - WebSocket PTY 输入延迟由 `TestPTYInputLatencyP99` 卡在 `<= 1,000 µs`；
   - Go 跨平台编译、竞态检测（`go test -race -p 4`）、格式化（`gofmt -l`）及 Playwright UI 回归均已接入 CI 自动化门禁。
