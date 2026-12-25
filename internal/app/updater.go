package app

import (
	"arcssh/internal/model"
	"arcssh/internal/selfupdate"
	"arcssh/internal/systemproxy"
	"arcssh/internal/updatesign"
	"arcssh/internal/version"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultUpdateManifestURL      = "https://github.com/CSL19980820/ArcSSH/releases/latest/download/latest.json"
	defaultGitHubLatestReleaseAPI = "https://api.github.com/repos/CSL19980820/ArcSSH/releases/latest"
	defaultUpdateMaxAttempts      = 3
	defaultUpdateCheckTimeout     = 20 * time.Second
	maxUpdateManifestBytes        = 1 << 20
	maxUpdatePackageBytes         = 256 << 20
)

var (
	updateURLQueryPattern = regexp.MustCompile(`https?://[^\s"'<>]+`)
	updateRetryDelays     = []time.Duration{300 * time.Millisecond, 900 * time.Millisecond}
	updateRetrySleep      = func(ctx context.Context, d time.Duration) error {
		if d <= 0 {
			return nil
		}
		timer := time.NewTimer(d)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			return nil
		}
	}
)

type updateManifest struct {
	Version     string                         `json:"version"`
	Tag         string                         `json:"tag"`
	PubDate     string                         `json:"pub_date"`
	PublishedAt string                         `json:"publishedAt"`
	ReleaseURL  string                         `json:"release_url"`
	ReleaseLink string                         `json:"releaseUrl"`
	Notes       string                         `json:"notes"`
	Platforms   map[string]updatePlatformAsset `json:"platforms"`
}

type updatePlatformAsset struct {
	Filename  string `json:"filename"`
	URL       string `json:"url"`
	SHA256    string `json:"sha256"`
	Size      int64  `json:"size"`
	Signature string `json:"signature"`
	Sig       string `json:"sig"`
}

func updateManifestURL() string {
	if override := strings.TrimSpace(os.Getenv("ARCSSH_UPDATE_URL")); override != "" {
		return override
	}
	return defaultUpdateManifestURL
}

func platformAssetKeys(goos, goarch string) []string {
	switch goos {
	case "windows":
		return []string{"windows-" + goarch, "windows-amd64"}
	case "darwin":
		return []string{"darwin-" + goarch, "darwin-universal"}
	case "linux":
		return []string{
			"linux-" + goarch + "-appimage",
			"linux-" + goarch + "-deb",
			"linux-" + goarch + "-rpm",
			"linux-" + goarch,
		}
	case "android":
		return []string{"android-" + goarch, "android-universal"}
	default:
		return []string{goos + "-" + goarch}
	}
}

func parseSemverParts(raw string) (nums [3]int, prerelease string, ok bool) {
	v := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	if idx := strings.IndexByte(v, '+'); idx >= 0 {
		v = v[:idx]
	}
	if idx := strings.IndexByte(v, '-'); idx >= 0 {
		prerelease = v[idx+1:]
		v = v[:idx]
	}
	parts := strings.Split(v, ".")
	if len(parts) == 0 || len(parts) > 3 {
		return nums, "", false
	}
	for i, part := range parts {
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 {
			return nums, "", false
		}
		nums[i] = n
	}
	return nums, prerelease, true
}

// compareSemver returns -1 if a < b, 0 if a == b, 1 if a > b.
func compareSemver(a, b string) int {
	na, pa, okA := parseSemverParts(a)
	nb, pb, okB := parseSemverParts(b)
	if !okA || !okB {
		return strings.Compare(strings.TrimPrefix(strings.TrimSpace(a), "v"), strings.TrimPrefix(strings.TrimSpace(b), "v"))
	}
	for i := range 3 {
		if na[i] < nb[i] {
			return -1
		}
		if na[i] > nb[i] {
			return 1
		}
	}
	switch {
	case pa == pb:
		return 0
	case pa == "":
		return 1
	case pb == "":
		return -1
	default:
		return strings.Compare(pa, pb)
	}
}

// CheckForUpdates fetches the latest release manifest (latest.json) and compares
// it with the running ArcSSH version, returning the matching platform installer link.
func (a *App) CheckForUpdates() (model.UpdateCheckResult, error) {
	ctx, cancel := context.WithTimeout(a.ctx, defaultUpdateCheckTimeout)
	defer cancel()
	return checkForUpdatesWithFallback(ctx, version.Version, runtime.GOOS, runtime.GOARCH, updateManifestURL(), defaultGitHubLatestReleaseAPI)
}

