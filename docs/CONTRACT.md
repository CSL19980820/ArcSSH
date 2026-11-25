# ArcSSH Backend-Frontend Contract (`v2`)

This document is the single source of truth shared between the Go backend (`arcssh`, Wails v2) and the React 19 + shadcn/ui + TypeScript frontend (`frontend/`).

---

## 1. Strict Backend Rules (Anti-Over-Defense & Zero-Leak)

1. **No Defensive Code Bloat**:
   - Validate external input ONCE at the `App` boundary and trust internal typed structs.
   - Do NOT add redundant `if x == nil` checks on guaranteed-initialized internal structs, defensive deep copies, or speculative retries/fallbacks.
   - NEVER swallow errors (`_ = ...` only for best-effort cleanup like `defer file.Close()` or `defer conn.Close()`, never for business logic). Never log an error and also return it (return wrapped error with context).
   - No single-implementation wrapper interfaces, factory chains, or global event buses.
   - Never fabricate mock fallback telemetry/SFTP entries on failure; surface the real error.
2. **Security**:
   - Encrypt `auth.password`, `auth.privateKeyPem`, `auth.passphrase`, and `proxy.password` at rest via **Windows DPAPI** (`golang.org/x/sys/windows` `CryptProtectData` / `CryptUnprotectData`), prefix `dpapi:v1:<base64>`.
   - **DPAPI Native Heap Safety**: Every `CryptProtectData` / `CryptUnprotectData` call MUST copy output bytes into a Go `[]byte` and immediately `windows.LocalFree(windows.Handle(unsafe.Pointer(outBlob.Data)))` (via `defer`).
   - `ListHosts()` returns `HostSummary` ONLY — it MUST NEVER include plaintext or encrypted secrets. Only `GetHostForEdit(id)` and `CopyConnectionInfo(id, true)` decrypt secrets on demand.
   - Never log passwords, passphrases, private keys, or WS auth tokens.
   - WebSocket server MUST bind strictly to `127.0.0.1:0` and authenticate every `/ws/pty` upgrade via constant-time comparison (`crypto/subtle.ConstantTimeCompare`) against a 32-byte `crypto/rand` hex token generated per run.
   - Host-key verification uses TOFU stored in `<appDir>/data/known_hosts`. When an unknown or mismatched host key appears, emit/return a `HostKeyChallenge` so the user explicitly confirms via `RespondHostKey(challengeId, accept)` instead of silently calling `ssh.InsecureIgnoreHostKey()`. (In-process `--demo-sshd` tests may auto-accept via `RespondHostKey`).
3. **Memory & Goroutine Hygiene**:
   - Every SSH session owns a `context.Context` (`cancel`), a `sync.Once` close guard, and a `sync.WaitGroup` tracking PTY pumps, keepalive ticker, and monitor loop.
   - Strict teardown order on `CloseSession`: stop monitor -> close active shells & WS streams -> close SFTP client -> close target `*ssh.Client` -> close ProxyJump `*ssh.Client` chain in reverse order -> wait for goroutines.
   - `OnShutdown` closes all sessions, stops host probing, and shuts down the WS server cleanly.
   - Apply `maxEditFileSizeMB` to desktop and MCP text file I/O. The default is 5 MiB and the supported range is 1–100 MiB.
   - Use `runtime.NumGoroutine()` or `go.uber.org/goleak` in tests to prove zero leaked goroutines after connect -> PTY -> SFTP -> monitor -> disconnect.

---

## 2. Shared Data Models (JSON `camelCase`)

### `Group`
```json
{
  "id": "string",
  "name": "string",
  "sortOrder": 0,
  "createdAt": 1730000000000
}
```

### `AuthConfig`
```json
{
  "method": "password | key | keyboard-interactive",
  "username": "root",
  "password": "",
  "privateKeyPath": "",
  "privateKeyPem": "",
  "passphrase": "",
  "authOrder": ["key", "password", "keyboard-interactive"]
}
```

### `JumpConfig`
```json
{
  "enabled": false,
  "hostId": ""
}
```

### `ProxyConfig`
```json
{
  "type": "none | socks5 | http",
  "host": "",
  "port": 1080,
  "username": "",
  "password": ""
}
```

