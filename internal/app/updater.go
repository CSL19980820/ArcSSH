package app

import (
	"arcssh/internal/model"
	"arcssh/internal/version"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	defaultUpdateManifestURL = "https://github.com/CSL19980820/ArcSSH/releases/latest/download/latest.json"
	maxUpdateManifestBytes   = 1 << 20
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
	Filename string `json:"filename"`
	URL      string `json:"url"`
	SHA256   string `json:"sha256"`
	Size     int64  `json:"size"`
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