func isLoopbackHost(host string) bool {
	clean := strings.Trim(strings.TrimSpace(host), "[]")
	if strings.EqualFold(clean, "localhost") {
		return true
	}
	if ip := net.ParseIP(clean); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func resolveUpdateProxy(
	req *http.Request,
	envProxy func(*http.Request) (*url.URL, error),
	sysLookup func() systemproxy.Settings,
) (*url.URL, error) {
	if envProxy != nil {
		if pu, err := envProxy(req); err != nil || pu != nil {
			return pu, err
		}
	}
	if req == nil || req.URL == nil || isLoopbackHost(req.URL.Hostname()) {
		return nil, nil
	}
	if sysLookup == nil {
		return nil, nil
	}
	sys := sysLookup()
	if !sys.Enabled() {
		return nil, nil
	}
	host := req.URL.Hostname()
	if systemproxy.ShouldBypass(host, systemproxy.ParseBypass(sys.Bypass)) {
		return nil, nil
	}
	type proxyCandidate struct {
		raw      string
		fallback string
	}
	var candidates []proxyCandidate
	if strings.EqualFold(req.URL.Scheme, "https") {
		candidates = []proxyCandidate{
			{sys.HTTPS, "http"},
			{sys.HTTP, "http"},
			{sys.All, "socks5"},
		}
	} else {
		candidates = []proxyCandidate{
			{sys.HTTP, "http"},
			{sys.All, "socks5"},
		}
	}
	for _, c := range candidates {
		raw := strings.TrimSpace(c.raw)
		if raw == "" {
			continue
		}
		if !strings.Contains(raw, "://") {
			raw = c.fallback + "://" + raw
		}
		pu, err := url.Parse(raw)
		if err == nil && pu.Host != "" {
			return pu, nil
		}
	}
	return nil, nil
}

func newUpdateHTTPClient(timeout time.Duration, manifestIsHTTPS bool, responseHeaderTimeout time.Duration) *http.Client {
	var tr *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = &http.Transport{}
	}
	tr.Proxy = func(req *http.Request) (*url.URL, error) {
		return resolveUpdateProxy(req, http.ProxyFromEnvironment, systemproxy.Lookup)
	}
	tr.TLSHandshakeTimeout = 10 * time.Second
	if responseHeaderTimeout > 0 {
		tr.ResponseHeaderTimeout = responseHeaderTimeout
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: tr,
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("更新跳转次数过多")
			}
			if !isSafeUpdateURL(next.URL.String(), !manifestIsHTTPS) {
				return errors.New("拒绝不安全的非 HTTPS 更新跳转")
			}
			return nil
		},
	}
}

func isRetryableUpdateNetErr(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return true
	}
	lower := strings.ToLower(err.Error())
	for _, kw := range []string{
		"unexpected eof",
		"connection reset",
		"broken pipe",
		"forcibly closed",
		"tls handshake timeout",
		"http2: client connection lost",
		"server closed idle connection",
	} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func retryDelayForAttempt(attempt int) time.Duration {
	if len(updateRetryDelays) == 0 {
		return 0
	}
	if attempt < len(updateRetryDelays) {
		return updateRetryDelays[attempt]
	}
	return updateRetryDelays[len(updateRetryDelays)-1]
}

func doUpdateRequestWithRetry(
	ctx context.Context,
	client *http.Client,
	makeReq func() (*http.Request, error),
	maxAttempts int,
) (*http.Response, error) {
	if maxAttempts < 1 {
		maxAttempts = 1
	}
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		req, err := makeReq()
		if err != nil {
			return nil, err
		}
		if attempt > 0 {
			req.Close = true
		}
		resp, err := client.Do(req)
		if err == nil {
			if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
				lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
				if attempt+1 < maxAttempts {
					_ = resp.Body.Close()
					if sErr := updateRetrySleep(ctx, retryDelayForAttempt(attempt)); sErr != nil {
						return nil, lastErr
					}
					continue
				}
			}
			return resp, nil
		}
		lastErr = err
		if !isRetryableUpdateNetErr(err) || attempt+1 >= maxAttempts {
			return nil, err
		}
		if sErr := updateRetrySleep(ctx, retryDelayForAttempt(attempt)); sErr != nil {
			return nil, lastErr
		}
	}
	return nil, lastErr
}

func stripURLQueryStrings(raw string) string {
	return updateURLQueryPattern.ReplaceAllStringFunc(raw, func(match string) string {
		if u, err := url.Parse(match); err == nil && u.Host != "" {
			return u.Host
		}
		if idx := strings.IndexByte(match, '?'); idx >= 0 {
			return match[:idx]
		}
		return match
	})
}

