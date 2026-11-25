# ArcSSH Backend-Frontend Contract (`v1`)

This document is the single source of truth shared between the Go backend (`arcssh`, Wails v2) and the Vue 3 + TypeScript frontend (`frontend/`).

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
   - Enforce a 2 MB max limit on `SftpReadText` / `SftpWriteText`.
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
  "scrollback": 5000,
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
- `ConnectHost(hostId string) (SessionInfo, error)`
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
