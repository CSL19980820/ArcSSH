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
	PrivacyMask      bool     `json:"privacyMask"`
	ShowHostMetrics  bool     `json:"showHostMetrics"`
	SidebarCollapsed bool     `json:"sidebarCollapsed"`
	FontFamily       string   `json:"fontFamily"`
	FontSize         int      `json:"fontSize"`
	Scrollback       int      `json:"scrollback"`
	VisibleColumns   []string `json:"visibleColumns"`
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

type TransferProgress struct {
	TransferID string `json:"transferId"`
	SessionID  string `json:"sessionId"`
	Direction  string `json:"direction"`
	FileName   string `json:"fileName"`
	RemotePath string `json:"remotePath"`
	LocalPath  string `json:"localPath"`
	BytesDone  int64  `json:"bytesDone"`
	BytesTotal int64  `json:"bytesTotal"`
	Status     string `json:"status"`
	Error      string `json:"error"`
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