func formatUpdateRequestError(action string, err error) error {
	if err == nil {
		return nil
	}
	host := "更新服务器"
	inner := err
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		if u, pErr := url.Parse(urlErr.URL); pErr == nil && u.Host != "" {
			host = u.Host
		}
		if urlErr.Err != nil {
			inner = urlErr.Err
		}
	}
	lower := strings.ToLower(inner.Error())

	switch {
	case strings.Contains(lower, "proxyconnect"):
		return fmt.Errorf("%s：无法连接当前系统代理，请检查代理软件是否已启动或端口是否正确", action)
	case errors.Is(inner, io.EOF) || errors.Is(inner, io.ErrUnexpectedEOF) ||
		strings.Contains(lower, "connection reset") || strings.Contains(lower, "forcibly closed"):
		return fmt.Errorf("%s：与更新服务器（%s）的连接被中断，请检查网络或系统代理后重试，也可前往 GitHub Releases 手动下载", action, host)
	case errors.Is(inner, context.DeadlineExceeded) || func() bool {
		var ne net.Error
		return errors.As(inner, &ne) && ne.Timeout()
	}():
		return fmt.Errorf("%s：连接更新服务器（%s）超时，请检查网络或系统代理后重试", action, host)
	case func() bool {
		var dnsErr *net.DNSError
		return errors.As(inner, &dnsErr)
	}():
		return fmt.Errorf("%s：无法解析更新服务器域名（%s），请检查 DNS 或网络代理设置", action, host)
	case strings.Contains(lower, "tls:") || strings.Contains(lower, "x509:") || strings.Contains(lower, "certificate"):
		return fmt.Errorf("%s：与更新服务器（%s）建立 HTTPS 安全连接失败，请检查代理或系统时间", action, host)
	default:
		brief := strings.TrimSpace(stripURLQueryStrings(inner.Error()))
		if len(brief) > 160 {
			brief = brief[:157] + "..."
		}
		if brief == "" {
			brief = "未知网络错误"
		}
		return fmt.Errorf("%s：访问 %s 失败（%s）", action, host, brief)
	}
}

func isSafeUpdateURL(raw string, allowLoopbackHTTP bool) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Scheme, "https") {
		return true
	}
	if allowLoopbackHTTP && strings.EqualFold(u.Scheme, "http") {
		return isLoopbackHost(u.Hostname())
	}
	return false
}

func isValidSHA256Hex(raw string) bool {
	if len(raw) != 64 {
		return false
	}
	_, err := hex.DecodeString(raw)
	return err == nil
}

type githubReleaseAssetDTO struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Digest             string `json:"digest"`
}

type githubLatestReleaseDTO struct {
	TagName     string                  `json:"tag_name"`
	HTMLURL     string                  `json:"html_url"`
	PublishedAt string                  `json:"published_at"`
	Body        string                  `json:"body"`
	Assets      []githubReleaseAssetDTO `json:"assets"`
}

func platformReleaseAssetSuffixes(goos, goarch string) []string {
	switch goos {
	case "windows":
		return []string{
			"-windows-" + goarch + "-setup.exe",
			"-windows-" + goarch + ".zip",
		}
	case "darwin":
		return []string{
			"-macos-universal.dmg",
			"-macos-universal.zip",
		}
	case "linux":
		return []string{
			"-linux-" + goarch + ".AppImage",
			"-linux-" + goarch + ".deb",
			"-linux-" + goarch + ".rpm",
		}
	case "android":
		return []string{
			"-android-universal.apk",
		}
	default:
		return []string{"-" + goos + "-" + goarch}
	}
}

