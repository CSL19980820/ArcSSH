# ArcSSH E2E & Full-Stack Smoke Suite

此目录独立管理 ArcSSH `cmd/devserver --demo-sshd` 的端到端测试套件（不改动 `frontend/package.json`）。

## 1. 纯 Go 全栈无浏览器冒烟测试（无 Chromium 环境可直接运行）

```powershell
$env:ARCSSH_KEYSTORE = "file"
go test -v -count=1 ./tools/e2e/...
```

`smoke_test.go` 会在临时目录中启动真实 `cmd/devserver --demo-sshd` 子进程（带临时静态占位页，不污染仓库），依次校验：
- 静态主页与 Origin/Loopback 防护；
- `/events` SSE 事件流与 `ListHosts` 种子演示主机；
- 连接演示主机与主机指纹验证/落盘 (`RespondHostKey` + `ListKnownHosts`)；
- WebSocket `/ws/pty` 实时终端交互 (`cd` + `pwd` + OSC 7 目录跟随)；
- SFTP 列目录与大文件流式搜索 (`SftpList` + `SftpSearchLargeFile`)；
- MCP 策略读写与审批接口 (`GetMcpPolicy` / `SaveMcpPolicy`)。

## 2. Playwright UI E2E 回归测试（需已构建 `frontend/dist` 与 Chromium）

4 条核心回归脚本：
- `01-hosts-connect.spec.ts`：主机管理 4 视图切换（列表/树形/监控/网格）与连接演示主机；
- `02-terminal-cwd.spec.ts`：终端命令输入、SFTP 目录跟随与命令行未提交输入时的安全 `cd` 护栏提示；
- `03-large-log-sftp.spec.ts`：通过右键打开 SFTP `logs/app.log` 大文件极速阅读器并执行全文件检索；
- `04-mcp-views.spec.ts`：主导航视图切换、设置弹窗、已知主机指纹管理、MCP 安全网关规则与实时人工审批验证。

说明：`cmd/devserver` 未绑定 Wails 桌面启动闪屏生命周期方法 `NotifyUIReady`，E2E 辅助函数仅对 `**/api/NotifyUIReady` 返回空成功响应以消除浏览器启动时该接口的 400 资源噪音，其余所有 `/api/*`、`/events`、`/ws/pty` 及 HTTP MCP 端点均直连真实后端并断言 0 `console.error`、0 `pageerror`。

运行前需确保工作区根目录存在前端构建产物 `frontend/dist`（如临时构建验证，提交代码前请清理 `node_modules` 和 `frontend/dist`）：

```powershell
# 在 tools/e2e 下安装独立依赖（勿提交 node_modules）
pnpm --dir tools/e2e install

# 如需自定义截图输出目录（默认写入系统临时目录）
$env:ARCSSH_E2E_SCREENSHOT_DIR = "$env:TEMP\arcssh-e2e-screenshots"
$env:ARCSSH_KEYSTORE = "file"

npx --prefix tools/e2e playwright test
```
