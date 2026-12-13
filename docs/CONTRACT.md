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
1. **Security & Cross-Platform Secrets**:
   - Encrypt `auth.password`, `auth.privateKeyPem`, `auth.passphrase`, and `proxy.password` at rest via `internal/crypto`: supports both legacy Windows DPAPI (`dpapi:v1:<base64>`) and cross-platform AES-256-GCM (`gcm:v1:<base64(nonce+ciphertext)>`) backed by OS secret stores / portable `.secret.key` / Android Keystore injection.
   - `ListHosts()` returns `HostSummary` ONLY — it MUST NEVER include plaintext or encrypted secrets. Only `GetHostForEdit(id)` and `CopyConnectionInfo(id, true)` decrypt secrets on demand.
   - Never log passwords, passphrases, private keys, or WS/HTTP auth tokens; MCP tool results and audit logs are automatically scrubbed via `internal/mcpcore/redact.go` and bounded to 256 KiB.
   - WebSocket server MUST bind strictly to `127.0.0.1:0` and authenticate every `/ws/pty` upgrade via constant-time comparison (`crypto/subtle.ConstantTimeCompare`) against a 32-byte `crypto/rand` hex token generated per run.
   - Host-key verification uses TOFU stored in `<dataDir>/known_hosts`. When an unknown or mismatched host key appears, emit/return a `HostKeyChallenge` so the user explicitly confirms via `RespondHostKey(challengeId, accept)` instead of silently calling `ssh.InsecureIgnoreHostKey()`. (In-process `--demo-sshd` tests may auto-accept via `RespondHostKey`).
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
  "parentId": "",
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
  "followCwd": true,
  "monitorIntervalMs": 2000,
  "openFilesByDefault": true,
  "openMonitorByDefault": false,
  "initCommands": []
}
```

### `HostConfig` (returned only by `GetHostForEdit`, accepted by `SaveHost` & `TestConnection`)
```json
{
  "id": "string",
  "name": "生产-API-01",
  "groupId": "string",
  "host": "192.168.2.215",
  "port": 22,
  "note": "",
  "favorite": false,
  "osHint": "rocky",
  "color": "red",
  "tags": ["prod"],
  "bookmarks": ["/etc/nginx", "/var/log"],
  "readOnly": false,
  "isProduction": false,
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

### `HostSummary` (returned by `ListHosts`, `SaveHost`, `DuplicateHost`, `UpdateHostBookmarks` — NO SECRETS)
```json
{
  "id": "string",
  "name": "生产-API-01",
  "groupId": "string",
  "host": "192.168.2.215",
  "port": 22,
  "username": "ops",
  "authMethod": "password",
  "note": "",
  "favorite": false,
  "osHint": "rocky",
  "color": "red",
  "tags": ["prod"],
  "bookmarks": ["/etc/nginx"],
  "readOnly": false,
  "isProduction": false,
  "openFilesByDefault": true,
  "openMonitorByDefault": false,
  "followCwd": true,
  "monitorIntervalMs": 2000,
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
  "privacyMask": false,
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
  "terminalCursorBlink": true,
  "maxEditFileSizeMB": 5,
  "visibleColumns": ["favorite", "os", "latency", "name", "address", "metrics", "note", "actions"],
  "copyOnSelect": true,
  "rightClickAction": "menu",
  "confirmMultiLinePaste": true,
  "autoReconnect": true,
  "sftpDockMode": "left",
  "defaultDownloadDir": "",
  "showExtensions": false,
  "showSnippetBar": false,
  "sftpShowHidden": false,
  "keybindings": {}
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

### `AuthPromptQuestion` & `AuthPromptChallenge`
```json
{
  "challengeId": "string",
  "host": "192.168.2.215",
  "port": 22,
  "username": "ops",
  "title": "password | passphrase | keyboard-interactive",
  "instruction": "string",
  "questions": [
    { "prompt": "Verification code: ", "echo": false }
  ]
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

### `ProcInfo`
```json
{
  "pid": 1024,
  "user": "ops",
  "cpuPercent": 18.4,
  "memPercent": 12.1,
  "command": "java"
}
```

### `MonitorSnapshot`
```json
{
  "sessionId": "string",
  "timestamp": 1730000000000,
  "ip": "192.168.2.215",
  "osName": "Rocky Linux",
  "osVersion": "9.4 (Blue Onyx)",
  "timezone": "GMT+0000 UTC",
  "uptimeSeconds": 12873600,
  "cpuTotalPercent": 28.5,
  "cpuCores": [28.3, 7.0, 33.2, 5.0],
  "load1": 0.42,
  "load5": 0.58,
  "load15": 0.51,
  "topProcs": [ ...ProcInfo ],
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

### `QuickConnectRequest`
```json
{
  "host": "10.0.0.12",
  "port": 22,
  "username": "ops",
  "authMethod": "password | key",
  "password": "",
  "privateKeyPath": "",
  "passphrase": "",
  "saveHost": false,
  "name": "",
  "groupId": "",
  "color": "",
  "cols": 120,
  "rows": 36
}
```

### `SshConfigCandidate`
```json
{
  "alias": "prod-web-01",
  "host": "10.0.1.10",
  "port": 22,
  "username": "ops",
  "identityFile": "",
  "proxyJump": "",
  "alreadyExists": false
}
```

### `ShellCwdEvent`
```json
{
  "sessionId": "string",
  "shellId": "string",
  "cwd": "/home/ops/workspace/logs"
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
- `UpdateHostBookmarks(hostId string, bookmarks []string) (HostSummary, error)`
- `ParseOpenSSHConfig() ([]SshConfigCandidate, error)`
- `ImportOpenSSHConfigs(items []SshConfigCandidate, groupId string) ([]HostSummary, error)`
- `ExportHostsJSON(includeSecrets bool) (string, error)`
- `ImportHostsJSON(rawJSON string) (int, error)`
- `SaveAppPrefs(prefs AppPrefs) error`
- `SelectPrivateKeyFile() (string, error)`
- `ListLocalSSHKeys() ([]string, error)`
- `SaveTextFileDialog(defaultName string, content string) (string, error)`
- `ForceQuit() error`
- `TestConnection(cfg HostConfig) (TestConnectResult, error)`
- `RespondHostKey(challengeId string, accept bool) error`
- `RespondAuthPrompt(challengeId string, answers []string, accept bool) error`
- `StartHostProbing(hostIds []string, includeMetrics bool) error`
- `StopHostProbing() error` (non-blocking cancel)
- `ProbeHostsOnce(hostIds []string, includeMetrics bool) ([]HostProbeResult, error)`
- `ConnectHost(hostId string) (SessionInfo, error)` returns when the initial PTY is ready. If OS identity discovery is still running, `ListSessions()` supplies the updated OS and initial directory when available.
- `ConnectHostWithSize(hostId string, cols, rows int) (SessionInfo, error)`
- `OpenShell(sessionId string) (ShellInfo, error)`
- `OpenShellWithSize(sessionId string, cols, rows int) (ShellInfo, error)`
- `ReconnectSession(sessionId string, cols, rows int) (SessionInfo, error)` rebuilds transport & primary PTY in place while preserving `sessionId`.
- `QuickConnect(req QuickConnectRequest) (SessionInfo, error)`
- `CloseShell(sessionId string, shellId string) error`
- `CloseSession(sessionId string) error`
- `ListSessions() ([]SessionInfo, error)`
- `GetShellCwd(sessionId string, shellId string) (string, error)`
- `SftpList(sessionId string, path string, showHidden bool) ([]SftpEntry, error)` (16-worker parallel symlink resolution; skips eager resolution when symlinks > 64)
- `SftpStat(sessionId string, remotePath string) (SftpEntry, error)` (on-demand symlink target resolution)
- `SftpCompress(sessionId string, remotePaths []string, archiveName string) (string, error)` (strict POSIX single-quoted `tar -czf` with `--` option terminator)
- `SftpExtract(sessionId string, remotePath string) error` (allowlisted archive extensions extracted in place)
- `SftpMkdir(sessionId string, path string) error`
- `SftpCreateFile(sessionId string, path string) error`
- `SftpRename(sessionId string, oldPath string, newPath string) error`
- `SftpDelete(sessionId string, path string) error`
- `SftpDeletePaths(sessionId string, remotePaths []string) error`
- `SftpChmod(sessionId string, path string, modeOctal string) error`
- `SftpChmodRecursive(sessionId string, remotePath string, permOctal string, recursive bool) error`
- `SftpReadText(sessionId string, path string) (string, error)`
- `SftpWriteText(sessionId string, path string, content string) error`
- `SftpReadEditableFile(sessionId string, remotePath string, force bool) (EditableFile, error)` returns `{path, content, encoding, size, isBinary, maxSizeMB}`. A NUL in the first 8 KiB returns metadata until the caller requests a forced read. Text encodings are `utf-8` and `gbk` (GB18030).
- `SftpReadEditableFileWithEncoding(sessionId string, remotePath string, force bool, encoding string) (EditableFile, error)` explicitly decodes as `utf-8` or `gbk` (or auto-detects when `encoding == ""`).
- `SftpWriteEditableFile(sessionId string, remotePath string, content string, encoding string) error` stages edits next to the target using concurrent SFTP write pipelining (`ReadFrom`). If the directory denies staging, it tries writing the existing regular file in place.
- `SftpUploadDialog(sessionId string, remoteDir string) ([]string, error)`
- `SftpUploadPaths(sessionId string, remoteDir string, localPaths []string) ([]string, error)`
- `SftpUploadBytes(sessionId string, remotePath string, base64Data string) (string, error)`
- `SftpDownloadDialog(sessionId string, remotePath string) (string, error)`
- `SftpDownloadPaths(sessionId string, remotePaths []string, localDir string) error` (recursive files/directories; precedence: `localDir` -> `AppPrefs.DefaultDownloadDir` -> native directory picker)
- `SftpCancelTransfer(transferId string) error`
- `StartMonitor(sessionId string, intervalMs int) error`
- `SetMonitorMode(sessionId string, intervalMs int, includeProcs bool) error`
- `StopMonitor(sessionId string) error`
- `GetMonitorSnapshot(sessionId string) (MonitorSnapshot, error)`

### Wails Events / Browser SSE Events (`/events`)
- `monitor:update` -> `MonitorSnapshot`
- `sftp:progress` -> `TransferProgress`
- `host:probe` -> `HostProbeResult`
- `host:probe:batch` -> `[]HostProbeResult` (150ms coalesced probe batches)
- `shell:cwd` -> `ShellCwdEvent` (120ms debounced & deduplicated OSC 7 directory updates)
- `session:status` -> `{ sessionId, status, error }`
- `hostkey:challenge` -> `HostKeyChallenge`
- `auth:prompt` -> `AuthPromptChallenge`

---

## 4. WebSocket PTY Protocol (`ws://127.0.0.1:<port>/ws/pty`)

- Query params: `sessionId`, `shellId`, `token`.
- **Binary WebSocket frames**:
  - Byte `0` = `0x00`, Bytes `[1:]` = raw UTF-8/ANSI PTY data (Client -> Server = stdin; Server -> Client = stdout+stderr, adaptive low-latency direct flush + 6ms/64 KiB coalescing).
  - Client -> Server ACK frame: `[0x01, b3, b2, b1, b0]` (5 bytes, big-endian `uint32` consumed byte count) returning credit to the server's 512 KiB in-flight window.
- **Text WebSocket frames** (JSON):
  - Client -> Server resize: `{"type":"resize","cols":120,"rows":36}` (conflated into a single-slot async `WindowChange` goroutine so resize never blocks input/`Ctrl+C`)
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
  "tags": ["网络", "系统"],
  "pinned": false,
  "dangerous": false,
  "createdAt": 1730000000000,
  "updatedAt": 1730000000000
}
```

#### MCP Policy (v3), Approval, Access Evaluation & Audit Models
- `McpAccessLevel`: `"none" | "read" | "write" | "full"` (plus `"inherit"` on group/host overrides)
- `McpHostRule`: `{ "access": "inherit | none | read | write | full", "pathScope": "all | selected | none", "allowedPaths": ["/opt/app"] }` (unmarshals legacy v2 string levels seamlessly)
- `McpCustomRule`: `{ "id": "string", "name": "string", "pattern": "string", "isRegex": false, "action": "require_approval | deny", "enabled": true }`
```json
// McpPolicy (v3; upgrades v2 on load without widening permissions)
{
  "version": 3,
  "visibility": "all | selected",
  "allowedGroupIds": [],
  "allowedHostIds": [],
  "defaultAccess": "read",
  "callConfirmation": "high_risk | write_and_high_risk | off",
  "approvalTimeoutSec": 90,
  "defaultExecTimeoutSec": 30,
  "groupRules": { "<groupId>": "write" },
  "hostRules": {
    "<hostId>": { "access": "full", "pathScope": "selected", "allowedPaths": ["/var/log"] }
  },
  "enabledTools": { "arcssh_exec": true },
  "customRules": [ ...McpCustomRule ],
  "http": {
    "enabled": false,
    "host": "127.0.0.1",
    "port": 18930,
    "path": "/mcp",
    "allowRemote": false,
    "allowedHosts": [],
    "allowedOrigins": []
  },
  "emergencyReadOnly": false,
  "auditRetentionDays": 30,
  "auditMaxEntries": 2000,
  "generation": 1
}

// McpEffectiveHostAccess
{
  "hostId": "string",
  "visible": true,
  "effective": "none | read | write | full",
  "source": "global | group:<name> | host | hidden | readonly_guard | emergency_readonly",
  "readOnlyGuard": false,
  "isProduction": false,
  "pathScope": "all | selected | none",
  "allowedPaths": []
}

// McpApprovalRequest
{
  "requestId": "string",
  "tool": "arcssh_exec",
  "callerSource": "external-mcp | http-mcp | pi-agent",
  "clientName": "claude-code",
  "hostId": "string",
  "hostName": "prod-api-01",
  "isProduction": true,
  "command": "FULL UNTRUNCATED COMMAND",
  "argumentsJson": "FULL UNTRUNCATED JSON",
  "risk": "read | write | high_risk",
  "reasons": ["包含高危删除命令 rm -rf"],
  "allowTimed": false,
  "createdAt": 1730000000000,
  "expiresAt": 1730000090000
}

// McpAuditEntry
{
  "id": "string",
  "requestId": "string",
  "timestamp": 1730000000000,
  "callerSource": "external-mcp | http-mcp | pi-agent",
  "transport": "stdio | http | pi",
  "clientName": "claude-code",
  "clientVersion": "1.0.0",
  "approvalDecision": "auto | once | hour | denied | timeout",
  "hostId": "string",
  "hostName": "prod-api-01",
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
  "mcpBinaryPath": "<installDir>/arcssh-mcp",
  "stableBinaryPath": "~/.arcssh/bin/arcssh-mcp",
  "stableBinaryInstalled": true,
  "dataDir": "<resolvedDataDir>",
  "dataDirMode": "standard | portable | env",
  "emergencyReadOnly": false,
  "httpEnabled": false,
  "httpRunning": false,
  "httpEndpoint": "http://127.0.0.1:18930/mcp",
  "httpPath": "/mcp",
  "httpToken": "hex...",
  "httpError": ""
}
```
Exposed MCP Tools (`internal/mcpcore`, all host-targeted tools accept `hostId` or case-insensitive `hostName`; outputs are redacted and capped at 256 KiB):
- `arcssh_list_hosts` (`read`)
- `arcssh_host_status` (`read`)
- `arcssh_list_services` (`read`)
- `arcssh_discover_services` (`read`)
- `arcssh_sftp_list` (`read`, subject to per-host `pathScope`/`allowedPaths`)
- `arcssh_sftp_read` (`read`, configured edit size limit, subject to `pathScope`)
- `arcssh_sftp_tail` (`read`, trailing lines 1–1000 or bounded byte range up to 256 KiB, subject to `pathScope`)
- `arcssh_sftp_write` (`write`; `/etc/`, `/usr/`, `/boot/`, `/root/.ssh/`, `authorized_keys` -> `high_risk`, subject to `pathScope`)
- `arcssh_sftp_relay` (`read` on source host AND `write` on destination host, subject to both hosts' `pathScope`)
- `arcssh_exec_readonly` (`read` only; strictly rejects any non-allowlisted or compound/mutating command)
- `arcssh_exec` (`read` only for strict allowlisted pure single commands; otherwise `write` or `high_risk`)
- `arcssh_open_terminal` (`read`, desktop UI event `mcp:open-terminal` with optional `remoteDir`)
Exposed MCP Resources: `arcssh://hosts`, `arcssh://services` (plus `resources/templates/list`).
Standalone `cmd/arcssh-mcp` operates in online-first / offline-fallback dual mode: shares desktop session pools and interactive approval popups when desktop is running, directly reads persisted vault/policy for non-interactive authorized tools when desktop is closed (strictly fail-closed on approval/desktop-UI tools), and keeps JSON-RPC alive with actionable diagnostics if initialization fails.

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
- **App Build, Data Dir & Updates**:
  - `GetAppBuildInfo() (model.BuildInfo, error)`
  - `CheckForUpdates() (model.UpdateCheckResult, error)`
  - `OpenDataDir() error`
- **MCP**:
  - `GetMcpPolicy() (model.McpPolicy, error)`
  - `SaveMcpPolicy(policy model.McpPolicy) (model.McpPolicy, error)`
  - `GetMcpStatus() (model.McpStatus, error)`
  - `RotateMcpHttpToken() (model.McpStatus, error)`
  - `ListPendingMcpApprovals() ([]model.McpApprovalRequest, error)`
  - `RespondMcpApproval(requestId string, decision string) error`
  - `ListMcpAudit(limit int) ([]model.McpAuditEntry, error)`
  - `ClearMcpAudit() error`
  - `EvaluateMcpAccess() ([]model.McpEffectiveHostAccess, error)`
  - `SetMcpEmergencyReadOnly(enabled bool) (model.McpPolicy, error)`
  - `GetMcpDiagnostics() ([]string, error)`
  - `InstallMcpBinary() (model.McpBinaryInstallResult, error)`
  - `ListMcpClientTargets() ([]model.McpClientTarget, error)`
  - `PreviewClientMcpConfig(clientId string, transport string) (model.McpClientWritePreview, error)`
  - `ApplyClientMcpConfig(clientId string, transport string) (model.McpClientWriteResult, error)`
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
  - `mcp:open-terminal` -> `McpOpenTerminalEvent`
  - `pi:event` -> `PiRunEvent`