func fetchUpdateFromGitHubAPI(
	ctx context.Context,
	client *http.Client,
	apiURL, currentVer, goos, goarch string,
	allowLoopbackHTTP bool,
) (model.UpdateCheckResult, error) {
	if !isSafeUpdateURL(apiURL, true) {
		return model.UpdateCheckResult{}, errors.New("更新接口地址仅支持 HTTPS 协议")
	}
	resp, err := doUpdateRequestWithRetry(ctx, client, func() (*http.Request, error) {
		req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, apiURL, nil)
		if rErr != nil {
			return nil, rErr
		}
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("User-Agent", "ArcSSH/"+currentVer)
		return req, nil
	}, 2)
	if err != nil {
		return model.UpdateCheckResult{}, formatUpdateRequestError("检查更新失败", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return model.UpdateCheckResult{}, fmt.Errorf("检查更新失败：GitHub 接口返回 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxUpdateManifestBytes+1))
	if err != nil || len(body) > maxUpdateManifestBytes {
		return model.UpdateCheckResult{}, errors.New("读取更新信息失败或体积超限")
	}
	var rel githubLatestReleaseDTO
	if err := json.Unmarshal(body, &rel); err != nil {
		return model.UpdateCheckResult{}, fmt.Errorf("解析更新信息失败: %w", err)
	}
	latest := strings.TrimPrefix(strings.TrimSpace(rel.TagName), "v")
	if latest == "" {
		return model.UpdateCheckResult{}, errors.New("更新信息缺少版本号")
	}
	releaseURL := strings.TrimSpace(rel.HTMLURL)
	if releaseURL != "" && !isSafeUpdateURL(releaseURL, allowLoopbackHTTP) {
		releaseURL = ""
	}
	result := model.UpdateCheckResult{
		CurrentVersion: currentVer,
		LatestVersion:  latest,
		HasUpdate:      compareSemver(currentVer, latest) < 0,
		ReleaseURL:     releaseURL,
		Notes:          strings.TrimSpace(rel.Body),
		PublishedAt:    strings.TrimSpace(rel.PublishedAt),
		CheckedAt:      time.Now().UnixMilli(),
	}
	for _, suffix := range platformReleaseAssetSuffixes(goos, goarch) {
		lowerSuffix := strings.ToLower(suffix)
		for _, a := range rel.Assets {
			if !strings.HasSuffix(strings.ToLower(strings.TrimSpace(a.Name)), lowerSuffix) {
				continue
			}
			dl := strings.TrimSpace(a.BrowserDownloadURL)
			if dl == "" || !isSafeUpdateURL(dl, allowLoopbackHTTP) {
				continue
			}
			sha := strings.TrimSpace(strings.TrimPrefix(strings.ToLower(strings.TrimSpace(a.Digest)), "sha256:"))
			if !isValidSHA256Hex(sha) {
				sha = ""
			}
			result.DownloadURL = dl
			result.SHA256 = sha
			return result, nil
		}
	}
	return result, nil
}

func checkForUpdatesFromURL(ctx context.Context, currentVer, goos, goarch, manifestURL string) (model.UpdateCheckResult, error) {
	return checkForUpdatesWithFallback(ctx, currentVer, goos, goarch, manifestURL, "")
}

func checkForUpdatesWithFallback(ctx context.Context, currentVer, goos, goarch, manifestURL, fallbackAPIURL string) (model.UpdateCheckResult, error) {
	if !isSafeUpdateURL(manifestURL, true) {
		return model.UpdateCheckResult{}, errors.New("更新地址仅支持 HTTPS 协议")
	}
	manifestParsed, _ := url.Parse(manifestURL)
	manifestIsHTTPS := manifestParsed != nil && strings.EqualFold(manifestParsed.Scheme, "https")
	client := newUpdateHTTPClient(defaultUpdateCheckTimeout, manifestIsHTTPS, 12*time.Second)

	resp, err := doUpdateRequestWithRetry(ctx, client, func() (*http.Request, error) {
		req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, manifestURL, nil)
		if rErr != nil {
			return nil, rErr
		}
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "ArcSSH/"+currentVer)
		return req, nil
	}, defaultUpdateMaxAttempts)
	if err != nil {
		friendlyErr := formatUpdateRequestError("检查更新失败", err)
		if fallbackAPIURL != "" && (manifestURL == defaultUpdateManifestURL || !manifestIsHTTPS) {
			if manifestURL == defaultUpdateManifestURL || fallbackAPIURL != defaultGitHubLatestReleaseAPI {
				if fbRes, fbErr := fetchUpdateFromGitHubAPI(ctx, client, fallbackAPIURL, currentVer, goos, goarch, !manifestIsHTTPS); fbErr == nil {
					return fbRes, nil
				}
			}
		}
		return model.UpdateCheckResult{}, friendlyErr
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		statusErr := fmt.Errorf("更新服务器返回状态 HTTP %d", resp.StatusCode)
		if fallbackAPIURL != "" && (manifestURL == defaultUpdateManifestURL || fallbackAPIURL != defaultGitHubLatestReleaseAPI) {
			if fbRes, fbErr := fetchUpdateFromGitHubAPI(ctx, client, fallbackAPIURL, currentVer, goos, goarch, !manifestIsHTTPS); fbErr == nil {
				return fbRes, nil
			}
		}
		return model.UpdateCheckResult{}, statusErr
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxUpdateManifestBytes+1))
	if err != nil {
		if fallbackAPIURL != "" && (manifestURL == defaultUpdateManifestURL || fallbackAPIURL != defaultGitHubLatestReleaseAPI) {
			if fbRes, fbErr := fetchUpdateFromGitHubAPI(ctx, client, fallbackAPIURL, currentVer, goos, goarch, !manifestIsHTTPS); fbErr == nil {
				return fbRes, nil
			}
		}
		return model.UpdateCheckResult{}, formatUpdateRequestError("读取更新清单失败", err)
	}
	if len(body) > maxUpdateManifestBytes {
		return model.UpdateCheckResult{}, errors.New("更新清单体积超过上限")
	}

	var m updateManifest
	if err := json.Unmarshal(body, &m); err != nil {
		return model.UpdateCheckResult{}, fmt.Errorf("解析更新清单失败: %w", err)
	}
	latest := strings.TrimSpace(m.Version)
	if latest == "" {
		latest = strings.TrimPrefix(strings.TrimSpace(m.Tag), "v")
	}
	if latest == "" {
		return model.UpdateCheckResult{}, errors.New("更新清单缺少版本号")
	}
	releaseURL := strings.TrimSpace(m.ReleaseURL)
	if releaseURL == "" {
		releaseURL = strings.TrimSpace(m.ReleaseLink)
	}
	if releaseURL != "" && !isSafeUpdateURL(releaseURL, !manifestIsHTTPS) {
		releaseURL = ""
	}
	publishedAt := strings.TrimSpace(m.PubDate)
	if publishedAt == "" {
		publishedAt = strings.TrimSpace(m.PublishedAt)
	}

	result := model.UpdateCheckResult{
		CurrentVersion: currentVer,
		LatestVersion:  latest,
		HasUpdate:      compareSemver(currentVer, latest) < 0,
		ReleaseURL:     releaseURL,
		Notes:          strings.TrimSpace(m.Notes),
		PublishedAt:    publishedAt,
		CheckedAt:      time.Now().UnixMilli(),
	}
	for _, key := range platformAssetKeys(goos, goarch) {
		if asset, ok := m.Platforms[key]; ok {
			dl := strings.TrimSpace(asset.URL)
			if dl == "" || !isSafeUpdateURL(dl, !manifestIsHTTPS) {
				continue
			}
			sha := strings.TrimSpace(asset.SHA256)
			if sha != "" && !isValidSHA256Hex(sha) {
				sha = ""
			}
			result.DownloadURL = dl
			result.SHA256 = sha
			break
		}
	}
	return result, nil
}

