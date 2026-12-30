package model

import (
	"bytes"
	"encoding/json"
)

type GroupDefaults struct {
	Username       string `json:"username,omitempty"`
	Port           int    `json:"port,omitempty"`
	IdentityID     string `json:"identityId,omitempty"`
	ProxyProfileID string `json:"proxyProfileId,omitempty"`
	JumpHostID     string `json:"jumpHostId,omitempty"`
}

type Group struct {
	ID        string         `json:"id"`
	Name      string         `json:"name"`
	ParentID  string         `json:"parentId,omitempty"`
	SortOrder int            `json:"sortOrder"`
	Defaults  *GroupDefaults `json:"defaults,omitempty"`
	CreatedAt int64          `json:"createdAt"`
}

type CredentialKey struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	KeyType         string `json:"keyType"`
	PublicKey       string `json:"publicKey"`
	PrivateKeyRef   string `json:"privateKeyRef"`
	PassphraseRef   string `json:"passphraseRef,omitempty"`
	Fingerprint     string `json:"fingerprint,omitempty"`
	Note            string `json:"note,omitempty"`
	CertificateData string `json:"certificateData,omitempty"`
	IsSecurityKey   bool   `json:"isSecurityKey,omitempty"`
	CreatedAt       int64  `json:"createdAt"`
	UpdatedAt       int64  `json:"updatedAt,omitempty"`
}

type Identity struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Username    string `json:"username"`
	AuthType    string `json:"authType"`
	PasswordRef string `json:"passwordRef,omitempty"`
	KeyID       string `json:"keyId,omitempty"`
	Note        string `json:"note,omitempty"`
	CreatedAt   int64  `json:"createdAt"`
	UpdatedAt   int64  `json:"updatedAt,omitempty"`
}

type ProxyProfile struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Type        string `json:"type"`
	Host        string `json:"host,omitempty"`
	Port        int    `json:"port,omitempty"`
	Username    string `json:"username,omitempty"`
	PasswordRef string `json:"passwordRef,omitempty"`
	Command     string `json:"command,omitempty"`
	Note        string `json:"note,omitempty"`
	CreatedAt   int64  `json:"createdAt,omitempty"`
	UpdatedAt   int64  `json:"updatedAt,omitempty"`
}

type AuthConfig struct {
	Method         string   `json:"method"`
	Username       string   `json:"username"`
	Password       string   `json:"password"`
	PrivateKeyPath string   `json:"privateKeyPath"`
	PrivateKeyPem  string   `json:"privateKeyPem"`
	Passphrase     string   `json:"passphrase"`
	AuthOrder      []string `json:"authOrder"`
}

type JumpConfig struct {
	Enabled bool   `json:"enabled"`
	HostID  string `json:"hostId"`
}

type ProxyConfig struct {
	Type     string `json:"type"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username"`
	Password string `json:"password"`
}

type HostPrefs struct {
	TimeoutMs            int      `json:"timeoutMs"`
	KeepaliveMs          int      `json:"keepaliveMs"`
	KeepaliveMaxCount    int      `json:"keepaliveMaxCount"`
	TermType             string   `json:"termType"`
	Encoding             string   `json:"encoding"`
	Compression          bool     `json:"compression"`
	DefaultRemoteDir     string   `json:"defaultRemoteDir"`
	FollowCwd            bool     `json:"followCwd"`
	MonitorIntervalMs    int      `json:"monitorIntervalMs"`
	OpenFilesByDefault   bool     `json:"openFilesByDefault"`
	OpenMonitorByDefault bool     `json:"openMonitorByDefault"`
	InitCommands         []string `json:"initCommands"`
}

type AutoFillRule struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Pattern   string `json:"pattern"`
	SecretRef string `json:"secretRef,omitempty"`
	Kind      string `json:"kind,omitempty"`
}

type HostConfig struct {
	ID                     string         `json:"id"`
	Name                   string         `json:"name"`
	GroupID                string         `json:"groupId"`
	Host                   string         `json:"host"`
	Port                   int            `json:"port"`
	Note                   string         `json:"note"`
	Favorite               bool           `json:"favorite"`
	OSHint                 string         `json:"osHint"`
	Color                  string         `json:"color,omitempty"`
	Tags                   []string       `json:"tags,omitempty"`
	Bookmarks              []string       `json:"bookmarks,omitempty"`
	ReadOnly               bool           `json:"readOnly,omitempty"`
	IsProduction           bool           `json:"isProduction,omitempty"`
	CredentialKeyID        string         `json:"credentialKeyId,omitempty"`
	IdentityID             string         `json:"identityId,omitempty"`
	ProxyProfileID         string         `json:"proxyProfileId,omitempty"`
	TerminalThemeID        string         `json:"terminalThemeId,omitempty"`
	SudoSftp               bool           `json:"sudoSftp,omitempty"`
	RemoteFilenameEncoding string         `json:"remoteFilenameEncoding,omitempty"`
	UseSSHAgent            bool           `json:"useSshAgent,omitempty"`
	ForwardAgent           bool           `json:"forwardAgent,omitempty"`
	ProxyCommand           string         `json:"proxyCommand,omitempty"`
	IdentitiesOnly         bool           `json:"identitiesOnly,omitempty"`
	CertificatePath        string         `json:"certificatePath,omitempty"`
	CertificateData        string         `json:"certificateData,omitempty"`
	AlgorithmPolicy        string         `json:"algorithmPolicy,omitempty"` // "" | "default" | "compatible" | "custom"
	CustomKex              []string       `json:"customKex,omitempty"`
	CustomCiphers          []string       `json:"customCiphers,omitempty"`
	CustomMACs             []string       `json:"customMacs,omitempty"`
	CustomHostKeys         []string       `json:"customHostKeys,omitempty"`
	TOTPSecret             string         `json:"totpSecret,omitempty"` // 密文存储；HostSummary 仅暴露 HasTOTP
	InteractiveOnly        bool           `json:"interactiveOnly,omitempty"`
	UseSystemProxy         bool           `json:"useSystemProxy,omitempty"`
	ProxyBypass            string         `json:"proxyBypass,omitempty"`
	X11Forwarding          bool           `json:"x11Forwarding,omitempty"`
	SeparateFileConn       bool           `json:"separateFileConn,omitempty"`
	AutoFillEnabled        bool           `json:"autoFillEnabled,omitempty"`
	AutoFillRules          []AutoFillRule `json:"autoFillRules,omitempty"`
	Auth                   AuthConfig     `json:"auth"`
	Jump                   JumpConfig     `json:"jump"`
	Proxy                  ProxyConfig    `json:"proxy"`
	Prefs                  HostPrefs      `json:"prefs"`
	UseCount               int            `json:"useCount"`
	LastConnectedAt        int64          `json:"lastConnectedAt"`
	CreatedAt              int64          `json:"createdAt"`
	UpdatedAt              int64          `json:"updatedAt"`
}