### `HostPrefs`
```json
{
  "timeoutMs": 10000,
  "keepaliveMs": 5000,
  "keepaliveMaxCount": 3,
  "termType": "xterm-256color",
  "encoding": "utf-8",
  "compression": false,
  "defaultRemoteDir": "",
  "followCwd": false,
  "monitorIntervalMs": 2000,
  "openFilesByDefault": true,
  "openMonitorByDefault": true,
  "initCommands": []
}
```

### `HostConfig` (returned only by `GetHostForEdit`, accepted by `SaveHost` & `TestConnection`)
```json
{
  "id": "string",
  "name": "平台服务2",
  "groupId": "string",
  "host": "192.168.2.215",
  "port": 22,
  "note": "",
  "favorite": false,
  "osHint": "rocky",
  "auth": { ...AuthConfig },
  "jump": { ...JumpConfig },
  "proxy": { ...ProxyConfig },
  "prefs": { ...HostPrefs },
  "useCount": 0,
  "lastConnectedAt": 0,
  "createdAt": 0,
  "updatedAt": 0
}
```

### `HostSummary` (returned by `ListHosts`, `SaveHost`, `DuplicateHost` — NO SECRETS)
```json
{
  "id": "string",
  "name": "平台服务2",
  "groupId": "string",
  "host": "192.168.2.215",
  "port": 22,
  "username": "root",
  "authMethod": "password",
  "note": "",
  "favorite": false,
  "osHint": "rocky",
  "jumpEnabled": false,
  "proxyType": "none",
  "hasPassword": true,
  "hasPrivateKey": false,
  "useCount": 5,
  "lastConnectedAt": 1730000000000,
  "createdAt": 1730000000000,
  "updatedAt": 1730000000000
}
```

### `AppPrefs`
```json
{
  "privacyMask": true,
  "showHostMetrics": false,
  "sidebarCollapsed": false,
  "fontFamily": "Consolas, 'Cascadia Mono', monospace",
  "fontSize": 14,
  "scrollback": 3000,
  "theme": "obsidian",
  "accentColor": "",
  "uiFontFamily": "",
  "uiFontSize": 13,
  "uiDensity": "compact",
  "terminalLineHeight": 1.25,
  "terminalCursorStyle": "block",
  "maxEditFileSizeMB": 5,
  "visibleColumns": ["favorite", "os", "latency", "name", "address", "metrics", "note", "actions"]
}
```

### `HostListPayload`
```json
{
  "groups": [ ...Group ],
  "hosts": [ ...HostSummary ],
  "prefs": { ...AppPrefs }
}
```

### `HostMetricsSummary`
```json
{
  "cpuCores": 20,
  "cpuPercent": 30.1,
  "memTotalBytes": 135291469824,
  "memPercent": 73.5,
  "netRxBytesPerSec": 1048576,
  "netTxBytesPerSec": 180633,
  "diskTotalBytes": 7696581394432,
  "diskPercent": 66.6
}
```

### `HostProbeResult`
```json
{
  "hostId": "string",
  "reachable": true,
  "latencyMs": 22,
  "osName": "Rocky Linux",
  "error": "",
  "metrics": null
}
```

### `HostKeyChallenge`
```json
{
  "challengeId": "string",
  "host": "192.168.2.215",
  "port": 22,
  "keyType": "ssh-ed25519",
  "fingerprint": "SHA256:...",
  "status": "unknown | mismatch",
  "previousFingerprint": ""
}
```

### `TestConnectResult`
```json
{
  "ok": true,
  "latencyMs": 22,
  "osName": "Rocky Linux",
  "osVersion": "9.1 (Blue Onyx)",
  "error": "",
  "hostKeyPending": null
}
```

### `ShellInfo`
```json
{
  "shellId": "string",
  "sessionId": "string",
  "title": "终端",
  "wsUrl": "ws://127.0.0.1:54321/ws/pty?sessionId=...&shellId=...&token=...",
  "createdAt": 1730000000000
}
```

### `SessionInfo`
```json
{
  "sessionId": "string",
  "hostId": "string",
  "hostName": "平台服务2",
  "host": "192.168.2.215",
  "port": 22,
  "username": "root",
  "status": "connecting | connected | disconnected | error",
  "error": "",
  "osName": "Rocky Linux",
  "osVersion": "9.1 (Blue Onyx)",
  "initialCwd": "/root",
  "shells": [ ...ShellInfo ],
  "wsBaseUrl": "ws://127.0.0.1:54321",
  "wsToken": "hex..."
}
```