type preparedUpdateJob struct {
	HelperExe     string               `json:"helperExe,omitempty"`
	InstallerPath string               `json:"installerPath,omitempty"`
	Version       string               `json:"version"`
	Job           selfupdate.HelperJob `json:"job"`
}

var (
	updaterStateMu   sync.Mutex
	updaterJobByApp  = make(map[*App]preparedUpdateJob)
	updaterStatusApp = make(map[*App]model.UpdateApplyStatus)
)

func (a *App) releaseUpdaterState() {
	if a == nil {
		return
	}
	updaterStateMu.Lock()
	delete(updaterJobByApp, a)
	delete(updaterStatusApp, a)
	updaterStateMu.Unlock()
}

// GetUpdateCapability 检测当前安装布局，返回自更新能力、方式及（如不支持的）原因/外部升级指引。
func (a *App) GetUpdateCapability() (model.UpdateInstallCapability, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.UpdateInstallCapability{}, err
	}
	exe, err := os.Executable()
	if err != nil {
		return model.UpdateInstallCapability{
			Supported: false,
			Method:    "none",
			Reason:    err.Error(),
		}, nil
	}
	inst, reason := selfupdate.Detect(exe, selfupdate.SystemEnv())
	return selfupdate.Capability(inst, reason), nil
}

// DownloadAndApplyUpdate 拉取更新清单、校验 Ed25519 签名与 SHA256、安全下载与解包，并准备就绪自更新任务。
func (a *App) DownloadAndApplyUpdate() (model.UpdateApplyStatus, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.UpdateApplyStatus{}, err
	}
	exe, err := os.Executable()
	if err != nil {
		return model.UpdateApplyStatus{State: "error", Error: err.Error(), UpdatedAt: time.Now().UnixMilli()}, err
	}
	inst, reason := selfupdate.Detect(exe, selfupdate.SystemEnv())
	return a.downloadAndApplyUpdateWithOptions(
		a.ctx,
		version.Version,
		runtime.GOOS,
		runtime.GOARCH,
		updateManifestURL(),
		inst,
		reason,
		updatesign.ReleasePublicKey(),
	)
}

func (a *App) recordUpdateStatus(st model.UpdateApplyStatus) {
	st.UpdatedAt = time.Now().UnixMilli()
	updaterStateMu.Lock()
	updaterStatusApp[a] = st
	updaterStateMu.Unlock()
	a.emitEvent("update:status", st)
}

func resolveAssetName(asset updatePlatformAsset, downloadURL string) string {
	if name := strings.TrimSpace(asset.Filename); name != "" {
		return filepath.Base(name)
	}
	if u, err := url.Parse(downloadURL); err == nil {
		if base := path.Base(strings.TrimSpace(u.Path)); base != "" && base != "." && base != "/" {
			return base
		}
	}
	return "arcssh-update-package"
}