type HostSummary struct {
	ID                     string         `json:"id"`
	Name                   string         `json:"name"`
	GroupID                string         `json:"groupId"`
	Host                   string         `json:"host"`
	Port                   int            `json:"port"`
	Username               string         `json:"username"`
	AuthMethod             string         `json:"authMethod"`
	Note                   string         `json:"note"`
	Favorite               bool           `json:"favorite"`
	OSHint                 string         `json:"osHint"`
	Color                  string         `json:"color,omitempty"`
	Tags                   []string       `json:"tags,omitempty"`
	Bookmarks              []string       `json:"bookmarks,omitempty"`
	ReadOnly               bool           `json:"readOnly,omitempty"`
	IsProduction           bool           `json:"isProduction,omitempty"`
	CredentialKeyID        string         `json:"credentialKeyId,omitempty"`
	IdentityID             string         `json:"identityId,omitempty"`
	ProxyProfileID         string         `json:"proxyProfileId,omitempty"`
	TerminalThemeID        string         `json:"terminalThemeId,omitempty"`
	SudoSftp               bool           `json:"sudoSftp,omitempty"`
	RemoteFilenameEncoding string         `json:"remoteFilenameEncoding,omitempty"`
	UseSSHAgent            bool           `json:"useSshAgent,omitempty"`
	ForwardAgent           bool           `json:"forwardAgent,omitempty"`
	ProxyCommand           string         `json:"proxyCommand,omitempty"`
	IdentitiesOnly         bool           `json:"identitiesOnly,omitempty"`
	CertificatePath        string         `json:"certificatePath,omitempty"`
	CertificateData        string         `json:"certificateData,omitempty"`
	AlgorithmPolicy        string         `json:"algorithmPolicy,omitempty"`
	CustomKex              []string       `json:"customKex,omitempty"`
	CustomCiphers          []string       `json:"customCiphers,omitempty"`
	CustomMACs             []string       `json:"customMacs,omitempty"`
	CustomHostKeys         []string       `json:"customHostKeys,omitempty"`
	HasTOTP                bool           `json:"hasTotp,omitempty"`
	InteractiveOnly        bool           `json:"interactiveOnly,omitempty"`
	UseSystemProxy         bool           `json:"useSystemProxy,omitempty"`
	ProxyBypass            string         `json:"proxyBypass,omitempty"`
	X11Forwarding          bool           `json:"x11Forwarding,omitempty"`
	SeparateFileConn       bool           `json:"separateFileConn,omitempty"`
	AutoFillEnabled        bool           `json:"autoFillEnabled,omitempty"`
	AutoFillRules          []AutoFillRule `json:"autoFillRules,omitempty"`
	OpenFilesByDefault     bool           `json:"openFilesByDefault"`
	OpenMonitorByDefault   bool           `json:"openMonitorByDefault"`
	FollowCwd              bool           `json:"followCwd"`
	MonitorIntervalMs      int            `json:"monitorIntervalMs"`
	Encoding               string         `json:"encoding,omitempty"`
	JumpEnabled            bool           `json:"jumpEnabled"`
	ProxyType              string         `json:"proxyType"`
	HasPassword            bool           `json:"hasPassword"`
	HasPrivateKey          bool           `json:"hasPrivateKey"`
	UseCount               int            `json:"useCount"`
	LastConnectedAt        int64          `json:"lastConnectedAt"`
	CreatedAt              int64          `json:"createdAt"`
	UpdatedAt              int64          `json:"updatedAt"`
}

type GlobalBookmark struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Path   string `json:"path"`
	HostID string `json:"hostId,omitempty"`
}

type TerminalHighlightRule struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Pattern string `json:"pattern"`
	Color   string `json:"color"`
	Enabled bool   `json:"enabled"`
	Builtin bool   `json:"builtin,omitempty"`
}

type CustomTerminalTheme struct {
	ID                  string `json:"id"`
	Name                string `json:"name"`
	Mode                string `json:"mode,omitempty"`
	Foreground          string `json:"foreground"`
	Background          string `json:"background"`
	Cursor              string `json:"cursor"`
	CursorAccent        string `json:"cursorAccent,omitempty"`
	SelectionBackground string `json:"selectionBackground"`
	Black               string `json:"black"`
	Red                 string `json:"red"`
	Green               string `json:"green"`
	Yellow              string `json:"yellow"`
	Blue                string `json:"blue"`
	Magenta             string `json:"magenta"`
	Cyan                string `json:"cyan"`
	White               string `json:"white"`
	BrightBlack         string `json:"brightBlack"`
	BrightRed           string `json:"brightRed"`
	BrightGreen         string `json:"brightGreen"`
	BrightYellow        string `json:"brightYellow"`
	BrightBlue          string `json:"brightBlue"`
	BrightMagenta       string `json:"brightMagenta"`
	BrightCyan          string `json:"brightCyan"`
	BrightWhite         string `json:"brightWhite"`
}

type AppPrefs struct {
	Language                     string                  `json:"language,omitempty"`
	ThemeMode                    string                  `json:"themeMode,omitempty"`
	DarkTheme                    string                  `json:"darkTheme,omitempty"`
	LightTheme                   string                  `json:"lightTheme,omitempty"`
	EyeCareTheme                 string                  `json:"eyeCareTheme,omitempty"`
	TerminalThemeID              string                  `json:"terminalThemeId,omitempty"`
	HostViewMode                 string                  `json:"hostViewMode,omitempty"`
	CustomTerminalThemes         []CustomTerminalTheme   `json:"customTerminalThemes,omitempty"`
	GlobalHotkey                 string                  `json:"globalHotkey,omitempty"`
	ExplorerContextMenu          bool                    `json:"explorerContextMenu,omitempty"`
	SessionLogEnabled            bool                    `json:"sessionLogEnabled,omitempty"`
	SessionLogMaxMB              int                     `json:"sessionLogMaxMB,omitempty"`
	SessionLogRetentionDays      int                     `json:"sessionLogRetentionDays,omitempty"`
	PackedTransferEnabled        bool                    `json:"packedTransferEnabled,omitempty"`
	SftpDefaultConflict          string                  `json:"sftpDefaultConflict,omitempty"`
	BridgeReadOnly               bool                    `json:"bridgeReadOnly,omitempty"`
	McpPseudonymize              bool                    `json:"mcpPseudonymize,omitempty"`
	VerticalTabs                 bool                    `json:"verticalTabs,omitempty"`
	VerticalTabsAutoHide         bool                    `json:"verticalTabsAutoHide,omitempty"`
	VerticalTabsGroupByHost      bool                    `json:"verticalTabsGroupByHost,omitempty"`
	InputCompatGuard             bool                    `json:"inputCompatGuard,omitempty"`
	ShellIntegrationEnabled      bool                    `json:"shellIntegrationEnabled,omitempty"`
	AutoCheckUpdates             bool                    `json:"autoCheckUpdates,omitempty"`
	Theme                        string                  `json:"theme"`
	AccentColor                  string                  `json:"accentColor"`
	UIFontFamily                 string                  `json:"uiFontFamily"`
	UIFontSize                   int                     `json:"uiFontSize"`
	UIDensity                    string                  `json:"uiDensity"`
	TerminalLineHeight           float64                 `json:"terminalLineHeight"`
	TerminalCursorStyle          string                  `json:"terminalCursorStyle"`
	TerminalCursorBlink          bool                    `json:"terminalCursorBlink"`
	TerminalFontWeight           string                  `json:"terminalFontWeight"`
	TerminalFontWeightBold       string                  `json:"terminalFontWeightBold"`
	TerminalLetterSpacing        int                     `json:"terminalLetterSpacing"`
	TerminalInlineGhost          bool                    `json:"terminalInlineGhost"`
	MaxEditFileSizeMB            int                     `json:"maxEditFileSizeMB"`
	PrivacyMask                  bool                    `json:"privacyMask"`
	ShowHostMetrics              bool                    `json:"showHostMetrics"`
	SidebarCollapsed             bool                    `json:"sidebarCollapsed"`
	CloseToTray                  bool                    `json:"closeToTray"`
	FontFamily                   string                  `json:"fontFamily"`
	FontSize                     int                     `json:"fontSize"`
	Scrollback                   int                     `json:"scrollback"`
	VisibleColumns               []string                `json:"visibleColumns"`
	CopyOnSelect                 bool                    `json:"copyOnSelect"`
	RightClickAction             string                  `json:"rightClickAction"`
	ConfirmMultiLinePaste        bool                    `json:"confirmMultiLinePaste"`
	AutoReconnect                bool                    `json:"autoReconnect"`
	SftpDockMode                 string                  `json:"sftpDockMode"`
	SftpSidebarWidth             int                     `json:"sftpSidebarWidth"`
	VaultSidebarWidth            int                     `json:"vaultSidebarWidth"`
	SftpBottomHeight             int                     `json:"sftpBottomHeight"`
	MonitorSidebarWidth          int                     `json:"monitorSidebarWidth"`
	AiDrawerWidth                int                     `json:"aiDrawerWidth"`
	FocusSidebarWidth            int                     `json:"focusSidebarWidth"`
	EditorRightWidth             int                     `json:"editorRightWidth"`
	EditorBottomTerminalHeight   int                     `json:"editorBottomTerminalHeight"`
	TerminalMinHeight            int                     `json:"terminalMinHeight"`
	DefaultDownloadDir           string                  `json:"defaultDownloadDir"`
	ShowExtensions               bool                    `json:"showExtensions"`
	ShowSnippetBar               bool                    `json:"showSnippetBar"`
	SftpShowHidden               bool                    `json:"sftpShowHidden"`
	EditorOpenMode               string                  `json:"editorOpenMode"`
	EditorSplitLayout            string                  `json:"editorSplitLayout"`
	EditorWordWrap               bool                    `json:"editorWordWrap"`
	EditorTabSize                int                     `json:"editorTabSize"`
	EditorFontSize               int                     `json:"editorFontSize"`
	EditorBackupBeforeSave       bool                    `json:"editorBackupBeforeSave"`
	DefaultHostTimeoutMs         int                     `json:"defaultHostTimeoutMs"`
	DefaultHostKeepaliveMs       int                     `json:"defaultHostKeepaliveMs"`
	DefaultHostKeepaliveMaxCount int                     `json:"defaultHostKeepaliveMaxCount"`
	DefaultHostTermType          string                  `json:"defaultHostTermType"`
	DefaultHostEncoding          string                  `json:"defaultHostEncoding"`
	DefaultHostCompression       bool                    `json:"defaultHostCompression"`
	DefaultHostFollowCwd         bool                    `json:"defaultHostFollowCwd"`
	DefaultHostOpenFiles         bool                    `json:"defaultHostOpenFiles"`
	DefaultHostOpenMonitor       bool                    `json:"defaultHostOpenMonitor"`
	Keybindings                  map[string]string       `json:"keybindings,omitempty"`
	Bookmarks                    []GlobalBookmark        `json:"bookmarks"`
	TerminalHighlightEnabled     bool                    `json:"terminalHighlightEnabled"`
	TerminalHighlightRules       []TerminalHighlightRule `json:"terminalHighlightRules"`
}