### `SftpEntry`
```json
{
  "name": "workdir",
  "path": "/home/qizhi/workdir",
  "isDir": true,
  "isSymlink": false,
  "linkTarget": "",
  "size": 4096,
  "mode": "drwxr-xr-x",
  "permOctal": "0755",
  "modTime": 1730000000000
}
```

### `TransferProgress`
```json
{
  "transferId": "string",
  "sessionId": "string",
  "direction": "upload | download",
  "fileName": "app.jar",
  "remotePath": "/home/qizhi/workdir/app.jar",
  "localPath": "C:\\Users\\...\\app.jar",
  "bytesDone": 102400,
  "bytesPerSec": 819200,
  "bytesTotal": 1024000,
  "status": "running | done | error | cancelled",
  "error": ""
}
```

### `DiskMount`
```json
{
  "filesystem": "/dev/sda1",
  "mountPoint": "/",
  "totalBytes": 7916483719987,
  "usedBytes": 5277655813324,
  "percent": 66.6
}
```

### `MonitorSnapshot`
```json
{
  "sessionId": "string",
  "timestamp": 1730000000000,
  "ip": "192.168.2.215",
  "osName": "Rocky Linux",
  "osVersion": "9.1 (Blue Onyx)",
  "timezone": "GMT+0000 UTC",
  "uptimeSeconds": 12873600,
  "cpuTotalPercent": 28.5,
  "cpuCores": [28.3, 7.0, 33.2, 5.0],
  "memTotalBytes": 134754598912,
  "memUsedBytes": 98998992896,
  "memCachedBytes": 34037612544,
  "memFreeBytes": 1717993472,
  "swapTotalBytes": 0,
  "swapUsedBytes": 0,
  "netTxBytesPerSec": 181452,
  "netRxBytesPerSec": 1153433,
  "netTxTotalBytes": 544256,
  "netRxTotalBytes": 3460300,
  "diskTotalBytes": 7916483719987,
  "diskUsedBytes": 5277655813324,
  "disks": [ ...DiskMount ]
}
```

---

## 3. Exported `*App` Methods (Wails Bindings & `/api/<Method>` Bridge)

- `ListHosts() (HostListPayload, error)`
- `SaveGroup(group Group) (Group, error)`
- `DeleteGroup(groupId string) error`
- `SaveHost(cfg HostConfig) (HostSummary, error)`
- `GetHostForEdit(hostId string) (HostConfig, error)`
- `DeleteHost(hostId string) error`
- `DuplicateHost(hostId string) (HostSummary, error)`
- `ToggleFavorite(hostId string, favorite bool) error`
- `CopyConnectionInfo(hostId string, includeSecret bool) (string, error)`
- `SaveAppPrefs(prefs AppPrefs) error`
- `SelectPrivateKeyFile() (string, error)`
- `TestConnection(cfg HostConfig) (TestConnectResult, error)`
- `RespondHostKey(challengeId string, accept bool) error`
- `StartHostProbing(hostIds []string, includeMetrics bool) error`
- `StopHostProbing() error`
- `ProbeHostsOnce(hostIds []string, includeMetrics bool) ([]HostProbeResult, error)`
- `ConnectHost(hostId string) (SessionInfo, error)` returns when the initial PTY is ready. If OS identity discovery is still running, `ListSessions()` supplies the updated OS and initial directory when available.
- `OpenShell(sessionId string) (ShellInfo, error)`
- `CloseShell(sessionId string, shellId string) error`
- `CloseSession(sessionId string) error`
- `ListSessions() ([]SessionInfo, error)`
- `GetShellCwd(sessionId string, shellId string) (string, error)`
- `SftpList(sessionId string, path string, showHidden bool) ([]SftpEntry, error)`
- `SftpMkdir(sessionId string, path string) error`
- `SftpCreateFile(sessionId string, path string) error`
- `SftpRename(sessionId string, oldPath string, newPath string) error`
- `SftpDelete(sessionId string, path string) error`
- `SftpChmod(sessionId string, path string, modeOctal string) error`
- `SftpReadText(sessionId string, path string) (string, error)`
- `SftpWriteText(sessionId string, path string, content string) error`
- `SftpReadEditableFile(sessionId string, remotePath string, force bool) (EditableFile, error)` returns `{path, content, encoding, size, isBinary, maxSizeMB}`. A NUL in the first 8 KiB returns metadata until the caller requests a forced read. Text encodings are `utf-8` and `gbk` (GB18030).
- `SftpWriteEditableFile(sessionId string, remotePath string, content string, encoding string) error` stages edits next to the target. If the directory denies staging, it tries writing the existing regular file in place.
- `SftpUploadDialog(sessionId string, remoteDir string) ([]string, error)`
- `SftpUploadPaths(sessionId string, remoteDir string, localPaths []string) ([]string, error)`
- `SftpUploadBytes(sessionId string, remotePath string, base64Data string) (string, error)`
- `SftpDownloadDialog(sessionId string, remotePath string) (string, error)`
- `SftpCancelTransfer(transferId string) error`
- `StartMonitor(sessionId string, intervalMs int) error`
- `StopMonitor(sessionId string) error`
- `GetMonitorSnapshot(sessionId string) (MonitorSnapshot, error)`