func findExtractedTargetBinary(extractDir, exeBaseName string) string {
	var fallback string
	_ = filepath.WalkDir(extractDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if exeBaseName != "" && strings.EqualFold(name, exeBaseName) {
			fallback = p
			return fs.SkipAll
		}
		if strings.EqualFold(name, "arcssh") || strings.EqualFold(name, "arcssh.exe") ||
			strings.EqualFold(name, "ArcSSH.exe") || strings.EqualFold(name, "ArcSSH-Dev.exe") {
			if fallback == "" {
				fallback = p
			}
		}
		return nil
	})
	return fallback
}

func (a *App) downloadAndApplyUpdateWithOptions(
	parentCtx context.Context,
	currentVer, goos, goarch, manifestURL string,
	inst selfupdate.Install,
	reason selfupdate.Reason,
	pubKey ed25519.PublicKey,
) (model.UpdateApplyStatus, error) {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	if !isSafeUpdateURL(manifestURL, true) {
		err := errors.New("更新地址仅支持 HTTPS 协议")
		a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Error: err.Error()})
		return model.UpdateApplyStatus{}, err
	}
	manifestParsed, _ := url.Parse(manifestURL)
	manifestIsHTTPS := manifestParsed != nil && strings.EqualFold(manifestParsed.Scheme, "https")

	capInfo := selfupdate.Capability(inst, reason)
	if !capInfo.Supported {
		st := model.UpdateApplyStatus{
			State:     "unsupported",
			Message:   capInfo.Reason,
			Error:     capInfo.Reason,
			UpdatedAt: time.Now().UnixMilli(),
		}
		a.recordUpdateStatus(st)
		return st, errors.New(capInfo.Reason)
	}

	reqCtx, cancelManifest := context.WithTimeout(parentCtx, defaultUpdateCheckTimeout)
	defer cancelManifest()
	httpClient := newUpdateHTTPClient(10*time.Minute, manifestIsHTTPS, 15*time.Second)

	resp, err := doUpdateRequestWithRetry(reqCtx, httpClient, func() (*http.Request, error) {
		req, rErr := http.NewRequestWithContext(reqCtx, http.MethodGet, manifestURL, nil)
		if rErr != nil {
			return nil, rErr
		}
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "ArcSSH/"+currentVer)
		return req, nil
	}, defaultUpdateMaxAttempts)
	if err != nil {
		friendlyErr := formatUpdateRequestError("读取更新清单失败", err)
		a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Error: friendlyErr.Error()})
		return model.UpdateApplyStatus{}, friendlyErr
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return model.UpdateApplyStatus{}, fmt.Errorf("更新服务器返回状态 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxUpdateManifestBytes+1))
	if err != nil {
		friendlyErr := formatUpdateRequestError("读取更新清单失败", err)
		a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Error: friendlyErr.Error()})
		return model.UpdateApplyStatus{}, friendlyErr
	}
	if len(body) > maxUpdateManifestBytes {
		return model.UpdateApplyStatus{}, errors.New("读取更新清单失败或体积超限")
	}

	var m updateManifest
	if err := json.Unmarshal(body, &m); err != nil {
		return model.UpdateApplyStatus{}, fmt.Errorf("解析更新清单失败: %w", err)
	}
	latest := strings.TrimSpace(m.Version)
	if latest == "" {
		latest = strings.TrimPrefix(strings.TrimSpace(m.Tag), "v")
	}
	if latest == "" {
		return model.UpdateApplyStatus{}, errors.New("更新清单缺少版本号")
	}
	if compareSemver(currentVer, latest) >= 0 {
		st := model.UpdateApplyStatus{
			State:     "up_to_date",
			Version:   currentVer,
			Message:   "当前已是最新版本",
			UpdatedAt: time.Now().UnixMilli(),
		}
		a.recordUpdateStatus(st)
		return st, nil
	}

	var matchedAsset *updatePlatformAsset
	for _, key := range platformAssetKeys(goos, goarch) {
		if asset, ok := m.Platforms[key]; ok {
			dl := strings.TrimSpace(asset.URL)
			if dl != "" && isSafeUpdateURL(dl, !manifestIsHTTPS) {
				copyAsset := asset
				matchedAsset = &copyAsset
				break
			}
		}
	}
	if matchedAsset == nil {
		return model.UpdateApplyStatus{}, errors.New("当前平台未提供受支持的更新包")
	}

	assetName := resolveAssetName(*matchedAsset, matchedAsset.URL)
	sig := strings.TrimSpace(matchedAsset.Signature)
	if sig == "" {
		sig = strings.TrimSpace(matchedAsset.Sig)
	}
	if err := updatesign.VerifyMetadata(pubKey, latest, assetName, sig); err != nil {
		a.recordUpdateStatus(model.UpdateApplyStatus{
			State:   "error",
			Version: latest,
			Error:   fmt.Sprintf("更新包签名元数据校验失败: %v", err),
		})
		return model.UpdateApplyStatus{}, fmt.Errorf("更新包签名校验失败: %w", err)
	}

	stageBase := filepath.Join(a.dataDir, "updates", latest)
	if err := os.MkdirAll(stageBase, 0o700); err != nil {
		return model.UpdateApplyStatus{}, err
	}
	pkgPath := filepath.Join(stageBase, assetName)

	a.recordUpdateStatus(model.UpdateApplyStatus{
		State:      "downloading",
		Version:    latest,
		BytesTotal: matchedAsset.Size,
		Message:    "正在下载已签名的更新包",
	})

	dlCtx, cancelDL := context.WithTimeout(parentCtx, 8*time.Minute)
	defer cancelDL()

	var (
		actualSHA string
		written   int64
		total     int64
	)
	buf := make([]byte, 32*1024)
	for dlAttempt := 0; dlAttempt < defaultUpdateMaxAttempts; dlAttempt++ {
		dlResp, dErr := doUpdateRequestWithRetry(dlCtx, httpClient, func() (*http.Request, error) {
			dlReq, rErr := http.NewRequestWithContext(dlCtx, http.MethodGet, matchedAsset.URL, nil)
			if rErr != nil {
				return nil, rErr
			}
			dlReq.Header.Set("User-Agent", "ArcSSH/"+currentVer)
			if dlAttempt > 0 {
				dlReq.Close = true
			}
			return dlReq, nil
		}, defaultUpdateMaxAttempts)
		if dErr != nil {
			friendlyErr := formatUpdateRequestError("下载更新包失败", dErr)
			a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: friendlyErr.Error()})
			return model.UpdateApplyStatus{}, friendlyErr
		}
		if dlResp.StatusCode != http.StatusOK {
			_ = dlResp.Body.Close()
			err := fmt.Errorf("下载更新包失败: HTTP %d", dlResp.StatusCode)
			a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: err.Error()})
			return model.UpdateApplyStatus{}, err
		}

		outFile, oErr := os.OpenFile(pkgPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if oErr != nil {
			_ = dlResp.Body.Close()
			return model.UpdateApplyStatus{}, oErr
		}
		hasher := sha256.New()
		limitedBody := io.LimitReader(dlResp.Body, maxUpdatePackageBytes+1)
		written = 0
		total = matchedAsset.Size
		if total <= 0 && dlResp.ContentLength > 0 {
			total = dlResp.ContentLength
		}

		var readFail error
		for {
			n, rErr := limitedBody.Read(buf)
			if n > 0 {
				written += int64(n)
				if written > maxUpdatePackageBytes {
					_ = outFile.Close()
					_ = dlResp.Body.Close()
					_ = os.Remove(pkgPath)
					err := errors.New("更新包超过 256 MiB 体积上限")
					a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: err.Error()})
					return model.UpdateApplyStatus{}, err
				}
				if _, wErr := outFile.Write(buf[:n]); wErr != nil {
					_ = outFile.Close()
					_ = dlResp.Body.Close()
					_ = os.Remove(pkgPath)
					return model.UpdateApplyStatus{}, wErr
				}
				_, _ = hasher.Write(buf[:n])
				var pct float64
				if total > 0 {
					pct = float64(written) * 100 / float64(total)
				}
				a.recordUpdateStatus(model.UpdateApplyStatus{
					State:      "downloading",
					Version:    latest,
					BytesDone:  written,
					BytesTotal: total,
					Percent:    pct,
					Message:    "正在下载更新包",
				})
			}
			if rErr == io.EOF {
				break
			}
			if rErr != nil {
				readFail = rErr
				break
			}
		}
		_ = outFile.Close()
		_ = dlResp.Body.Close()

		if readFail == nil {
			actualSHA = hex.EncodeToString(hasher.Sum(nil))
			break
		}
		_ = os.Remove(pkgPath)
		if isRetryableUpdateNetErr(readFail) && dlAttempt+1 < defaultUpdateMaxAttempts {
			if sErr := updateRetrySleep(dlCtx, retryDelayForAttempt(dlAttempt)); sErr == nil {
				continue
			}
		}
		friendlyErr := formatUpdateRequestError("下载更新包失败", readFail)
		a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: friendlyErr.Error()})
		return model.UpdateApplyStatus{}, friendlyErr
	}
	if expSHA := strings.TrimSpace(matchedAsset.SHA256); expSHA != "" && !strings.EqualFold(actualSHA, expSHA) {
		_ = os.Remove(pkgPath)
		err := errors.New("更新包 SHA-256 校验不匹配")
		a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: err.Error()})
		return model.UpdateApplyStatus{}, err
	}

	if err := updatesign.VerifyFile(pubKey, pkgPath, latest, assetName, sig); err != nil {
		_ = os.Remove(pkgPath)
		err = fmt.Errorf("更新包文件签名或摘要验证失败: %w", err)
		a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: err.Error()})
		return model.UpdateApplyStatus{}, err
	}

	installerPath := pkgPath
	var stagedExe string
	lowerName := strings.ToLower(assetName)
	if strings.HasSuffix(lowerName, ".zip") || strings.HasSuffix(lowerName, ".tar.gz") || strings.HasSuffix(lowerName, ".tgz") {
		extractDir := filepath.Join(stageBase, "extracted")
		_ = os.RemoveAll(extractDir)
		var exErr error
		if strings.HasSuffix(lowerName, ".zip") {
			exErr = selfupdate.ExtractZip(pkgPath, extractDir)
		} else {
			exErr = selfupdate.ExtractTarGz(pkgPath, extractDir)
		}
		if exErr != nil {
			a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: exErr.Error()})
			return model.UpdateApplyStatus{}, exErr
		}
		stagedExe = findExtractedTargetBinary(extractDir, filepath.Base(inst.Exe))
		if stagedExe != "" {
			installerPath = stagedExe
		}
	}

	var helperExe string
	if inst.Exe != "" && inst.Root != "" && stagedExe != "" {
		if hExe, hErr := selfupdate.StageHelper(inst, filepath.Join(stageBase, "helper")); hErr == nil {
			helperExe = hExe
		}
	}

	prepared := preparedUpdateJob{
		HelperExe:     helperExe,
		InstallerPath: installerPath,
		Version:       latest,
		Job: selfupdate.HelperJob{
			ParentPID: os.Getpid(),
			Install:   inst,
			StagedExe: stagedExe,
			Relaunch:  true,
		},
	}
	if jobBytes, jErr := json.Marshal(prepared); jErr == nil {
		_ = os.WriteFile(filepath.Join(a.dataDir, "updates", "pending_job.json"), jobBytes, 0o600)
	}
	updaterStateMu.Lock()
	updaterJobByApp[a] = prepared
	updaterStateMu.Unlock()

	ready := model.UpdateApplyStatus{
		State:           "ready",
		Version:         latest,
		BytesDone:       written,
		BytesTotal:      total,
		Percent:         100,
		Message:         "更新包已完成签名验证并准备就绪，重启后即可生效",
		InstallerPath:   installerPath,
		RestartRequired: true,
	}
	a.recordUpdateStatus(ready)
	return ready, nil
}