type HostListPayload struct {
	Groups []Group       `json:"groups"`
	Hosts  []HostSummary `json:"hosts"`
	Prefs  AppPrefs      `json:"prefs"`
}

type HostMetricsSummary struct {
	CPUCores         int     `json:"cpuCores"`
	CPUPercent       float64 `json:"cpuPercent"`
	MemTotalBytes    uint64  `json:"memTotalBytes"`
	MemPercent       float64 `json:"memPercent"`
	NetRxBytesPerSec float64 `json:"netRxBytesPerSec"`
	NetTxBytesPerSec float64 `json:"netTxBytesPerSec"`
	DiskTotalBytes   uint64  `json:"diskTotalBytes"`
	DiskPercent      float64 `json:"diskPercent"`
}

type HostProbeResult struct {
	HostID    string              `json:"hostId"`
	Reachable bool                `json:"reachable"`
	LatencyMs int64               `json:"latencyMs"`
	OSName    string              `json:"osName"`
	Error     string              `json:"error"`
	Metrics   *HostMetricsSummary `json:"metrics"`
}

type HostKeyChallenge struct {
	ChallengeID         string `json:"challengeId"`
	Host                string `json:"host"`
	Port                int    `json:"port"`
	KeyType             string `json:"keyType"`
	Fingerprint         string `json:"fingerprint"`
	Status              string `json:"status"`
	PreviousFingerprint string `json:"previousFingerprint"`
}

type AuthPromptQuestion struct {
	Prompt string `json:"prompt"`
	Echo   bool   `json:"echo"`
}

type AuthPromptChallenge struct {
	ChallengeID string               `json:"challengeId"`
	Host        string               `json:"host"`
	Port        int                  `json:"port"`
	Username    string               `json:"username"`
	Title       string               `json:"title"`
	Instruction string               `json:"instruction"`
	Questions   []AuthPromptQuestion `json:"questions"`
}

type TestConnectResult struct {
	OK             bool              `json:"ok"`
	LatencyMs      int64             `json:"latencyMs"`
	OSName         string            `json:"osName"`
	OSVersion      string            `json:"osVersion"`
	Error          string            `json:"error"`
	HostKeyPending *HostKeyChallenge `json:"hostKeyPending"`
}

type ShellInfo struct {
	ShellID   string `json:"shellId"`
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
	WSUrl     string `json:"wsUrl"`
	Cwd       string `json:"cwd,omitempty"`
	CreatedAt int64  `json:"createdAt"`
}

type SessionInfo struct {
	SessionID  string      `json:"sessionId"`
	HostID     string      `json:"hostId"`
	HostName   string      `json:"hostName"`
	Host       string      `json:"host"`
	Port       int         `json:"port"`
	Username   string      `json:"username"`
	Status     string      `json:"status"`
	Error      string      `json:"error"`
	OSName     string      `json:"osName"`
	OSVersion  string      `json:"osVersion"`
	InitialCwd string      `json:"initialCwd"`
	Encoding   string      `json:"encoding,omitempty"`
	IsLocal    bool        `json:"isLocal,omitempty"`
	LocalShell string      `json:"localShell,omitempty"`
	Shells     []ShellInfo `json:"shells"`
	WSBaseURL  string      `json:"wsBaseUrl"`
	WSToken    string      `json:"wsToken"`
}

type SessionStatus struct {
	SessionID string `json:"sessionId"`
	Status    string `json:"status"`
	Error     string `json:"error"`
}

type SftpEntry struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	RawPath    string `json:"rawPath,omitempty"` // 服务端原始字节寻址主键，为空回退 Path
	IsDir      bool   `json:"isDir"`
	IsSymlink  bool   `json:"isSymlink"`
	LinkTarget string `json:"linkTarget"`
	Size       int64  `json:"size"`
	Mode       string `json:"mode"`
	PermOctal  string `json:"permOctal"`
	ModTime    int64  `json:"modTime"`
}

type ServiceListener struct {
	Addr string `json:"addr"`
	Port int    `json:"port"`
}

type DiscoveredService struct {
	PID           *int              `json:"pid"`
	Name          string            `json:"name"`
	AppType       string            `json:"appType"`
	Listeners     []ServiceListener `json:"listeners"`
	WorkDir       *string           `json:"workDir"`
	ExecPath      *string           `json:"execPath"`
	Cmdline       string            `json:"cmdline"`
	JavaAppName   string            `json:"javaAppName"`
	JavaJar       string            `json:"javaJar"`
	JavaPort      *int              `json:"javaPort"`
	JavaXmx       string            `json:"javaXmx"`
	MemBytes      *int64            `json:"memBytes"`
	MemPercent    *float64          `json:"memPercent"`
	CPUPercent    *float64          `json:"cpuPercent"`
	UptimeSeconds *float64          `json:"uptimeSeconds"`
	User          string            `json:"user"`
}

type ServiceDiscovery struct {
	HostID     string              `json:"hostId"`
	HostName   string              `json:"hostName"`
	ObservedAt int64               `json:"observedAt"`
	Warnings   []string            `json:"warnings"`
	Services   []DiscoveredService `json:"services"`
}

type MountedService struct {
	ID           string `json:"id"`
	HostID       string `json:"hostId"`
	Name         string `json:"name"`
	AppType      string `json:"appType"`
	MatchMode    string `json:"matchMode"`
	MatchPattern string `json:"matchPattern"`
	BackendPorts []int  `json:"backendPorts"`
	FrontendPort int    `json:"frontendPort"`
	FrontendURL  string `json:"frontendUrl"`
	WorkDir      string `json:"workDir"`
	LogPath      string `json:"logPath"`
	HealthURL    string `json:"healthUrl"`
	Note         string `json:"note"`
	Favorite     bool   `json:"favorite"`
	CreatedAt    int64  `json:"createdAt"`
	UpdatedAt    int64  `json:"updatedAt"`
}

type ServiceProbeResult struct {
	ServiceID     string   `json:"serviceId"`
	HostID        string   `json:"hostId"`
	ProcessStatus string   `json:"processStatus"`
	HealthStatus  string   `json:"healthStatus"`
	PID           *int     `json:"pid"`
	MatchedPids   []int    `json:"matchedPids"`
	ActivePorts   []int    `json:"activePorts"`
	MemBytes      *int64   `json:"memBytes"`
	MemPercent    *float64 `json:"memPercent"`
	CPUPercent    *float64 `json:"cpuPercent"`
	UptimeSeconds *float64 `json:"uptimeSeconds"`
	ObservedAt    int64    `json:"observedAt"`
	Error         string   `json:"error"`
}

