package sync

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
)

const (
	defaultSyncFileName = "arcssh-vault.enc.json"
	maxRemoteBodyBytes  = 64 << 20
)

// ErrRemoteNotFound indicates the remote sync object does not exist yet.
var ErrRemoteNotFound = errors.New("remote sync object not found")

// RemoteBackend abstracts WebDAV, S3-compatible, GitHub Gist, and Gitee Gist storage.
type RemoteBackend interface {
	Pull(ctx context.Context) ([]byte, error)
	Push(ctx context.Context, payload []byte) (gistID string, err error)
	Test(ctx context.Context) error
}

// NewBackend constructs a zero-heavy-dependency backend adapter from SyncConfig and
// its decrypted token/secret string.
func NewBackend(cfg model.SyncConfig, secret string, client *http.Client) (RemoteBackend, error) {
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	switch strings.ToLower(strings.TrimSpace(cfg.Provider)) {
	case "webdav":
		return &webdavBackend{cfg: cfg, secret: secret, client: client}, nil
	case "s3":
		return &s3Backend{cfg: cfg, secret: secret, client: client}, nil
	case "github-gist":
		return &gistBackend{cfg: cfg, token: secret, client: client, gitee: false}, nil
	case "gitee-gist":
		return &gistBackend{cfg: cfg, token: secret, client: client, gitee: true}, nil
	default:
		return nil, fmt.Errorf("unsupported sync provider %q", cfg.Provider)
	}
}

// ----------------------------------------------------------------------------
// 1. WebDAV Backend (Nutstore / Nextcloud / Synology / Caddy / Nginx WebDAV)
// ----------------------------------------------------------------------------

type webdavBackend struct {
	cfg    model.SyncConfig
	secret string
	client *http.Client
}

func (w *webdavBackend) targetURL() (string, error) {
	base := strings.TrimRight(strings.TrimSpace(w.cfg.Endpoint), "/")
	if base == "" {
		return "", errors.New("WebDAV endpoint URL is required")
	}
	rel := strings.TrimLeft(strings.TrimSpace(w.cfg.Path), "/")
	if rel == "" {
		rel = defaultSyncFileName
	}
	return base + "/" + rel, nil
}

func (w *webdavBackend) applyAuth(req *http.Request) {
	if w.cfg.Username != "" {
		req.SetBasicAuth(w.cfg.Username, w.secret)
	} else if w.secret != "" {
		req.Header.Set("Authorization", "Bearer "+w.secret)
	}
}

