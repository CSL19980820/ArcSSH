package app

import (
	"arcssh/internal/model"
	"arcssh/internal/selfupdate"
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
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultUpdateManifestURL = "https://github.com/CSL19980820/ArcSSH/releases/latest/download/latest.json"
	maxUpdateManifestBytes   = 1 << 20
	maxUpdatePackageBytes    = 256 << 20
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
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
	defer cancel()
	return checkForUpdatesFromURL(ctx, version.Version, runtime.GOOS, runtime.GOARCH, updateManifestURL())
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
		h := strings.Trim(u.Hostname(), "[]")
		if strings.EqualFold(h, "localhost") {
			return true
		}
		if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
			return true
		}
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

func checkForUpdatesFromURL(ctx context.Context, currentVer, goos, goarch, manifestURL string) (model.UpdateCheckResult, error) {
	if !isSafeUpdateURL(manifestURL, true) {
		return model.UpdateCheckResult{}, errors.New("更新地址仅支持 HTTPS 协议")
	}
	manifestParsed, _ := url.Parse(manifestURL)
	manifestIsHTTPS := manifestParsed != nil && strings.EqualFold(manifestParsed.Scheme, "https")

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, manifestURL, nil)
	if err != nil {
		return model.UpdateCheckResult{}, fmt.Errorf("构建更新请求失败: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "ArcSSH/"+currentVer)

	client := &http.Client{
		Timeout: 10 * time.Second,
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
	resp, err := client.Do(req)
	if err != nil {
		return model.UpdateCheckResult{}, fmt.Errorf("检查更新失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return model.UpdateCheckResult{}, fmt.Errorf("更新服务器返回状态 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxUpdateManifestBytes+1))
	if err != nil {
		return model.UpdateCheckResult{}, fmt.Errorf("读取更新清单失败: %w", err)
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

	reqCtx, cancelManifest := context.WithTimeout(parentCtx, 15*time.Second)
	defer cancelManifest()
	httpClient := &http.Client{
		Timeout: 10 * time.Minute,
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

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, manifestURL, nil)
	if err != nil {
		return model.UpdateApplyStatus{}, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "ArcSSH/"+currentVer)
	resp, err := httpClient.Do(req)
	if err != nil {
		return model.UpdateApplyStatus{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return model.UpdateApplyStatus{}, fmt.Errorf("更新服务器返回状态 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxUpdateManifestBytes+1))
	if err != nil || len(body) > maxUpdateManifestBytes {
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
	dlReq, err := http.NewRequestWithContext(dlCtx, http.MethodGet, matchedAsset.URL, nil)
	if err != nil {
		return model.UpdateApplyStatus{}, err
	}
	dlReq.Header.Set("User-Agent", "ArcSSH/"+currentVer)
	dlResp, err := httpClient.Do(dlReq)
	if err != nil {
		a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: err.Error()})
		return model.UpdateApplyStatus{}, err
	}
	defer dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK {
		err := fmt.Errorf("下载更新包失败: HTTP %d", dlResp.StatusCode)
		a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: err.Error()})
		return model.UpdateApplyStatus{}, err
	}

	outFile, err := os.OpenFile(pkgPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return model.UpdateApplyStatus{}, err
	}
	hasher := sha256.New()
	limitedBody := io.LimitReader(dlResp.Body, maxUpdatePackageBytes+1)
	buf := make([]byte, 32*1024)
	var written int64
	total := matchedAsset.Size
	if total <= 0 && dlResp.ContentLength > 0 {
		total = dlResp.ContentLength
	}
	for {
		n, rErr := limitedBody.Read(buf)
		if n > 0 {
			written += int64(n)
			if written > maxUpdatePackageBytes {
				_ = outFile.Close()
				_ = os.Remove(pkgPath)
				err := errors.New("更新包超过 256 MiB 体积上限")
				a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: err.Error()})
				return model.UpdateApplyStatus{}, err
			}
			if _, wErr := outFile.Write(buf[:n]); wErr != nil {
				_ = outFile.Close()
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
			_ = outFile.Close()
			_ = os.Remove(pkgPath)
			a.recordUpdateStatus(model.UpdateApplyStatus{State: "error", Version: latest, Error: rErr.Error()})
			return model.UpdateApplyStatus{}, rErr
		}
	}
	_ = outFile.Close()

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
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