type Snippet struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Body        string   `json:"body"`
	Shell       string   `json:"shell"`
	Tags        []string `json:"tags"`
	Folder      string   `json:"folder,omitempty"`
	Shortkey    string   `json:"shortkey,omitempty"`
	LineDelayMs int      `json:"lineDelayMs,omitempty"`
	Pinned      bool     `json:"pinned,omitempty"`
	Dangerous   bool     `json:"dangerous,omitempty"`
	CreatedAt   int64    `json:"createdAt"`
	UpdatedAt   int64    `json:"updatedAt"`
}

const MaxEditFileSizeMB = 100

// EditRequestBytes allows for JSON escaping plus the surrounding RPC envelope.
func EditRequestBytes(maxMB int) int { return (6 * maxMB << 20) + (64 << 10) }

type EditableFile struct {
	Path      string `json:"path"`
	Content   string `json:"content"`
	Encoding  string `json:"encoding"`
	Size      int64  `json:"size"`
	IsBinary  bool   `json:"isBinary"`
	MaxSizeMB int    `json:"maxSizeMB"`
	ModTime   int64  `json:"modTime,omitempty"`
	Mode      string `json:"mode,omitempty"`
	PermOctal string `json:"permOctal,omitempty"`
}

type SftpSaveResult struct {
	Saved     bool   `json:"saved"`
	Conflict  bool   `json:"conflict"`
	ModTime   int64  `json:"modTime"`
	Size      int64  `json:"size"`
	Mode      string `json:"mode"`
	PermOctal string `json:"permOctal"`
}

type TransferProgress struct {
	BytesPerSec   int64  `json:"bytesPerSec"`
	SrcSessionID  string `json:"srcSessionId,omitempty"`
	DstSessionID  string `json:"dstSessionId,omitempty"`
	SrcPath       string `json:"srcPath,omitempty"`
	TransferID    string `json:"transferId"`
	SessionID     string `json:"sessionId"`
	Direction     string `json:"direction"`
	FileName      string `json:"fileName"`
	RemotePath    string `json:"remotePath"`
	LocalPath     string `json:"localPath"`
	BytesDone     int64  `json:"bytesDone"`
	BytesTotal    int64  `json:"bytesTotal"`
	Status        string `json:"status"`
	Error         string `json:"error"`
	StartedAt     int64  `json:"startedAt,omitempty"`
	UpdatedAt     int64  `json:"updatedAt,omitempty"`
	Paused        bool   `json:"paused,omitempty"`
	Resumable     bool   `json:"resumable,omitempty"`
	ParentID      string `json:"parentId,omitempty"`
	ChildrenCount int    `json:"childrenCount,omitempty"`
	EtaSec        int64  `json:"etaSec,omitempty"`
}

type LocalFsEntry struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	IsDir      bool   `json:"isDir"`
	IsSymlink  bool   `json:"isSymlink,omitempty"`
	LinkTarget string `json:"linkTarget,omitempty"`
	Size       int64  `json:"size"`
	Mode       string `json:"mode,omitempty"`
	ModTime    int64  `json:"modTime"`
	IsHidden   bool   `json:"isHidden,omitempty"`
}

type SftpConflictItem struct {
	TransferID string `json:"transferId"`
	Direction  string `json:"direction"`
	SrcPath    string `json:"srcPath"`
	DstPath    string `json:"dstPath"`
	IsDir      bool   `json:"isDir"`
	SrcSize    int64  `json:"srcSize"`
	DstSize    int64  `json:"dstSize"`
	DstMtime   int64  `json:"dstMtime"`
}

type TransferRecord struct {
	TransferID    string `json:"transferId"`
	SessionID     string `json:"sessionId"`
	HostID        string `json:"hostId,omitempty"`
	HostName      string `json:"hostName,omitempty"`
	Direction     string `json:"direction"`
	FileName      string `json:"fileName"`
	RemotePath    string `json:"remotePath"`
	LocalPath     string `json:"localPath"`
	SrcSessionID  string `json:"srcSessionId,omitempty"`
	DstSessionID  string `json:"dstSessionId,omitempty"`
	SrcPath       string `json:"srcPath,omitempty"`
	BytesDone     int64  `json:"bytesDone"`
	BytesTotal    int64  `json:"bytesTotal"`
	BytesPerSec   int64  `json:"bytesPerSec,omitempty"`
	Status        string `json:"status"`
	Error         string `json:"error,omitempty"`
	StartedAt     int64  `json:"startedAt,omitempty"`
	UpdatedAt     int64  `json:"updatedAt,omitempty"`
	Paused        bool   `json:"paused,omitempty"`
	Resumable     bool   `json:"resumable,omitempty"`
	ParentID      string `json:"parentId,omitempty"`
	ChildrenCount int    `json:"childrenCount,omitempty"`
	EtaSec        int64  `json:"etaSec,omitempty"`
}

type DiskMount struct {
	Filesystem string  `json:"filesystem"`
	MountPoint string  `json:"mountPoint"`
	TotalBytes uint64  `json:"totalBytes"`
	UsedBytes  uint64  `json:"usedBytes"`
	Percent    float64 `json:"percent"`
}

type ProcInfo struct {
	PID        int     `json:"pid"`
	User       string  `json:"user"`
	CPUPercent float64 `json:"cpuPercent"`
	MemPercent float64 `json:"memPercent"`
	Command    string  `json:"command"`
}

type GpuMetric struct {
	Name       string  `json:"name"`
	UtilPct    float64 `json:"utilPct"`
	MemUsedMB  float64 `json:"memUsedMB"`
	MemTotalMB float64 `json:"memTotalMB"`
	TempC      float64 `json:"tempC"`
	Vendor     string  `json:"vendor"`
}

type MonitorSnapshot struct {
	SessionID                string      `json:"sessionId"`
	Timestamp                int64       `json:"timestamp"`
	IP                       string      `json:"ip"`
	OSName                   string      `json:"osName"`
	OSVersion                string      `json:"osVersion"`
	Timezone                 string      `json:"timezone"`
	UptimeSeconds            float64     `json:"uptimeSeconds"`
	CPUTotalPercent          float64     `json:"cpuTotalPercent"`
	CPUCores                 []float64   `json:"cpuCores"`
	CPUUnavailable           bool        `json:"cpuUnavailable,omitempty"`
	UnavailableCores         []int       `json:"unavailableCores,omitempty"`
	LoadUnavailable          bool        `json:"loadUnavailable,omitempty"`
	Load1                    float64     `json:"load1"`
	Load5                    float64     `json:"load5"`
	Load15                   float64     `json:"load15"`
	TopProcs                 []ProcInfo  `json:"topProcs,omitempty"`
	MemTotalBytes            uint64      `json:"memTotalBytes"`
	MemUsedBytes             uint64      `json:"memUsedBytes"`
	MemCachedBytes           uint64      `json:"memCachedBytes"`
	MemFreeBytes             uint64      `json:"memFreeBytes"`
	SwapTotalBytes           uint64      `json:"swapTotalBytes"`
	SwapUsedBytes            uint64      `json:"swapUsedBytes"`
	NetTxBytesPerSec         float64     `json:"netTxBytesPerSec"`
	NetRxBytesPerSec         float64     `json:"netRxBytesPerSec"`
	NetTxTotalBytes          uint64      `json:"netTxTotalBytes"`
	NetRxTotalBytes          uint64      `json:"netRxTotalBytes"`
	NetTxUnavailable         bool        `json:"netTxUnavailable,omitempty"`
	NetRxUnavailable         bool        `json:"netRxUnavailable,omitempty"`
	NetworkTotalsUnavailable bool        `json:"networkTotalsUnavailable,omitempty"`
	NetworkInterface         string      `json:"networkInterface,omitempty"`
	DiskTotalBytes           uint64      `json:"diskTotalBytes"`
	DiskUsedBytes            uint64      `json:"diskUsedBytes"`
	DiskReadBps              float64     `json:"diskReadBps,omitempty"`
	DiskWriteBps             float64     `json:"diskWriteBps,omitempty"`
	Disks                    []DiskMount `json:"disks"`
	Gpus                     []GpuMetric `json:"gpus,omitempty"`
}