### Wails Events / Browser SSE Events (`/events`)
- `monitor:update` -> `MonitorSnapshot`
- `sftp:progress` -> `TransferProgress`
- `host:probe` -> `HostProbeResult`
- `session:status` -> `{ sessionId, status, error }`
- `hostkey:challenge` -> `HostKeyChallenge`

---

## 4. WebSocket PTY Protocol (`ws://127.0.0.1:<port>/ws/pty`)

- Query params: `sessionId`, `shellId`, `token`.
- **Binary WebSocket frames**:
  - Byte `0` = `0x00`, Bytes `[1:]` = raw UTF-8/ANSI PTY data (Client -> Server = stdin; Server -> Client = stdout+stderr).
- **Text WebSocket frames** (JSON):
  - Client -> Server resize: `{"type":"resize","cols":120,"rows":36}`
  - Client -> Server ping: `{"type":"ping"}`
  - Server -> Client exit: `{"type":"exit","code":0,"reason":""}`
  - Server -> Client pong: `{"type":"pong"}`

---

## 5. HTTP Devserver Bridge Contract (`cmd/devserver`)

For headless/browser visual verification outside Wails:
- `POST /api/<MethodName>` accepts JSON body `{"args": [...]}` (array matching positional Go parameters in exact order) and returns `{"data": <result>}` on HTTP 200 or `{"error": "message"}` on HTTP 400/500.
- `GET /events` streams Wails events as standard SSE (`event: <name>\ndata: <json>\n\n`).
- Serves `frontend/dist` at `/` (SPA fallback) and proxies or directly exposes `/ws/pty` on `wsBaseUrl` (or same origin if proxied).
- Optional `--demo-sshd` flag starts an in-process SSH + SFTP mock-Linux server on `127.0.0.1:0`, seeds sample groups/hosts into a temp store (NOT touching `data/` when `--demo-sshd` uses `--data-dir`), and lets the user/automated browser test real SSH login, PTY command execution, SFTP browsing/editing/uploading, and live telemetry charts end-to-end.


---

## 6. v2 Architecture & Contract Additions

### 6.1 Single-Owner Desktop & Sidecar Rules

- **Storage & Locking (`data/`)**:
  - `ArcSSH.exe` holds a process-lifecycle OS lock (`LockFileEx` on `<dataDir>/.lock`) and is the **sole writer** of `<dataDir>/{vault.json,prefs.json,services.json,snippets.json,mcp-policy.json,mcp-audit.jsonl,pi-config.json,known_hosts}` and sole owner of SSH connections and DPAPI secrets.
  - Atomic config writes write to a temp file in `<dataDir>`, `Sync()`, `Close()`, then replace (`ReplaceFileW` / `MoveFileExW` on Windows, or `os.Rename` on first creation).