// ApplyUpdateCommand 供桌面入口或用户点击“立即应用更新”时拉起独立更新助手并优雅退出。
func (a *App) ApplyUpdateCommand() error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	updaterStateMu.Lock()
	jobInfo, ok := updaterJobByApp[a]
	updaterStateMu.Unlock()
	if !ok {
		pendingPath := filepath.Join(a.dataDir, "updates", "pending_job.json")
		raw, err := os.ReadFile(pendingPath)
		if err != nil {
			return errors.New("没有已校验准备就绪的更新包")
		}
		if err := json.Unmarshal(raw, &jobInfo); err != nil {
			return err
		}
	}
	if jobInfo.HelperExe == "" || jobInfo.Job.StagedExe == "" {
		return errors.New("当前安装包需由用户手动执行或无便携替换助手")
	}
	jobInfo.Job.ParentPID = os.Getpid()
	pendingPath := filepath.Join(a.dataDir, "updates", "pending_job.json")
	raw, err := json.Marshal(jobInfo)
	if err != nil {
		return err
	}
	if err := os.WriteFile(pendingPath, raw, 0o600); err != nil {
		return err
	}
	if err := selfupdate.LaunchDetached(jobInfo.HelperExe, "--apply-update", pendingPath); err != nil {
		return fmt.Errorf("启动独立更新助手失败: %w", err)
	}
	if a.dialogs.ForceQuit != nil {
		a.dialogs.ForceQuit()
	}
	return nil
}

// HandleApplyUpdateArgs 检查并执行 `--apply-update <pending_job.json>` 子进程更新任务。
func HandleApplyUpdateArgs(args []string) (handled bool, err error) {
	var jobPath string
	for i := 0; i < len(args); i++ {
		arg := strings.TrimSpace(args[i])
		if arg == "--apply-update" && i+1 < len(args) {
			jobPath = strings.TrimSpace(args[i+1])
			break
		}
		if strings.HasPrefix(arg, "--apply-update=") {
			jobPath = strings.TrimSpace(strings.TrimPrefix(arg, "--apply-update="))
			break
		}
	}
	if jobPath == "" {
		return false, nil
	}
	raw, err := os.ReadFile(jobPath)
	if err != nil {
		return true, err
	}
	var prepared preparedUpdateJob
	if err := json.Unmarshal(raw, &prepared); err != nil {
		return true, err
	}
	return true, selfupdate.RunHelperJob(context.Background(), prepared.Job)
}
