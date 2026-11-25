package model

type Group struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	SortOrder int    `json:"sortOrder"`
	CreatedAt int64  `json:"createdAt"`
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

type HostConfig struct {
	ID              string      `json:"id"`
	Name            string      `json:"name"`
	GroupID         string      `json:"groupId"`
	Host            string      `json:"host"`
	Port            int         `json:"port"`
	Note            string      `json:"note"`
	Favorite        bool        `json:"favorite"`
	OSHint          string      `json:"osHint"`
	Auth            AuthConfig  `json:"auth"`
	Jump            JumpConfig  `json:"jump"`
	Proxy           ProxyConfig `json:"proxy"`
	Prefs           HostPrefs   `json:"prefs"`
	UseCount        int         `json:"useCount"`
	LastConnectedAt int64       `json:"lastConnectedAt"`
	CreatedAt       int64       `json:"createdAt"`
	UpdatedAt       int64       `json:"updatedAt"`
}

type HostSummary struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	GroupID         string `json:"groupId"`
	Host            string `json:"host"`
	Port            int    `json:"port"`
	Username        string `json:"username"`
	AuthMethod      string `json:"authMethod"`
	Note            string `json:"note"`
	Favorite        bool   `json:"favorite"`
	OSHint          string `json:"osHint"`
	JumpEnabled     bool   `json:"jumpEnabled"`
	ProxyType       string `json:"proxyType"`
	HasPassword     bool   `json:"hasPassword"`
	HasPrivateKey   bool   `json:"hasPrivateKey"`
	UseCount        int    `json:"useCount"`
	LastConnectedAt int64  `json:"lastConnectedAt"`
	CreatedAt       int64  `json:"createdAt"`
	UpdatedAt       int64  `json:"updatedAt"`
}

type AppPrefs struct {
	Theme               string   `json:"theme"`
	AccentColor         string   `json:"accentColor"`
	UIFontFamily        string   `json:"uiFontFamily"`
	UIFontSize          int      `json:"uiFontSize"`
	UIDensity           string   `json:"uiDensity"`
	TerminalLineHeight  float64  `json:"terminalLineHeight"`
	TerminalCursorStyle string   `json:"terminalCursorStyle"`
	MaxEditFileSizeMB   int      `json:"maxEditFileSizeMB"`
	PrivacyMask         bool     `json:"privacyMask"`
	ShowHostMetrics     bool     `json:"showHostMetrics"`
	SidebarCollapsed    bool     `json:"sidebarCollapsed"`
	FontFamily          string   `json:"fontFamily"`
	FontSize            int      `json:"fontSize"`
	Scrollback          int      `json:"scrollback"`
	VisibleColumns      []string `json:"visibleColumns"`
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
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Body      string   `json:"body"`
	Shell     string   `json:"shell"`
	Tags      []string `json:"tags"`
	CreatedAt int64    `json:"createdAt"`
	UpdatedAt int64    `json:"updatedAt"`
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
}

type TransferProgress struct {
	BytesPerSec  int64  `json:"bytesPerSec"`
	SrcSessionID string `json:"srcSessionId,omitempty"`
	DstSessionID string `json:"dstSessionId,omitempty"`
	SrcPath      string `json:"srcPath,omitempty"`
	TransferID   string `json:"transferId"`
	SessionID    string `json:"sessionId"`
	Direction    string `json:"direction"`
	FileName     string `json:"fileName"`
	RemotePath   string `json:"remotePath"`
	LocalPath    string `json:"localPath"`
	BytesDone    int64  `json:"bytesDone"`
	BytesTotal   int64  `json:"bytesTotal"`
	Status       string `json:"status"`
	Error        string `json:"error"`
}

type DiskMount struct {
	Filesystem string  `json:"filesystem"`
	MountPoint string  `json:"mountPoint"`
	TotalBytes uint64  `json:"totalBytes"`
	UsedBytes  uint64  `json:"usedBytes"`
	Percent    float64 `json:"percent"`
}