- **External MCP (`arcssh-mcp.exe`) & Streamable HTTP MCP**:
  - `ArcSSH.exe` starts an authenticated loopback bridge server (`127.0.0.1:0`, per-run 32-byte random Bearer token, current-user Windows DACL) and publishes `<dataDir>/mcp-bridge.json` (removed cleanly on shutdown).
  - `cmd/arcssh-mcp` (`arcssh-mcp.exe`) is a zero-Node stdio MCP JSON-RPC 2.0 adapter (`protocolVersion: "2025-03-26"`, stdout strictly protocol-only, diagnostics to stderr). It reads `ARCSSH_MCP_BRIDGE_URL` + `ARCSSH_MCP_BRIDGE_TOKEN` (when spawned by Pi) or `<ARCSSH_DATA_DIR>/mcp-bridge.json` (when spawned by Claude Code / Codex / Cursor / standalone CLI), and fails closed if the desktop app is not running.
  - Respects `ARCSSH_MCP_ALLOW_WRITES=0|false` (or any unrecognised value -> fail closed to `read` max cap).
  - Optional in-process Streamable HTTP MCP server (`127.0.0.1:<port>/mcp`) uses the same `internal/mcpcore` engine with `Bearer` token from `<dataDir>/mcp-http-token` (with rotation support) and strict loopback `Host` & `Origin` validation.
  - `cmd/devserver` bridge MUST NOT expose approval response, Pi launch, MCP policy mutation, or credential APIs to untrusted origins; it preserves loopback + Origin checks matching desktop bridge trust boundaries.

### 6.2 Extended & New Shared Data Models (JSON `camelCase`)

#### `TransferProgress` (v2 Extension)
```json
{
  "transferId": "string",
  "sessionId": "string",
  "direction": "upload | download | relay",
  "fileName": "app.jar",
  "remotePath": "/home/qizhi/workdir/app.jar",
  "localPath": "",
  "srcSessionId": "string (optional, relay only)",
  "dstSessionId": "string (optional, relay only)",
  "srcPath": "string (optional, relay only)",
  "bytesDone": 102400,
  "bytesPerSec": 819200,
  "bytesTotal": 1024000,
  "status": "running | done | error | cancelled",
  "error": ""
}
```
Desktop relay uses `dstPath` as the exact final path. The default rejects existing destinations. Explicit overwrite replaces a regular file using a staged rename. A selected top-level symlink resolves to its target and directory traversal skips nested symlinks. MCP relay retains its existing no-overwrite and no-symlink rules. Source relative tree is snapshotted via `RealPath` / `Lstat` **before** creating destination directories so same-host / cross-session overlap never recurses infinitely.

#### `ServiceListener`
```json
{ "addr": "0.0.0.0", "port": 10022 }
```

#### `DiscoveredService`
```json
{
  "pid": 12345,
  "name": "qiz-ai-gateway-2.0",
  "appType": "java | redis | dameng | mysql | postgres | nacos | nginx | node | python | meilisearch | kkfileview | docker | go | other",
  "listeners": [ { "addr": "0.0.0.0", "port": 10022 } ],
  "workDir": "/home/qizhi/workdir/platform/02-qiz-ai-gateway/2.0",
  "execPath": "/usr/lib/jvm/java-21/bin/java",
  "cmdline": "java -Xms1g -Xmx2g -DappName=qiz-ai-gateway-2.0 -Dserver.port=10022 -jar qiz-ai-gateway-starter.jar",
  "javaAppName": "qiz-ai-gateway-2.0",
  "javaJar": "qiz-ai-gateway-starter.jar",
  "javaPort": 10022,
  "javaXmx": "2g",
  "memBytes": 536870912,
  "memPercent": 3.2,
  "cpuPercent": 1.4,
  "uptimeSeconds": 86400,
  "user": "qizhi"
}
```
Note: `pid`, `workDir`, `execPath`, `javaPort`, `memBytes`, `memPercent`, `cpuPercent`, `uptimeSeconds` may be `null` when OS permissions hide `/proc/<pid>`. Passwords/tokens in `cmdline` (`--password`, `-D...password=`, `--token`, `AUTH`) are redacted.

#### `ServiceDiscovery`
```json
{
  "hostId": "string",
  "hostName": "平台服务2",
  "observedAt": 1730000000000,
  "warnings": [],
  "services": [ ...DiscoveredService ]
}
```

#### `MountedService`
```json
{
  "id": "string",
  "hostId": "string",
  "name": "qiz-ai-gateway-2.0",
  "appType": "java",
  "matchMode": "listen_port | exe_exact | cmdline_contains",
  "matchPattern": "10022",
  "backendPorts": [10022],
  "frontendPort": 8080,
  "frontendUrl": "http://192.168.2.215:8080",
  "workDir": "/home/qizhi/workdir/platform",
  "logPath": "/home/qizhi/workdir/logs/gateway.log",
  "healthUrl": "http://127.0.0.1:10022/actuator/health",
  "note": "",
  "favorite": true,
  "createdAt": 1730000000000,
  "updatedAt": 1730000000000
}
```