type QuickConnectRequest struct {
	Host           string `json:"host"`
	Port           int    `json:"port"`
	Username       string `json:"username"`
	AuthMethod     string `json:"authMethod"`
	Password       string `json:"password,omitempty"`
	PrivateKeyPath string `json:"privateKeyPath,omitempty"`
	Passphrase     string `json:"passphrase,omitempty"`
	SaveHost       bool   `json:"saveHost"`
	Name           string `json:"name,omitempty"`
	GroupID        string `json:"groupId,omitempty"`
	Color          string `json:"color,omitempty"`
	Cols           int    `json:"cols,omitempty"`
	Rows           int    `json:"rows,omitempty"`
}

type SshConfigCandidate struct {
	Alias         string `json:"alias"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	Username      string `json:"username"`
	IdentityFile  string `json:"identityFile,omitempty"`
	ProxyJump     string `json:"proxyJump,omitempty"`
	AlreadyExists bool   `json:"alreadyExists"`
}

type ShellCwdEvent struct {
	SessionID string `json:"sessionId"`
	ShellID   string `json:"shellId"`
	Cwd       string `json:"cwd"`
}

type McpAccessLevel string
type McpConfirmPolicy string

type McpCustomRule struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Pattern string `json:"pattern"`
	IsRegex bool   `json:"isRegex"`
	Action  string `json:"action"`
	Enabled bool   `json:"enabled"`
}

type McpHostRule struct {
	Access       McpAccessLevel `json:"access"`
	PathScope    string         `json:"pathScope,omitempty"`
	AllowedPaths []string       `json:"allowedPaths,omitempty"`
}

// UnmarshalJSON accepts both v3 object rules and v2 string access levels ("read"|"write"|"full"|"none").
func (r *McpHostRule) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) > 0 && trimmed[0] == '"' {
		var level McpAccessLevel
		if err := json.Unmarshal(trimmed, &level); err != nil {
			return err
		}
		*r = McpHostRule{Access: level, PathScope: "all"}
		return nil
	}
	type alias McpHostRule
	var decoded alias
	if err := json.Unmarshal(trimmed, &decoded); err != nil {
		return err
	}
	*r = McpHostRule(decoded)
	return nil
}

type McpHTTPConfig struct {
	Enabled        bool     `json:"enabled"`
	Host           string   `json:"host"`
	Port           int      `json:"port"`
	Path           string   `json:"path,omitempty"`
	AllowRemote    bool     `json:"allowRemote,omitempty"`
	AllowedHosts   []string `json:"allowedHosts,omitempty"`
	AllowedOrigins []string `json:"allowedOrigins,omitempty"`
}

type McpPolicy struct {
	Version               int                       `json:"version"`
	Visibility            string                    `json:"visibility"`
	AllowedGroupIDs       []string                  `json:"allowedGroupIds,omitempty"`
	AllowedHostIDs        []string                  `json:"allowedHostIds,omitempty"`
	DefaultAccess         McpAccessLevel            `json:"defaultAccess"`
	CallConfirmation      string                    `json:"callConfirmation"`
	ConfirmPolicy         McpConfirmPolicy          `json:"confirmPolicy,omitempty"`
	ApprovalTimeoutSec    int                       `json:"approvalTimeoutSec"`
	DefaultExecTimeoutSec int                       `json:"defaultExecTimeoutSec"`
	GroupRules            map[string]McpAccessLevel `json:"groupRules,omitempty"`
	HostRules             map[string]McpHostRule    `json:"hostRules,omitempty"`
	EnabledTools          map[string]bool           `json:"enabledTools,omitempty"`
	CustomRules           []McpCustomRule           `json:"customRules,omitempty"`
	HTTP                  McpHTTPConfig             `json:"http"`
	HTTPEnabled           bool                      `json:"httpEnabled,omitempty"`
	HTTPHost              string                    `json:"httpHost,omitempty"`
	HTTPPort              int                       `json:"httpPort,omitempty"`
	EmergencyReadOnly     bool                      `json:"emergencyReadOnly,omitempty"`
	AuditRetentionDays    int                       `json:"auditRetentionDays,omitempty"`
	AuditMaxEntries       int                       `json:"auditMaxEntries,omitempty"`
	Generation            int64                     `json:"generation,omitempty"`
}

type McpEffectiveHostAccess struct {
	HostID        string         `json:"hostId"`
	Visible       bool           `json:"visible"`
	Effective     McpAccessLevel `json:"effective"`
	Source        string         `json:"source"`
	ReadOnlyGuard bool           `json:"readOnlyGuard"`
	IsProduction  bool           `json:"isProduction"`
	PathScope     string         `json:"pathScope"`
	AllowedPaths  []string       `json:"allowedPaths,omitempty"`
}

type McpClassification struct {
	Required           McpAccessLevel `json:"required"`
	Risk               string         `json:"risk"`
	RiskLevel          string         `json:"riskLevel,omitempty"`
	Reasons            []string       `json:"reasons"`
	Force              bool           `json:"force,omitempty"`
	Irreversible       bool           `json:"irreversible,omitempty"`
	Deny               string         `json:"deny,omitempty"`
	SaferSuggestion    string         `json:"saferSuggestion,omitempty"`
	RequireConfirmWord string         `json:"requireConfirmWord,omitempty"`
}

type McpApprovalRequest struct {
	RequestID          string   `json:"requestId"`
	Tool               string   `json:"tool"`
	CallerSource       string   `json:"callerSource"`
	ClientName         string   `json:"clientName,omitempty"`
	HostID             string   `json:"hostId"`
	HostName           string   `json:"hostName"`
	IsProduction       bool     `json:"isProduction,omitempty"`
	Command            string   `json:"command"`
	ArgumentsJSON      string   `json:"argumentsJson"`
	Risk               string   `json:"risk"`
	RiskLevel          string   `json:"riskLevel,omitempty"`
	Reasons            []string `json:"reasons"`
	SaferSuggestion    string   `json:"saferSuggestion,omitempty"`
	RequireConfirmWord string   `json:"requireConfirmWord,omitempty"`
	AllowTimed         bool     `json:"allowTimed"`
	SessionScope       string   `json:"sessionScope,omitempty"`
	CreatedAt          int64    `json:"createdAt"`
	ExpiresAt          int64    `json:"expiresAt"`
}

type McpAuditEntry struct {
	ID               string `json:"id"`
	RequestID        string `json:"requestId"`
	Timestamp        int64  `json:"timestamp"`
	CallerSource     string `json:"callerSource"`
	Transport        string `json:"transport,omitempty"`
	ClientName       string `json:"clientName,omitempty"`
	ClientVersion    string `json:"clientVersion,omitempty"`
	ApprovalDecision string `json:"approvalDecision,omitempty"`
	HostID           string `json:"hostId"`
	HostName         string `json:"hostName"`
	Tool             string `json:"tool"`
	Summary          string `json:"summary"`
	Command          string `json:"command"`
	Risk             string `json:"risk"`
	Decision         string `json:"decision"`
	DurationMs       int64  `json:"durationMs"`
	Error            string `json:"error"`
}

type McpStatus struct {
	BridgeRunning         bool   `json:"bridgeRunning"`
	McpBinaryPath         string `json:"mcpBinaryPath"`
	StableBinaryPath      string `json:"stableBinaryPath,omitempty"`
	StableBinaryInstalled bool   `json:"stableBinaryInstalled,omitempty"`
	DataDir               string `json:"dataDir"`
	DataDirMode           string `json:"dataDirMode,omitempty"`
	EmergencyReadOnly     bool   `json:"emergencyReadOnly,omitempty"`
	HTTPEnabled           bool   `json:"httpEnabled"`
	HTTPRunning           bool   `json:"httpRunning"`
	HTTPEndpoint          string `json:"httpEndpoint"`
	HTTPPath              string `json:"httpPath,omitempty"`
	HTTPToken             string `json:"httpToken"`
	HTTPError             string `json:"httpError"`
}

type McpBinaryInstallResult struct {
	SourcePath  string `json:"sourcePath"`
	TargetPath  string `json:"targetPath"`
	Version     string `json:"version"`
	PathUpdated bool   `json:"pathUpdated"`
	Message     string `json:"message,omitempty"`
}

type McpClientTarget struct {
	ID                 string   `json:"id"`
	Name               string   `json:"name"`
	Format             string   `json:"format"`
	ConfigPath         string   `json:"configPath"`
	Detected           bool     `json:"detected"`
	Configured         bool     `json:"configured"`
	SupportedTransport []string `json:"supportedTransport"`
}

type McpClientWritePreview struct {
	ClientID   string `json:"clientId"`
	ClientName string `json:"clientName"`
	Transport  string `json:"transport"`
	ConfigPath string `json:"configPath"`
	Exists     bool   `json:"exists"`
	Format     string `json:"format"`
	Before     string `json:"before"`
	After      string `json:"after"`
	Snippet    string `json:"snippet"`
}

type McpClientWriteResult struct {
	ClientID   string `json:"clientId"`
	ConfigPath string `json:"configPath"`
	BackupPath string `json:"backupPath,omitempty"`
	Updated    bool   `json:"updated"`
	Message    string `json:"message,omitempty"`
}

type McpOpenTerminalEvent struct {
	HostID    string `json:"hostId"`
	RemoteDir string `json:"remoteDir,omitempty"`
}

type BuildInfo struct {
	Version     string `json:"version"`
	Commit      string `json:"commit"`
	BuildDate   string `json:"buildDate"`
	OS          string `json:"os"`
	Arch        string `json:"arch"`
	DataDir     string `json:"dataDir"`
	DataDirMode string `json:"dataDirMode"`
}

type UpdateCheckResult struct {
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion"`
	HasUpdate      bool   `json:"hasUpdate"`
	ReleaseURL     string `json:"releaseUrl,omitempty"`
	DownloadURL    string `json:"downloadUrl,omitempty"`
	SHA256         string `json:"sha256,omitempty"`
	Notes          string `json:"notes,omitempty"`
	PublishedAt    string `json:"publishedAt,omitempty"`
	CheckedAt      int64  `json:"checkedAt"`
}