func (w *webdavBackend) Pull(ctx context.Context) ([]byte, error) {
	u, err := w.targetURL()
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	w.applyAuth(req)
	resp, err := w.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrRemoteNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("WebDAV GET failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxRemoteBodyBytes))
}

func (w *webdavBackend) Push(ctx context.Context, payload []byte) (string, error) {
	u, err := w.targetURL()
	if err != nil {
		return "", err
	}
	// Best-effort MKCOL on parent folder when path has subdirectories
	if rel := strings.Trim(strings.TrimSpace(w.cfg.Path), "/"); strings.Contains(rel, "/") {
		parent := path.Dir(rel)
		if parent != "." && parent != "/" {
			mkURL := strings.TrimRight(strings.TrimSpace(w.cfg.Endpoint), "/") + "/" + parent
			if mkReq, mkErr := http.NewRequestWithContext(ctx, "MKCOL", mkURL, nil); mkErr == nil {
				w.applyAuth(mkReq)
				if mkResp, doErr := w.client.Do(mkReq); doErr == nil {
					_ = mkResp.Body.Close()
				}
			}
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPut, u, bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	w.applyAuth(req)
	resp, err := w.client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", fmt.Errorf("WebDAV PUT failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return "", nil
}

func (w *webdavBackend) Test(ctx context.Context) error {
	_, err := w.Pull(ctx)
	if errors.Is(err, ErrRemoteNotFound) {
		return nil
	}
	return err
}

// ----------------------------------------------------------------------------
// 2. S3-Compatible Backend (Minimal Pure-Go AWS Signature V4)
// ----------------------------------------------------------------------------

type s3Backend struct {
	cfg    model.SyncConfig
	secret string // Secret Access Key (Access Key ID stored in cfg.Username)
	client *http.Client
}

func (s *s3Backend) objectURL() (*url.URL, error) {
	ep := strings.TrimRight(strings.TrimSpace(s.cfg.Endpoint), "/")
	if ep == "" {
		return nil, errors.New("S3 endpoint URL is required")
	}
	if !strings.HasPrefix(ep, "http://") && !strings.HasPrefix(ep, "https://") {
		ep = "https://" + ep
	}
	u, err := url.Parse(ep)
	if err != nil {
		return nil, fmt.Errorf("invalid S3 endpoint: %w", err)
	}
	bucket := strings.Trim(strings.TrimSpace(s.cfg.Bucket), "/")
	if bucket == "" {
		return nil, errors.New("S3 bucket is required")
	}
	objKey := strings.TrimLeft(strings.TrimSpace(s.cfg.Path), "/")
	if objKey == "" {
		objKey = defaultSyncFileName
	}
	basePath := strings.TrimRight(u.Path, "/")
	u.Path = basePath + "/" + bucket + "/" + objKey
	return u, nil
}

func (s *s3Backend) region() string {
	r := strings.TrimSpace(s.cfg.Region)
	if r == "" {
		return "us-east-1"
	}
	return r
}

func (s *s3Backend) signRequest(req *http.Request, payload []byte, now time.Time) error {
	accessKey := strings.TrimSpace(s.cfg.Username)
	secretKey := strings.TrimSpace(s.secret)
	if accessKey == "" || secretKey == "" {
		return errors.New("S3 access key (username) and secret key (token) are required")
	}

	amzDate := now.UTC().Format("20060102T150405Z")
	dateStamp := now.UTC().Format("20060102")
	region := s.region()
	service := "s3"

	payloadHashBytes := sha256.Sum256(payload)
	payloadHash := hex.EncodeToString(payloadHashBytes[:])

	req.Header.Set("Host", req.URL.Host)
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)

	canonicalURI := canonicalizeS3Path(req.URL.Path)
	canonicalQuery := req.URL.Query().Encode()
	canonicalHeaders := fmt.Sprintf("host:%s\nx-amz-content-sha256:%s\nx-amz-date:%s\n",
		req.URL.Host, payloadHash, amzDate)
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"

	canonicalReq := strings.Join([]string{
		req.Method,
		canonicalURI,
		canonicalQuery,
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	}, "\n")

	crHash := sha256.Sum256([]byte(canonicalReq))
	scope := fmt.Sprintf("%s/%s/%s/aws4_request", dateStamp, region, service)
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		hex.EncodeToString(crHash[:]),
	}, "\n")

	kDate := hmacSHA256([]byte("AWS4"+secretKey), []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(region))
	kService := hmacSHA256(kRegion, []byte(service))
	kSigning := hmacSHA256(kService, []byte("aws4_request"))
	signature := hex.EncodeToString(hmacSHA256(kSigning, []byte(stringToSign)))

	auth := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		accessKey, scope, signedHeaders, signature)
	req.Header.Set("Authorization", auth)
	return nil
}

func canonicalizeS3Path(p string) string {
	if p == "" {
		return "/"
	}
	parts := strings.Split(p, "/")
	for i, seg := range parts {
		parts[i] = awsURIEncode(seg)
	}
	res := strings.Join(parts, "/")
	if !strings.HasPrefix(res, "/") {
		return "/" + res
	}
	return res
}

func awsURIEncode(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write(data)
	return mac.Sum(nil)
}