#### `ServiceProbeResult`
```json
{
  "serviceId": "string",
  "hostId": "string",
  "processStatus": "running | stopped | ambiguous | unknown | unreachable",
  "healthStatus": "healthy | unhealthy | none | unknown",
  "pid": 12345,
  "matchedPids": [12345],
  "activePorts": [10022],
  "memBytes": 536870912,
  "memPercent": 3.2,
  "cpuPercent": 1.4,
  "uptimeSeconds": 86400,
  "observedAt": 1730000000000,
  "error": ""
}
```
Note: `healthUrl` (strictly `http`/`https`, 5s timeout, no cross-target redirects) is dialed **through the remote host's SSH client (`ssh.Client.Dial`)** so `127.0.0.1` resolves from the remote Linux host without shell injection or desktop SSRF.

#### `Snippet`
```json
{
  "id": "string",
  "name": "string",
  "body": "string",
  "shell": "linux | powershell",
  "tags": ["Java", "JVM"],
  "createdAt": 1730000000000,
  "updatedAt": 1730000000000
}
```

#### MCP Policy, Approval & Audit Models
- `McpAccessLevel`: `"none" | "read" | "write" | "full"`
- `McpConfirmPolicy`: `"off" | "high_risk" | "confirm_full_tools"` (default `"high_risk"`)
- `McpCustomRule`: `{ "id": "string", "name": "string", "pattern": "string", "isRegex": false, "action": "require_approval | deny", "enabled": true }`
```json
// McpPolicy
{
  "version": 2,
  "defaultAccess": "read",
  "confirmPolicy": "high_risk",
  "approvalTimeoutSec": 120,
  "groupRules": { "<groupId>": "write" },
  "hostRules": { "<hostId>": "full" },
  "enabledTools": { "arcssh_exec": true },
  "customRules": [ ...McpCustomRule ],
  "httpEnabled": false,
  "httpHost": "127.0.0.1",
  "httpPort": 18930
}

// McpApprovalRequest
{
  "requestId": "string",
  "tool": "arcssh_exec",
  "callerSource": "external-mcp | http-mcp | pi-agent",
  "hostId": "string",
  "hostName": "平台服务2",
  "command": "FULL UNTRUNCATED COMMAND",
  "argumentsJson": "FULL UNTRUNCATED JSON",
  "risk": "read | write | high_risk",
  "reasons": ["包含高危删除命令 rm -rf"],
  "allowTimed": true,
  "createdAt": 1730000000000,
  "expiresAt": 1730000120000
}

// McpAuditEntry
{
  "id": "string",
  "requestId": "string",
  "timestamp": 1730000000000,
  "callerSource": "external-mcp | http-mcp | pi-agent",
  "hostId": "string",
  "hostName": "平台服务2",
  "tool": "arcssh_exec",
  "summary": "string",
  "command": "string",
  "risk": "read | write | high_risk",
  "decision": "allowed | approved | denied | timeout | policy_denied | error",
  "durationMs": 42,
  "error": ""
}

// McpStatus
{
  "bridgeRunning": true,
  "mcpBinaryPath": "E:\\work_software\\ArcSSH\\arcssh-mcp.exe",
  "dataDir": "E:\\work_software\\ArcSSH\\data",
  "httpEnabled": false,
  "httpRunning": false,
  "httpEndpoint": "http://127.0.0.1:18930/mcp",
  "httpToken": "hex...",
  "httpError": ""
}
```
Exposed MCP Tools (`internal/mcpcore`):
- `arcssh_list_hosts` (`read`)
- `arcssh_host_status` (`read`)
- `arcssh_list_services` (`read`)
- `arcssh_discover_services` (`read`)
- `arcssh_sftp_list` (`read`)
- `arcssh_sftp_read` (`read`, configured edit size limit)
- `arcssh_sftp_write` (`write`; `/etc/`, `/usr/`, `/boot/`, `/root/.ssh/`, `authorized_keys` -> `high_risk`)
- `arcssh_sftp_relay` (`read` on source host AND `write` on destination host)
- `arcssh_exec` (`read` only for strict allowlisted pure single commands with zero compound/redirection/shell-eval operators; otherwise `write` or `high_risk`)
Exposed MCP Resources: `arcssh://hosts`, `arcssh://services`.