type PiEnvItemView struct {
	Key      string `json:"key"`
	HasValue bool   `json:"hasValue"`
}

type PiEnvMutation struct {
	Key    string `json:"key"`
	Action string `json:"action"`
	Value  string `json:"value"`
}

type PiConfigView struct {
	CLIPath        string              `json:"cliPath"`
	Model          string              `json:"model"`
	ThinkingLevel  string              `json:"thinkingLevel"`
	AllowWrites    bool                `json:"allowWrites"`
	Env            []PiEnvItemView     `json:"env"`
	ActiveDriverID string              `json:"activeDriverId,omitempty"`
	Drivers        []AgentDriverConfig `json:"drivers,omitempty"`
}

type PiConfigSaveRequest struct {
	CLIPath        string              `json:"cliPath"`
	Model          string              `json:"model"`
	ThinkingLevel  string              `json:"thinkingLevel"`
	AllowWrites    bool                `json:"allowWrites"`
	Env            []PiEnvMutation     `json:"env"`
	ActiveDriverID string              `json:"activeDriverId,omitempty"`
	Drivers        []AgentDriverConfig `json:"drivers,omitempty"`
}

type PiStatus struct {
	Available    bool   `json:"available"`
	Source       string `json:"source"`
	ResolvedPath string `json:"resolvedPath"`
	NodePath     string `json:"nodePath"`
	Version      string `json:"version"`
	Error        string `json:"error"`
}

type PiModelInfo struct {
	ID             string   `json:"id"`
	DisplayName    string   `json:"displayName"`
	Provider       string   `json:"provider"`
	Description    string   `json:"description,omitempty"`
	Group          string   `json:"group,omitempty"`
	ThinkingLevels []string `json:"thinkingLevels"`
}

type PiRunRequest struct {
	Prompt         string   `json:"prompt"`
	HostIDs        []string `json:"hostIds"`
	ActiveHostID   string   `json:"activeHostId"`
	ContextSummary string   `json:"contextSummary"`
	Model          string   `json:"model"`
	ThinkingLevel  string   `json:"thinkingLevel"`
	SessionID      string   `json:"sessionId,omitempty"`
	DriverID       string   `json:"driverId,omitempty"`
	Locale         string   `json:"locale,omitempty"`
}