func (s *s3Backend) Pull(ctx context.Context) ([]byte, error) {
	u, err := s.objectURL()
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	if err := s.signRequest(req, nil, time.Now()); err != nil {
		return nil, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrRemoteNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("S3 GET failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxRemoteBodyBytes))
}

func (s *s3Backend) Push(ctx context.Context, payload []byte) (string, error) {
	u, err := s.objectURL()
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, u.String(), bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	if err := s.signRequest(req, payload, time.Now()); err != nil {
		return "", err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", fmt.Errorf("S3 PUT failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return "", nil
}

func (s *s3Backend) Test(ctx context.Context) error {
	_, err := s.Pull(ctx)
	if errors.Is(err, ErrRemoteNotFound) {
		return nil
	}
	return err
}

// ----------------------------------------------------------------------------
// 3. GitHub Gist & Gitee Gist Backend
// ----------------------------------------------------------------------------

type gistBackend struct {
	cfg    model.SyncConfig
	token  string
	client *http.Client
	gitee  bool
}

func (g *gistBackend) apiBase() string {
	if ep := strings.TrimRight(strings.TrimSpace(g.cfg.Endpoint), "/"); ep != "" {
		return ep
	}
	if g.gitee {
		return "https://gitee.com/api/v5/gists"
	}
	return "https://api.github.com/gists"
}

func (g *gistBackend) fileName() string {
	name := strings.TrimLeft(strings.TrimSpace(g.cfg.Path), "/")
	if name == "" {
		return defaultSyncFileName
	}
	return path.Base(name)
}

func (g *gistBackend) applyHeaders(req *http.Request) {
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "ArcSSH-Sync/1.0")
	if !g.gitee && g.token != "" {
		req.Header.Set("Authorization", "Bearer "+g.token)
	}
}

func (g *gistBackend) gistURL(id string) string {
	base := g.apiBase()
	u := base
	if id != "" {
		u = base + "/" + url.PathEscape(id)
	}
	if g.gitee && g.token != "" {
		sep := "?"
		if strings.Contains(u, "?") {
			sep = "&"
		}
		u += sep + "access_token=" + url.QueryEscape(g.token)
	}
	return u
}

type gistPayload struct {
	ID          string                      `json:"id,omitempty"`
	Description string                      `json:"description,omitempty"`
	Public      bool                        `json:"public"`
	Files       map[string]gistFileContent  `json:"files"`
}

type gistFileContent struct {
	Content string `json:"content"`
}

func (g *gistBackend) Pull(ctx context.Context) ([]byte, error) {
	if strings.TrimSpace(g.token) == "" {
		return nil, errors.New("Gist access token is required")
	}
	gistID := strings.TrimSpace(g.cfg.GistID)
	if gistID == "" {
		return nil, ErrRemoteNotFound
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, g.gistURL(gistID), nil)
	if err != nil {
		return nil, err
	}
	g.applyHeaders(req)
	resp, err := g.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrRemoteNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("Gist GET failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var gp gistPayload
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxRemoteBodyBytes)).Decode(&gp); err != nil {
		return nil, err
	}
	f, ok := gp.Files[g.fileName()]
	if !ok || strings.TrimSpace(f.Content) == "" {
		return nil, ErrRemoteNotFound
	}
	return []byte(f.Content), nil
}

func (g *gistBackend) Push(ctx context.Context, payload []byte) (string, error) {
	if strings.TrimSpace(g.token) == "" {
		return "", errors.New("Gist access token is required")
	}
	gistID := strings.TrimSpace(g.cfg.GistID)
	method := http.MethodPost
	if gistID != "" {
		method = http.MethodPatch
	}
	bodyObj := gistPayload{
		Description: "ArcSSH End-to-End Encrypted Vault Sync",
		Public:      false,
		Files: map[string]gistFileContent{
			g.fileName(): {Content: string(payload)},
		},
	}
	bodyBytes, err := json.Marshal(bodyObj)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, method, g.gistURL(gistID), bytes.NewReader(bodyBytes))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	g.applyHeaders(req)
	resp, err := g.client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", fmt.Errorf("Gist %s failed (%d): %s", method, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var out struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&out)
	if out.ID != "" {
		return out.ID, nil
	}
	return gistID, nil
}

func (g *gistBackend) Test(ctx context.Context) error {
	if strings.TrimSpace(g.token) == "" {
		return errors.New("Gist access token is required")
	}
	if strings.TrimSpace(g.cfg.GistID) != "" {
		_, err := g.Pull(ctx)
		if errors.Is(err, ErrRemoteNotFound) {
			return nil
		}
		return err
	}
	// Verify token by listing gists (page=1&per_page=1)
	u := g.apiBase() + "?per_page=1"
	if g.gitee {
		u += "&access_token=" + url.QueryEscape(g.token)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	g.applyHeaders(req)
	resp, err := g.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("Gist auth test failed (%d)", resp.StatusCode)
	}
	return nil
}