#### Pi Agent Models
- `PiEnvItemView`: `{ "key": "OPENAI_API_KEY", "hasValue": true }`
- `PiEnvMutation`: `{ "key": "OPENAI_API_KEY", "action": "keep | set | clear", "value": "..." }`
- `PiConfigView`: `{ "cliPath": "", "model": "default", "thinkingLevel": "medium", "allowWrites": false, "env": [ ...PiEnvItemView ] }`
- `PiConfigSaveRequest`: `{ "cliPath": "", "model": "default", "thinkingLevel": "medium", "allowWrites": false, "env": [ ...PiEnvMutation ] }`
- `PiStatus`: `{ "available": true, "source": "custom | bundled | path | missing", "resolvedPath": "string", "nodePath": "string", "version": "string", "error": "" }`
- `PiModelInfo`: `{ "id": "provider/model-id", "displayName": "string", "provider": "string", "thinkingLevels": ["off", "low", "medium", "high"] }`
- `PiRunRequest`: `{ "prompt": "string", "hostIds": ["string"], "activeHostId": "string", "contextSummary": "string", "model": "string", "thinkingLevel": "string" }`
- `PiRunEvent`: `{ "runId": "string", "type": "turn_start | turn_end | thinking_delta | text_delta | tool_call_start | tool_call_end | agent_end | error", "text": "", "toolCallId": "", "toolName": "", "argsJson": "", "resultText": "", "isError": false, "inputTokens": 0, "outputTokens": 0, "error": "" }`
- `PiRunView`: `{ "runId": "string", "status": "running | completed | aborted | error", "text": "", "error": "", "startedAt": 0, "endedAt": 0 }`

### 6.3 New Exported `*App` Methods & Events (v2)

- **Relay**:
  - `SftpRelayTransfer(srcSessionId string, srcPath string, dstSessionId string, dstPath string) (string, error)`
  - `SftpRelayTransferOverwrite(srcID, srcPath, dstID, dstPath string, overwrite bool) (string, error)`
  - `GetTransfer(transferId string) (model.TransferProgress, error)`
- **Service Discovery & Monitoring**:
  - `DiscoverHostServices(hostId string) (model.ServiceDiscovery, error)`
  - `ListMountedServices(hostId string) ([]model.MountedService, error)`
  - `SaveMountedService(value model.MountedService) (model.MountedService, error)`
  - `DeleteMountedService(serviceId string) error`
  - `StartServiceProbing(serviceIds []string, intervalMs int) error`
  - `StopServiceProbing() error`
  - `ProbeServicesOnce(serviceIds []string) ([]model.ServiceProbeResult, error)`
- **Ops Snippets**:
  - `ListSnippets() ([]model.Snippet, error)`
  - `SaveSnippet(value model.Snippet) (model.Snippet, error)`
  - `DeleteSnippet(snippetId string) error`
- **MCP**:
  - `GetMcpPolicy() (model.McpPolicy, error)`
  - `SaveMcpPolicy(policy model.McpPolicy) (model.McpPolicy, error)`
  - `GetMcpStatus() (model.McpStatus, error)`
  - `RotateMcpHttpToken() (model.McpStatus, error)`
  - `ListPendingMcpApprovals() ([]model.McpApprovalRequest, error)`
  - `RespondMcpApproval(requestId string, decision string) error`
  - `ListMcpAudit(limit int) ([]model.McpAuditEntry, error)`
- **Pi Agent**:
  - `GetPiConfig() (model.PiConfigView, error)`
  - `SavePiConfig(req model.PiConfigSaveRequest) (model.PiConfigView, error)`
  - `CheckPiStatus() (model.PiStatus, error)`
  - `ListPiModels() ([]model.PiModelInfo, error)`
  - `StartPiRun(req model.PiRunRequest) (string, error)`
  - `AbortPiRun(runId string) error`
  - `GetPiRun(runId string) (model.PiRunView, error)`
- **Events**:
  - `service:probe` -> `ServiceProbeResult`
  - `mcp:approval` -> `McpApprovalRequest`
  - `mcp:approval:resolved` -> `{ requestId, decision }`
  - `pi:event` -> `PiRunEvent`