type PiRunEvent struct {
	RunID            string        `json:"runId"`
	Type             string        `json:"type"`
	Text             string        `json:"text"`
	ToolCallID       string        `json:"toolCallId"`
	ToolName         string        `json:"toolName"`
	Title            string        `json:"title,omitempty"`
	Kind             string        `json:"kind,omitempty"`
	Status           string        `json:"status,omitempty"`
	ArgsJSON         string        `json:"argsJson"`
	ResultText       string        `json:"resultText"`
	IsError          bool          `json:"isError"`
	DurationMs       int64         `json:"durationMs,omitempty"`
	Plan             []AiPlanEntry `json:"plan,omitempty"`
	InputTokens      int           `json:"inputTokens"`
	OutputTokens     int           `json:"outputTokens"`
	TotalTokens      int           `json:"totalTokens,omitempty"`
	CacheReadTokens  int           `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int           `json:"cacheWriteTokens,omitempty"`
	ThoughtTokens    int           `json:"thoughtTokens,omitempty"`
	ContextUsed      int           `json:"contextUsed,omitempty"`
	ContextSize      int           `json:"contextSize,omitempty"`
	FirstTokenMs     int64         `json:"firstTokenMs,omitempty"`
	StepCount        int           `json:"stepCount,omitempty"`
	UsageIncomplete  bool          `json:"usageIncomplete,omitempty"`
	Error            string        `json:"error"`
}

type PiRunView struct {
	RunID     string `json:"runId"`
	Status    string `json:"status"`
	Text      string `json:"text"`
	Error     string `json:"error"`
	StartedAt int64  `json:"startedAt"`
	EndedAt   int64  `json:"endedAt"`
}

type PiSkillInfo struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Source      string `json:"source"`
	Origin      string `json:"origin,omitempty"`
	Path        string `json:"path"`
	Enabled     bool   `json:"enabled"`
	Editable    bool   `json:"editable"`
}

// ============================================================================
// 端口转发 / 云同步与容灾 / 应用锁 / 本地终端与日志 / AI-ACP 扩展模型
// ============================================================================

type TunnelRule struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	HostID           string `json:"hostId"`
	Type             string `json:"type"` // "local" | "remote" | "dynamic" | "http"
	LocalHost        string `json:"localHost"`
	LocalPort        int    `json:"localPort"`
	RemoteHost       string `json:"remoteHost,omitempty"`
	RemotePort       int    `json:"remotePort,omitempty"`
	AllowNonLoopback bool   `json:"allowNonLoopback,omitempty"`
	MaxStreams       int    `json:"maxStreams,omitempty"`
	AutoStart        bool   `json:"autoStart,omitempty"`
	Enabled          bool   `json:"enabled"`
	CreatedAt        int64  `json:"createdAt,omitempty"`
	UpdatedAt        int64  `json:"updatedAt,omitempty"`
}

type TunnelStatus struct {
	RuleID      string `json:"ruleId"`
	State       string `json:"state"`
	Error       string `json:"error,omitempty"`
	ActiveConns int    `json:"activeConns"`
	BytesIn     int64  `json:"bytesIn"`
	BytesOut    int64  `json:"bytesOut"`
	StartedAt   int64  `json:"startedAt,omitempty"`
}

type SyncConfig struct {
	Provider          string          `json:"provider"`
	Endpoint          string          `json:"endpoint,omitempty"`
	Bucket            string          `json:"bucket,omitempty"`
	Region            string          `json:"region,omitempty"`
	Path              string          `json:"path,omitempty"`
	Username          string          `json:"username,omitempty"`
	TokenRef          string          `json:"tokenRef,omitempty"`
	GistID            string          `json:"gistId,omitempty"`
	AutoSync          bool            `json:"autoSync,omitempty"`
	IntervalSec       int             `json:"intervalSec,omitempty"`
	LastSyncAt        int64           `json:"lastSyncAt,omitempty"`
	AllowInsecureHTTP bool            `json:"allowInsecureHttp,omitempty"`
	S3VirtualHost     bool            `json:"s3VirtualHost,omitempty"`
	SyncScopes        map[string]bool `json:"syncScopes,omitempty"`
	LastRemoteTag     string          `json:"lastRemoteTag,omitempty"`
}

type SyncStatus struct {
	Provider       string `json:"provider,omitempty"`
	State          string `json:"state"`
	LastSyncAt     int64  `json:"lastSyncAt,omitempty"`
	LastPullAt     int64  `json:"lastPullAt,omitempty"`
	LastPushAt     int64  `json:"lastPushAt,omitempty"`
	Error          string `json:"error,omitempty"`
	ShrinkBlocked  bool   `json:"shrinkBlocked,omitempty"`
	ShrinkReason   string `json:"shrinkReason,omitempty"`
	LocalCount     int    `json:"localCount,omitempty"`
	RemoteCount    int    `json:"remoteCount,omitempty"`
	LastBackupPath string `json:"lastBackupPath,omitempty"`
}

type BackupEntry struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	CreatedAt int64  `json:"createdAt"`
	Reason    string `json:"reason,omitempty"`
	HostCount int    `json:"hostCount,omitempty"`
}

type AppLockStatus struct {
	Enabled            bool  `json:"enabled"`
	Locked             bool  `json:"locked"`
	IdleTimeoutMin     int   `json:"idleTimeoutMin"`
	FailedAttempts     int   `json:"failedAttempts"`
	LockedUntil        int64 `json:"lockedUntil,omitempty"`
	BiometricSupported bool  `json:"biometricSupported,omitempty"`
}

type LocalShellProfile struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Path      string   `json:"path"`
	Args      []string `json:"args,omitempty"`
	Icon      string   `json:"icon,omitempty"`
	IsDefault bool     `json:"isDefault,omitempty"`
}

type SessionLogEntry struct {
	ID        string `json:"id"`
	HostID    string `json:"hostId,omitempty"`
	HostName  string `json:"hostName"`
	SessionID string `json:"sessionId,omitempty"`
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	StartedAt int64  `json:"startedAt"`
	UpdatedAt int64  `json:"updatedAt"`
}

type SessionLogSearchHit struct {
	LogID       string `json:"logId"`
	HostID      string `json:"hostId,omitempty"`
	HostName    string `json:"hostName"`
	Path        string `json:"path"`
	LineNumber  int    `json:"lineNumber"`
	Content     string `json:"content"`
	MatchStart  int    `json:"matchStart,omitempty"`
	MatchLength int    `json:"matchLength,omitempty"`
}

type WorkspaceTemplate struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	HostIDs    []string `json:"hostIds"`
	ViewMode   string   `json:"viewMode,omitempty"`
	LayoutJSON string   `json:"layoutJson,omitempty"`
	CreatedAt  int64    `json:"createdAt"`
	UpdatedAt  int64    `json:"updatedAt,omitempty"`
}

type WindowState struct {
	X         int  `json:"x"`
	Y         int  `json:"y"`
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	Maximized bool `json:"maximized,omitempty"`
}

type AgentDriverConfig struct {
	ID            string            `json:"id"`
	Name          string            `json:"name"`
	Protocol      string            `json:"protocol"`
	Command       string            `json:"command"`
	Args          []string          `json:"args,omitempty"`
	Env           map[string]string `json:"env,omitempty"`
	WorkDir       string            `json:"workDir,omitempty"`
	Model         string            `json:"model,omitempty"`
	ThinkingLevel string            `json:"thinkingLevel,omitempty"`
	AdapterKind   string            `json:"adapterKind,omitempty"`
	Enabled       bool              `json:"enabled"`
	IsDefault     bool              `json:"isDefault,omitempty"`
	Builtin       bool              `json:"builtin,omitempty"`
}

type AgentDetectedTool struct {
	ID                string        `json:"id"`
	Name              string        `json:"name"`
	Protocol          string        `json:"protocol"`
	Command           string        `json:"command"`
	ResolvedPath      string        `json:"resolvedPath,omitempty"`
	AcpCommand        string        `json:"acpCommand,omitempty"`
	AcpArgs           []string      `json:"acpArgs,omitempty"`
	AdapterKind       string        `json:"adapterKind,omitempty"`
	AcpReady          bool          `json:"acpReady"`
	NeedsNode         bool          `json:"needsNode,omitempty"`
	LoginCmd          string        `json:"loginCmd,omitempty"`
	RecommendedModels []PiModelInfo `json:"recommendedModels,omitempty"`
	Version           string        `json:"version,omitempty"`
	Installed         bool          `json:"installed"`
	InstallHint       string        `json:"installHint,omitempty"`
	InstallCmd        string        `json:"installCmd,omitempty"`
}

type AgentModelListResult struct {
	DriverID       string        `json:"driverId"`
	Models         []PiModelInfo `json:"models"`
	CurrentModel   string        `json:"currentModel,omitempty"`
	ThinkingLevels []string      `json:"thinkingLevels,omitempty"`
	Source         string        `json:"source"`
	AuthRequired   bool          `json:"authRequired,omitempty"`
	LoginCmd       string        `json:"loginCmd,omitempty"`
	Warning        string        `json:"warning,omitempty"`
}

type AutoDetectDriversResult struct {
	Config  PiConfigView          `json:"config"`
	Env     AgentEnvironmentCheck `json:"env"`
	Added   []string              `json:"added"`
	Updated []string              `json:"updated"`
}

type AgentEnvironmentCheck struct {
	HasNode       bool                `json:"hasNode"`
	NodeVersion   string              `json:"nodeVersion,omitempty"`
	HasNpm        bool                `json:"hasNpm"`
	HasPnpm       bool                `json:"hasPnpm"`
	HasBrew       bool                `json:"hasBrew"`
	HasWinget     bool                `json:"hasWinget"`
	DetectedTools []AgentDetectedTool `json:"detectedTools"`
}

type AiSessionSummary struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	HostID       string `json:"hostId,omitempty"`
	DriverID     string `json:"driverId,omitempty"`
	CreatedAt    int64  `json:"createdAt,omitempty"`
	UpdatedAt    int64  `json:"updatedAt"`
	MessageCount int    `json:"messageCount"`
}

type AiPlanEntry struct {
	Content  string `json:"content"`
	Priority string `json:"priority,omitempty"`
	Status   string `json:"status"`
}

type AiTimelineBlock struct {
	ID         string `json:"id"`
	Type       string `json:"type"` // "thinking" | "tool" | "text"
	Text       string `json:"text,omitempty"`
	ToolCallID string `json:"toolCallId,omitempty"`
	StartedAt  int64  `json:"startedAt,omitempty"`
	EndedAt    int64  `json:"endedAt,omitempty"`
}

type AiToolCall struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Title      string `json:"title,omitempty"`
	Kind       string `json:"kind,omitempty"`
	ArgsJSON   string `json:"argsJson,omitempty"`
	ResultText string `json:"resultText,omitempty"`
	IsError    bool   `json:"isError,omitempty"`
	Status     string `json:"status,omitempty"`
	StartedAt  int64  `json:"startedAt,omitempty"`
	DurationMs int64  `json:"durationMs,omitempty"`
}

type AiMessage struct {
	ID               string            `json:"id"`
	Role             string            `json:"role"`
	Content          string            `json:"content"`
	Thinking         string            `json:"thinking,omitempty"`
	CreatedAt        int64             `json:"createdAt"`
	ToolCalls        []AiToolCall      `json:"toolCalls,omitempty"`
	Plan             []AiPlanEntry     `json:"plan,omitempty"`
	Blocks           []AiTimelineBlock `json:"blocks,omitempty"`
	ElapsedMs        int64             `json:"elapsedMs,omitempty"`
	InputTokens      int               `json:"inputTokens,omitempty"`
	OutputTokens     int               `json:"outputTokens,omitempty"`
	TotalTokens      int               `json:"totalTokens,omitempty"`
	CacheReadTokens  int               `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int               `json:"cacheWriteTokens,omitempty"`
	ThoughtTokens    int               `json:"thoughtTokens,omitempty"`
	ContextUsed      int               `json:"contextUsed,omitempty"`
	ContextSize      int               `json:"contextSize,omitempty"`
	FirstTokenMs     int64             `json:"firstTokenMs,omitempty"`
	StepCount        int               `json:"stepCount,omitempty"`
	UsageIncomplete  bool              `json:"usageIncomplete,omitempty"`
	ApprovalID       string            `json:"approvalId,omitempty"`
}