type MonitorSnapshot struct {
	SessionID        string      `json:"sessionId"`
	Timestamp        int64       `json:"timestamp"`
	IP               string      `json:"ip"`
	OSName           string      `json:"osName"`
	OSVersion        string      `json:"osVersion"`
	Timezone         string      `json:"timezone"`
	UptimeSeconds    float64     `json:"uptimeSeconds"`
	CPUTotalPercent  float64     `json:"cpuTotalPercent"`
	CPUCores         []float64   `json:"cpuCores"`
	MemTotalBytes    uint64      `json:"memTotalBytes"`
	MemUsedBytes     uint64      `json:"memUsedBytes"`
	MemCachedBytes   uint64      `json:"memCachedBytes"`
	MemFreeBytes     uint64      `json:"memFreeBytes"`
	SwapTotalBytes   uint64      `json:"swapTotalBytes"`
	SwapUsedBytes    uint64      `json:"swapUsedBytes"`
	NetTxBytesPerSec float64     `json:"netTxBytesPerSec"`
	NetRxBytesPerSec float64     `json:"netRxBytesPerSec"`
	NetTxTotalBytes  uint64      `json:"netTxTotalBytes"`
	NetRxTotalBytes  uint64      `json:"netRxTotalBytes"`
	DiskTotalBytes   uint64      `json:"diskTotalBytes"`
	DiskUsedBytes    uint64      `json:"diskUsedBytes"`
	Disks            []DiskMount `json:"disks"`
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

type McpPolicy struct {
	Version            int                       `json:"version"`
	DefaultAccess      McpAccessLevel            `json:"defaultAccess"`
	ConfirmPolicy      McpConfirmPolicy          `json:"confirmPolicy"`
	ApprovalTimeoutSec int                       `json:"approvalTimeoutSec"`
	GroupRules         map[string]McpAccessLevel `json:"groupRules"`
	HostRules          map[string]McpAccessLevel `json:"hostRules"`
	EnabledTools       map[string]bool           `json:"enabledTools"`
	CustomRules        []McpCustomRule           `json:"customRules"`
	HTTPEnabled        bool                      `json:"httpEnabled"`
	HTTPHost           string                    `json:"httpHost"`
	HTTPPort           int                       `json:"httpPort"`
}

type McpApprovalRequest struct {
	RequestID     string   `json:"requestId"`
	Tool          string   `json:"tool"`
	CallerSource  string   `json:"callerSource"`
	HostID        string   `json:"hostId"`
	HostName      string   `json:"hostName"`
	Command       string   `json:"command"`
	ArgumentsJSON string   `json:"argumentsJson"`
	Risk          string   `json:"risk"`
	Reasons       []string `json:"reasons"`
	AllowTimed    bool     `json:"allowTimed"`
	CreatedAt     int64    `json:"createdAt"`
	ExpiresAt     int64    `json:"expiresAt"`
}

type McpAuditEntry struct {
	ID           string `json:"id"`
	RequestID    string `json:"requestId"`
	Timestamp    int64  `json:"timestamp"`
	CallerSource string `json:"callerSource"`
	HostID       string `json:"hostId"`
	HostName     string `json:"hostName"`
	Tool         string `json:"tool"`
	Summary      string `json:"summary"`
	Command      string `json:"command"`
	Risk         string `json:"risk"`
	Decision     string `json:"decision"`
	DurationMs   int64  `json:"durationMs"`
	Error        string `json:"error"`
}

type McpStatus struct {
	BridgeRunning bool   `json:"bridgeRunning"`
	McpBinaryPath string `json:"mcpBinaryPath"`
	DataDir       string `json:"dataDir"`
	HTTPEnabled   bool   `json:"httpEnabled"`
	HTTPRunning   bool   `json:"httpRunning"`
	HTTPEndpoint  string `json:"httpEndpoint"`
	HTTPToken     string `json:"httpToken"`
	HTTPError     string `json:"httpError"`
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
	CLIPath       string          `json:"cliPath"`
	Model         string          `json:"model"`
	ThinkingLevel string          `json:"thinkingLevel"`
	AllowWrites   bool            `json:"allowWrites"`
	Env           []PiEnvItemView `json:"env"`
}

type PiConfigSaveRequest struct {
	CLIPath       string          `json:"cliPath"`
	Model         string          `json:"model"`
	ThinkingLevel string          `json:"thinkingLevel"`
	AllowWrites   bool            `json:"allowWrites"`
	Env           []PiEnvMutation `json:"env"`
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
	ThinkingLevels []string `json:"thinkingLevels"`
}

type PiRunRequest struct {
	Prompt         string   `json:"prompt"`
	HostIDs        []string `json:"hostIds"`
	ActiveHostID   string   `json:"activeHostId"`
	ContextSummary string   `json:"contextSummary"`
	Model          string   `json:"model"`
	ThinkingLevel  string   `json:"thinkingLevel"`
}

type PiRunEvent struct {
	RunID        string `json:"runId"`
	Type         string `json:"type"`
	Text         string `json:"text"`
	ToolCallID   string `json:"toolCallId"`
	ToolName     string `json:"toolName"`
	ArgsJSON     string `json:"argsJson"`
	ResultText   string `json:"resultText"`
	IsError      bool   `json:"isError"`
	InputTokens  int    `json:"inputTokens"`
	OutputTokens int    `json:"outputTokens"`
	Error        string `json:"error"`
}

type PiRunView struct {
	RunID     string `json:"runId"`
	Status    string `json:"status"`
	Text      string `json:"text"`
	Error     string `json:"error"`
	StartedAt int64  `json:"startedAt"`
	EndedAt   int64  `json:"endedAt"`
}