// ============================================================================
// Wave 0 新增 DTO 结构体
// ============================================================================

type KnownHostEntry struct {
	ID          string `json:"id"`
	Host        string `json:"host"`
	Port        int    `json:"port,omitempty"`
	KeyType     string `json:"keyType"`
	Fingerprint string `json:"fingerprint"`
	PublicKey   string `json:"publicKey,omitempty"`
	Hashed      bool   `json:"hashed,omitempty"`
	LineNumber  int    `json:"lineNumber,omitempty"`
	Comment     string `json:"comment,omitempty"`
	Marker      string `json:"marker,omitempty"`
}

type DiagReportResult struct {
	ReportID  string   `json:"reportId,omitempty"`
	FilePath  string   `json:"filePath"`
	FileName  string   `json:"fileName,omitempty"`
	Size      int64    `json:"size,omitempty"`
	CreatedAt int64    `json:"createdAt"`
	Version   string   `json:"version,omitempty"`
	Summary   string   `json:"summary,omitempty"`
	Includes  []string `json:"includes,omitempty"`
	Redacted  bool     `json:"redacted,omitempty"`
	Warnings  []string `json:"warnings,omitempty"`
}

type CrashLogSummary struct {
	ID         string `json:"id"`
	FileName   string `json:"fileName"`
	Path       string `json:"path"`
	Size       int64  `json:"size"`
	CreatedAt  int64  `json:"createdAt"`
	Summary    string `json:"summary,omitempty"`
	AppVersion string `json:"appVersion,omitempty"`
	Read       bool   `json:"read,omitempty"`
}

type OfflineBackupResult struct {
	Success    bool     `json:"success"`
	FilePath   string   `json:"filePath"`
	FileName   string   `json:"fileName,omitempty"`
	Size       int64    `json:"size,omitempty"`
	Checksum   string   `json:"checksum,omitempty"`
	Encrypted  bool     `json:"encrypted,omitempty"`
	HostCount  int      `json:"hostCount,omitempty"`
	GroupCount int      `json:"groupCount,omitempty"`
	KeyCount   int      `json:"keyCount,omitempty"`
	CreatedAt  int64    `json:"createdAt"`
	Warnings   []string `json:"warnings,omitempty"`
}

type MuxSessionItem struct {
	SessionID      string `json:"sessionId"`
	HostID         string `json:"hostId,omitempty"`
	HostName       string `json:"hostName,omitempty"`
	Address        string `json:"address"`
	Username       string `json:"username,omitempty"`
	State          string `json:"state"`
	ActiveShells   int    `json:"activeShells,omitempty"`
	ActiveSftp     int    `json:"activeSftp,omitempty"`
	ActiveTunnels  int    `json:"activeTunnels,omitempty"`
	BridgeAttached bool   `json:"bridgeAttached,omitempty"`
	LatencyMs      int64  `json:"latencyMs,omitempty"`
	ConnectedAt    int64  `json:"connectedAt,omitempty"`
	LastActiveAt   int64  `json:"lastActiveAt,omitempty"`
}

type UpdateInstallCapability struct {
	Supported         bool   `json:"supported"`
	Method            string `json:"method"`
	RequiresElevation bool   `json:"requiresElevation,omitempty"`
	Reason            string `json:"reason,omitempty"`
	PackageManager    string `json:"packageManager,omitempty"`
	UpgradeCommand    string `json:"upgradeCommand,omitempty"`
}

type UpdateApplyStatus struct {
	State           string  `json:"state"`
	Version         string  `json:"version,omitempty"`
	BytesDone       int64   `json:"bytesDone,omitempty"`
	BytesTotal      int64   `json:"bytesTotal,omitempty"`
	Percent         float64 `json:"percent,omitempty"`
	Message         string  `json:"message,omitempty"`
	Error           string  `json:"error,omitempty"`
	InstallerPath   string  `json:"installerPath,omitempty"`
	RestartRequired bool    `json:"restartRequired,omitempty"`
	UpdatedAt       int64   `json:"updatedAt,omitempty"`
}

type CommandCompletionItem struct {
	Label        string `json:"label"`
	InsertText   string `json:"insertText"`
	Kind         string `json:"kind"`
	Detail       string `json:"detail,omitempty"`
	Description  string `json:"description,omitempty"`
	Icon         string `json:"icon,omitempty"`
	Score        int    `json:"score,omitempty"`
	ReplaceStart int    `json:"replaceStart,omitempty"`
	ReplaceEnd   int    `json:"replaceEnd,omitempty"`
}

// TransferBannerEvent 用于 trzsz/Zmodem 终端带内传输进度与状态横幅。
type TransferBannerEvent struct {
	SessionID   string  `json:"sessionId"`
	ShellID     string  `json:"shellId"`
	Protocol    string  `json:"protocol"`  // "trzsz" | "zmodem" | "ymodem"
	Direction   string  `json:"direction"` // "upload" | "download"
	State       string  `json:"state"`     // "detecting" | "waiting_file" | "transferring" | "completed" | "error" | "cancelled"
	FileName    string  `json:"fileName,omitempty"`
	FileIndex   int     `json:"fileIndex,omitempty"`
	FileCount   int     `json:"fileCount,omitempty"`
	BytesDone   int64   `json:"bytesDone,omitempty"`
	BytesTotal  int64   `json:"bytesTotal,omitempty"`
	BytesPerSec int64   `json:"bytesPerSec,omitempty"`
	Percent     float64 `json:"percent,omitempty"`
	Error       string  `json:"error,omitempty"`
	Cancellable bool    `json:"cancellable,omitempty"`
	StartedAt   int64   `json:"startedAt,omitempty"`
	UpdatedAt   int64   `json:"updatedAt,omitempty"`
}

type AiRunUsage struct {
	InputTokens      int   `json:"inputTokens,omitempty"`
	OutputTokens     int   `json:"outputTokens,omitempty"`
	TotalTokens      int   `json:"totalTokens,omitempty"`
	CacheReadTokens  int   `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int   `json:"cacheWriteTokens,omitempty"`
	ThoughtTokens    int   `json:"thoughtTokens,omitempty"`
	ContextUsed      int   `json:"contextUsed,omitempty"`
	ContextSize      int   `json:"contextSize,omitempty"`
	FirstTokenMs     int64 `json:"firstTokenMs,omitempty"`
	StepCount        int   `json:"stepCount,omitempty"`
}

// AiRunStatusEvent 推送 AI 单次运行精细状态：
// waiting_model | waiting_long | analyzing | answering | using_tool | needs_approval | stopping | completed | stopped | failed
type AiRunStatusEvent struct {
	RunID           string      `json:"runId"`
	SessionID       string      `json:"sessionId,omitempty"`
	Status          string      `json:"status"`
	Detail          string      `json:"detail,omitempty"`
	ToolName        string      `json:"toolName,omitempty"`
	ElapsedMs       int64       `json:"elapsedMs,omitempty"`
	Usage           *AiRunUsage `json:"usage,omitempty"`
	UsageIncomplete bool        `json:"usageIncomplete,omitempty"`
	Error           string      `json:"error,omitempty"`
	UpdatedAt       int64       `json:"updatedAt,omitempty"`
}

type AiQuestionOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type AiQuestionItem struct {
	ID          string             `json:"id"`
	Header      string             `json:"header,omitempty"`
	Question    string             `json:"question"`
	MultiSelect bool               `json:"multiSelect,omitempty"`
	AllowCustom bool               `json:"allowCustom,omitempty"`
	Options     []AiQuestionOption `json:"options"`
}

type AiQuestionRequest struct {
	RequestID string           `json:"requestId"`
	Source    string           `json:"source,omitempty"`
	Title     string           `json:"title,omitempty"`
	Questions []AiQuestionItem `json:"questions"`
	CreatedAt int64            `json:"createdAt"`
	ExpiresAt int64            `json:"expiresAt"`
}

type AiQuestionAnswer struct {
	QuestionID string   `json:"questionId"`
	Selected   []string `json:"selected,omitempty"`
	CustomText string   `json:"customText,omitempty"`
}

type AiQuestionResponse struct {
	RequestID string             `json:"requestId"`
	Cancelled bool               `json:"cancelled,omitempty"`
	Answers   []AiQuestionAnswer `json:"answers,omitempty"`
}
