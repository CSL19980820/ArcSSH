package sync

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strings"
	"time"
)

const (
	defaultSyncFileName  = "arcssh-vault.enc.json"
	maxRemoteBodyBytes   = 64 << 20
	maxPropfindBodyBytes = 64 << 10
	maxGistRawBytes      = 100 << 20
	maxRedirectHops      = 5

	// NoVersion is returned by PullWithTag when a backend holds an object
	// without a version tag (ETag/revision). Passing NoVersion to PushWithTag
	// performs an unconditional PUT.
	NoVersion = "*"
)

var (
	ErrRemoteNotFound = errors.New("remote sync object not found")
	ErrUnauthorized   = errors.New("sync backend refused authentication")
	ErrChanged        = errors.New("remote sync object changed since last read")
	ErrInsecure       = errors.New("insecure http:// sync endpoint is forbidden (use https:// or loopback)")
	ErrTooLarge       = errors.New("sync payload exceeds maximum allowed size")
)

var errDownloadNeedPropfind = errors.New("webdav: redirected download lacks WebDAV ETag; fallback to PROPFIND")

// RemoteBackend abstracts WebDAV, S3-compatible, GitHub Gist, and Gitee Gist storage.
type RemoteBackend interface {
	Pull(ctx context.Context) ([]byte, error)
	Push(ctx context.Context, payload []byte) (gistID string, err error)
	Test(ctx context.Context) error
}

// VersionedBackend extends RemoteBackend with optimistic concurrency tags (ETag / revision).
type VersionedBackend interface {
	RemoteBackend
	PullWithTag(ctx context.Context) (data []byte, tag string, err error)
	PushWithTag(ctx context.Context, payload []byte, previousTag string) (newTag string, gistID string, err error)
}

// CheckAddress requires HTTPS for remote endpoints. Plain HTTP is allowed only
// for loopback addresses (localhost / 127.0.0.1 / ::1) or when allowInsecureHTTP
// is explicitly true. Embedded URL credentials are always rejected.
func CheckAddress(u *url.URL, allowInsecureHTTP bool) error {
	if u == nil || strings.TrimSpace(u.Host) == "" {
		return errors.New("sync endpoint host is required")
	}
	if u.User != nil {
		return errors.New("sync endpoint URL must not embed credentials")
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		if allowInsecureHTTP {
			return nil
		}
		host := u.Hostname()
		if strings.EqualFold(host, "localhost") {
			return nil
		}
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			return nil
		}
		return ErrInsecure
	default:
		return fmt.Errorf("unsupported sync scheme %q (expected https or http)", u.Scheme)
	}
}

// CheckRedirect enforces bounded redirect hops (max 5) and prohibits cross-host
// redirects or HTTPS->HTTP protocol downgrades by default.
func CheckRedirect(allowInsecureHTTP bool) func(req *http.Request, via []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if len(via) > maxRedirectHops {
			return http.ErrUseLastResponse
		}
		if len(via) > 0 {
			if !strings.EqualFold(req.URL.Host, via[0].URL.Host) {
				return http.ErrUseLastResponse
			}
			if strings.EqualFold(via[len(via)-1].URL.Scheme, "https") && strings.EqualFold(req.URL.Scheme, "http") {
				return ErrInsecure
			}
		}
		return CheckAddress(req.URL, allowInsecureHTTP)
	}
}

func protectedHTTPClient(client *http.Client, allowInsecureHTTP bool) *http.Client {
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	copied := *client
	copied.CheckRedirect = CheckRedirect(allowInsecureHTTP)
	return &copied
}

// NewBackend constructs a zero-heavy-dependency backend adapter from SyncConfig and
// its decrypted token/secret string.
func NewBackend(cfg model.SyncConfig, secret string, client *http.Client) (RemoteBackend, error) {
	switch strings.ToLower(strings.TrimSpace(cfg.Provider)) {
	case "webdav":
		return newWebDAVBackend(cfg, secret, client)
	case "s3":
		return newS3Backend(cfg, secret, client)
	case "github-gist":
		return newGistBackend(cfg, secret, client, false)
	case "gitee-gist":
		return newGistBackend(cfg, secret, client, true)
	default:
		return nil, fmt.Errorf("unsupported sync provider %q", cfg.Provider)
	}
}

// ----------------------------------------------------------------------------
// 1. WebDAV Backend (AList / OpenList / Nutstore / Nextcloud / Synology / Apache)
// ----------------------------------------------------------------------------

type webdavBackend struct {
	cfg      model.SyncConfig
	base     *url.URL
	relPath  string
	secret   string
	rawHTTP  *http.Client
	safeHTTP *http.Client
	MaxBytes int64
}

func newWebDAVBackend(cfg model.SyncConfig, secret string, client *http.Client) (*webdavBackend, error) {
	rawEP := strings.TrimSpace(cfg.Endpoint)
	if rawEP == "" {
		return nil, errors.New("WebDAV endpoint URL is required")
	}
	base, err := url.Parse(strings.TrimRight(rawEP, "/"))
	if err != nil || base.Host == "" {
		return nil, fmt.Errorf("invalid WebDAV endpoint %q", cfg.Endpoint)
	}
	if err := CheckAddress(base, cfg.AllowInsecureHTTP); err != nil {
		return nil, err
	}
	rel := path.Clean("/" + strings.TrimSpace(cfg.Path))
	if strings.ContainsAny(cfg.Path, "\x00\r\n") {
		return nil, errors.New("invalid WebDAV target path")
	}
	rel = strings.TrimPrefix(rel, "/")
	if rel == "" {
		rel = defaultSyncFileName
	}
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	return &webdavBackend{
		cfg:      cfg,
		base:     base,
		relPath:  rel,
		secret:   secret,
		rawHTTP:  client,
		safeHTTP: protectedHTTPClient(client, cfg.AllowInsecureHTTP),
		MaxBytes: maxRemoteBodyBytes,
	}, nil
}

func (w *webdavBackend) addressParts(parts ...string) string {
	target := *w.base
	cleanBase := strings.TrimRight(target.Path, "/")
	joined := strings.Join(parts, "/")
	if joined == "" {
		if cleanBase == "" {
			target.Path = "/"
		} else {
			target.Path = cleanBase
		}
		return target.String()
	}
	target.Path = cleanBase + "/" + joined
	return target.String()
}

func (w *webdavBackend) targetURL() string {
	return w.addressParts(strings.Split(w.relPath, "/")...)
}

func (w *webdavBackend) applyAuth(req *http.Request) {
	if w.cfg.Username != "" {
		req.SetBasicAuth(w.cfg.Username, w.secret)
	} else if w.secret != "" {
		req.Header.Set("Authorization", "Bearer "+w.secret)
	}
}

func (w *webdavBackend) do(ctx context.Context, client *http.Client, method, address string, body []byte, headers map[string]string) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, address, reader)
	if err != nil {
		return nil, err
	}
	w.applyAuth(req)
	req.Header.Set("User-Agent", "ArcSSH-Sync/2.0")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if strings.EqualFold(req.Header.Get("Expect"), "100-continue") {
		req.Close = true
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		_ = resp.Body.Close()
		return nil, ErrUnauthorized
	}
	return resp, nil
}

func sameOrigin(left, right *url.URL) bool {
	return left != nil && right != nil &&
		strings.EqualFold(left.Scheme, right.Scheme) &&
		strings.EqualFold(left.Host, right.Host)
}

func (w *webdavBackend) download(ctx context.Context, metadataTag string) (*http.Response, string, error) {
	dlClient := *w.rawHTTP
	external := false
	tag := metadataTag

	dlClient.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > maxRedirectHops {
			return http.ErrUseLastResponse
		}
		if req.URL.User != nil {
			return errors.New("webdav: redirect URL cannot embed credentials")
		}
		if len(via) > 0 && strings.EqualFold(via[len(via)-1].URL.Scheme, "https") && strings.EqualFold(req.URL.Scheme, "http") {
			return ErrInsecure
		}
		if err := CheckAddress(req.URL, w.cfg.AllowInsecureHTTP); err != nil {
			return err
		}
		if !external && req.Response != nil {
			if t := strings.TrimSpace(req.Response.Header.Get("ETag")); t != "" {
				tag = t
			} else if metadataTag != "" {
				tag = metadataTag
			}
		}
		if len(via) > 0 && !sameOrigin(req.URL, via[0].URL) {
			if tag == "" {
				return errDownloadNeedPropfind
			}
			external = true
		}
		if external {
			req.Header.Del("Authorization")
			req.Header.Del("Proxy-Authorization")
			req.Header.Del("Cookie")
			req.Header.Del("Referer")
			dlClient.Jar = nil
		}
		return nil
	}

	resp, err := w.do(ctx, &dlClient, http.MethodGet, w.targetURL(), nil, nil)
	if err != nil {
		return nil, "", err
	}
	if !external {
		if t := strings.TrimSpace(resp.Header.Get("ETag")); t != "" {
			tag = t
		} else if metadataTag != "" {
			tag = metadataTag
		}
	}
	return resp, tag, nil
}

func (w *webdavBackend) fileETag(ctx context.Context) (string, error) {
	body := []byte(`<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>`)
	resp, err := w.do(ctx, w.safeHTTP, "PROPFIND", w.targetURL(), body, map[string]string{
		"Depth":        "0",
		"Content-Type": "application/xml; charset=utf-8",
	})
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	switch resp.StatusCode {
	case http.StatusMultiStatus:
	case http.StatusNotFound:
		return "", ErrRemoteNotFound
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther,
		http.StatusTemporaryRedirect, http.StatusPermanentRedirect,
		http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return "", fmt.Errorf("%w (%s)", errDownloadNeedPropfind, resp.Status)
	default:
		return "", fmt.Errorf("webdav: PROPFIND failed (%s)", resp.Status)
	}

	data, err := io.ReadAll(io.LimitReader(resp.Body, maxPropfindBodyBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > maxPropfindBodyBytes {
		return "", ErrTooLarge
	}

	var props struct {
		XMLName   xml.Name `xml:"DAV: multistatus"`
		Responses []struct {
			Href      string `xml:"DAV: href"`
			PropStats []struct {
				Prop struct {
					Tag string `xml:"DAV: getetag"`
				} `xml:"DAV: prop"`
				Status string `xml:"DAV: status"`
			} `xml:"DAV: propstat"`
		} `xml:"DAV: response"`
	}
	if err := xml.Unmarshal(data, &props); err != nil {
		return "", fmt.Errorf("webdav: invalid PROPFIND XML: %w", err)
	}

	fileURL, err := url.Parse(w.targetURL())
	if err != nil {
		return "", err
	}
	if resp.Request != nil && resp.Request.URL != nil {
		fileURL = resp.Request.URL
	}
	for _, res := range props.Responses {
		if strings.TrimSpace(res.Href) == "" {
			continue
		}
		href, err := url.Parse(strings.TrimSpace(res.Href))
		if err != nil {
			continue
		}
		resolved := fileURL.ResolveReference(href)
		if !sameOrigin(resolved, fileURL) || resolved.Path != fileURL.Path {
			continue
		}
		for _, ps := range res.PropStats {
			fields := strings.Fields(ps.Status)
			tag := strings.TrimSpace(ps.Prop.Tag)
			if len(fields) >= 2 && fields[1] == "200" && tag != "" && !strings.ContainsAny(tag, "\r\n") {
				return tag, nil
			}
		}
	}
	return "", fmt.Errorf("%w (missing <d:getetag>)", errDownloadNeedPropfind)
}

func (w *webdavBackend) Pull(ctx context.Context) ([]byte, error) {
	data, _, err := w.PullWithTag(ctx)
	return data, err
}

func (w *webdavBackend) PullWithTag(ctx context.Context) ([]byte, string, error) {
	resp, tag, err := w.download(ctx, "")
	metadataTag := ""
	if errors.Is(err, errDownloadNeedPropfind) {
		metadataTag, err = w.fileETag(ctx)
		if err == nil {
			resp, tag, err = w.download(ctx, metadataTag)
		}
	}
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()

	switch resp.StatusCode {
	case http.StatusNotFound:
		return nil, "", ErrRemoteNotFound
	case http.StatusOK:
	default:
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, "", fmt.Errorf("WebDAV GET failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	limit := w.MaxBytes
	if limit <= 0 {
		limit = maxRemoteBodyBytes
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, "", err
	}
	if int64(len(data)) > limit {
		return nil, "", ErrTooLarge
	}

	if metadataTag != "" {
		after, afterErr := w.fileETag(ctx)
		if afterErr != nil {
			return nil, "", afterErr
		}
		if after != metadataTag || tag != metadataTag {
			return nil, "", ErrChanged
		}
	}
	if tag == "" {
		tag = NoVersion
	}
	return data, tag, nil
}

func (w *webdavBackend) makeFolders(ctx context.Context) (refused, refusal string, err error) {
	parts := strings.Split(w.relPath, "/")
	for depth := 1; depth < len(parts); depth++ {
		resp, err := w.do(ctx, w.safeHTTP, "MKCOL", w.addressParts(parts[:depth]...), nil, nil)
		if err != nil {
			return "", "", err
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusMethodNotAllowed && refused == "" {
			refused = strings.Join(parts[:depth], "/")
			refusal = resp.Status
		}
	}
	return refused, refusal, nil
}

func (w *webdavBackend) Push(ctx context.Context, payload []byte) (string, error) {
	_, _, err := w.PushWithTag(ctx, payload, NoVersion)
	return "", err
}

func (w *webdavBackend) PushWithTag(ctx context.Context, payload []byte, previousTag string) (string, string, error) {
	limit := w.MaxBytes
	if limit <= 0 {
		limit = maxRemoteBodyBytes
	}
	if int64(len(payload)) > limit {
		return "", "", ErrTooLarge
	}

	refused, refusal, err := w.makeFolders(ctx)
	if err != nil {
		return "", "", err
	}

	headers := map[string]string{
		"Content-Type": "application/json; charset=utf-8",
		"Expect":       "100-continue",
	}
	switch {
	case previousTag == "":
		headers["If-None-Match"] = "*"
	case previousTag == NoVersion:
		// Unconditional overwrite when server provides no tag or after retry fallback.
	case strings.HasPrefix(previousTag, "W/"):
		// Weak ETags never satisfy strong If-Match; translate to WebDAV If header (RFC 4918).
		headers["If"] = "([" + previousTag + "])"
	default:
		headers["If-Match"] = previousTag
	}

	resp, err := w.do(ctx, w.safeHTTP, http.MethodPut, w.targetURL(), payload, headers)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()

	switch {
	case resp.StatusCode == http.StatusPreconditionFailed:
		return "", "", ErrChanged
	case resp.StatusCode == http.StatusConflict && refused != "":
		return "", "", fmt.Errorf("webdav: parent folder %q missing (%s)", refused, refusal)
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return "", "", fmt.Errorf("webdav: unexpected redirect on upload (%s)", resp.Status)
	case resp.StatusCode < 200 || resp.StatusCode >= 300:
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", "", fmt.Errorf("WebDAV PUT failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return strings.TrimSpace(resp.Header.Get("ETag")), "", nil
}

func (w *webdavBackend) Test(ctx context.Context) error {
	resp, err := w.do(ctx, w.safeHTTP, "PROPFIND", w.base.String(), nil, map[string]string{"Depth": "0"})
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	switch resp.StatusCode {
	case http.StatusMultiStatus, http.StatusOK, http.StatusNotFound:
		return nil
	case http.StatusMethodNotAllowed, http.StatusNotImplemented:
		_, _, pullErr := w.PullWithTag(ctx)
		if errors.Is(pullErr, ErrRemoteNotFound) {
			return nil
		}
		return pullErr
	default:
		return fmt.Errorf("webdav: the server answered %s", resp.Status)
	}
}

// ----------------------------------------------------------------------------
// 2. S3-Compatible Backend (PathStyle + VirtualHost, Conditional + HEAD+PUT fallback)
// ----------------------------------------------------------------------------

type s3Backend struct {
	cfg      model.SyncConfig
	base     *url.URL
	bucket   string
	objKey   string
	secret   string
	http     *http.Client
	MaxBytes int64
	nowFn    func() time.Time
}

func newS3Backend(cfg model.SyncConfig, secret string, client *http.Client) (*s3Backend, error) {
	ep := strings.TrimRight(strings.TrimSpace(cfg.Endpoint), "/")
	if ep == "" {
		return nil, errors.New("S3 endpoint URL is required")
	}
	if !strings.Contains(ep, "://") {
		ep = "https://" + ep
	}
	base, err := url.Parse(ep)
	if err != nil || base.Host == "" {
		return nil, fmt.Errorf("invalid S3 endpoint %q", cfg.Endpoint)
	}
	if err := CheckAddress(base, cfg.AllowInsecureHTTP); err != nil {
		return nil, err
	}
	bucket := strings.TrimSpace(cfg.Bucket)
	if bucket == "" || strings.ContainsAny(bucket, "/\\ \x00\r\n") {
		return nil, errors.New("S3 bucket is required")
	}
	cleanKey := path.Clean("/" + strings.TrimSpace(s3ObjKey(cfg)))
	if cleanKey == "/" || strings.ContainsAny(cfg.Path, "\x00\r\n") {
		return nil, errors.New("S3 object key is required")
	}
	objKey := strings.TrimPrefix(cleanKey, "/")
	if objKey == "" {
		objKey = defaultSyncFileName
	}
	return &s3Backend{
		cfg:      cfg,
		base:     base,
		bucket:   bucket,
		objKey:   objKey,
		secret:   secret,
		http:     protectedHTTPClient(client, cfg.AllowInsecureHTTP),
		MaxBytes: maxRemoteBodyBytes,
		nowFn:    time.Now,
	}, nil
}

// helper via SyncConfig
func s3ObjKey(cfg model.SyncConfig) string {
	k := strings.TrimSpace(cfg.Path)
	if k == "" {
		return defaultSyncFileName
	}
	return k
}

func (s *s3Backend) objectURL() *url.URL {
	target := *s.base
	var segments []string
	if prefix := strings.Trim(s.base.Path, "/"); prefix != "" {
		segments = append(segments, strings.Split(prefix, "/")...)
	}
	if s.cfg.S3VirtualHost {
		target.Host = s.bucket + "." + s.base.Host
	} else {
		segments = append(segments, s.bucket)
	}
	segments = append(segments, strings.Split(s.objKey, "/")...)
	escaped := make([]string, len(segments))
	for i, seg := range segments {
		escaped[i] = awsURIEncode(seg)
	}
	target.Path = "/" + strings.Join(segments, "/")
	target.RawPath = "/" + strings.Join(escaped, "/")
	target.RawQuery = ""
	target.Fragment = ""
	return &target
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

	now = now.UTC()
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")
	region := s.region()
	service := "s3"

	payloadHashBytes := sha256.Sum256(payload)
	payloadHash := hex.EncodeToString(payloadHashBytes[:])
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)

	host := req.Host
	if host == "" {
		host = req.URL.Host
	}
	req.Header.Set("Host", host)

	headers := map[string]string{"host": host}
	for name, values := range req.Header {
		lower := strings.ToLower(name)
		if lower == "authorization" || lower == "user-agent" || lower == "content-length" {
			continue
		}
		trimmed := make([]string, len(values))
		for i, v := range values {
			trimmed[i] = strings.Join(strings.Fields(v), " ")
		}
		headers[lower] = strings.Join(trimmed, ",")
	}
	names := make([]string, 0, len(headers))
	for name := range headers {
		names = append(names, name)
	}
	sort.Strings(names)

	var canonicalHeaders strings.Builder
	for _, name := range names {
		canonicalHeaders.WriteString(name + ":" + headers[name] + "\n")
	}
	signedHeaders := strings.Join(names, ";")

	canonicalReq := strings.Join([]string{
		req.Method,
		req.URL.EscapedPath(),
		canonicalS3Query(req),
		canonicalHeaders.String(),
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

func canonicalS3Query(req *http.Request) string {
	query := req.URL.Query()
	pairs := make([]string, 0, len(query))
	for k, vals := range query {
		for _, v := range vals {
			pairs = append(pairs, awsURIEncode(k)+"="+awsURIEncode(v))
		}
	}
	sort.Strings(pairs)
	return strings.Join(pairs, "&")
}

func awsURIEncode(s string) string {
	const hexDigits = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&15])
		}
	}
	return b.String()
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write(data)
	return mac.Sum(nil)
}

func (s *s3Backend) do(ctx context.Context, method string, body []byte, headers map[string]string) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.objectURL().String(), reader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ArcSSH-Sync/2.0")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	now := time.Now
	if s.nowFn != nil {
		now = s.nowFn
	}
	if err := s.signRequest(req, body, now()); err != nil {
		return nil, err
	}
	return s.http.Do(req)
}

type s3ServiceError struct {
	Code    string `xml:"Code"`
	Message string `xml:"Message"`
}

func parseS3Failure(resp *http.Response) (code string, err error) {
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
	var parsed s3ServiceError
	if xml.Unmarshal(data, &parsed) == nil && parsed.Code != "" {
		line := parsed.Code
		if msg := strings.Join(strings.Fields(parsed.Message), " "); msg != "" {
			line += ": " + msg
		}
		return parsed.Code, fmt.Errorf("s3: the server answered %d %s", resp.StatusCode, line)
	}
	return "", fmt.Errorf("s3: the server answered %s", resp.Status)
}

func checkS3Response(resp *http.Response) (code string, err error) {
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		code, detail := parseS3Failure(resp)
		return code, fmt.Errorf("%w (%s)", ErrUnauthorized, strings.TrimPrefix(detail.Error(), "s3: the server answered "))
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return "", fmt.Errorf("s3: the server answered %s", resp.Status)
	case resp.StatusCode >= 400:
		return parseS3Failure(resp)
	}
	return "", nil
}

func s3UnsupportedConditional(resp *http.Response) bool {
	if resp.StatusCode == http.StatusNotImplemented {
		return true
	}
	if resp.StatusCode != http.StatusBadRequest {
		return false
	}
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
	resp.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(data), resp.Body), resp.Body}
	var parsed s3ServiceError
	return xml.Unmarshal(data, &parsed) == nil && parsed.Code == "NotImplemented"
}

func (s *s3Backend) Pull(ctx context.Context) ([]byte, error) {
	data, _, err := s.PullWithTag(ctx)
	return data, err
}

func (s *s3Backend) PullWithTag(ctx context.Context) ([]byte, string, error) {
	resp, err := s.do(ctx, http.MethodGet, nil, nil)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()

	code, err := checkS3Response(resp)
	if resp.StatusCode == http.StatusNotFound && (code == "NoSuchKey" || code == "") {
		return nil, "", ErrRemoteNotFound
	}
	if err != nil {
		return nil, "", err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("s3: the server answered %s", resp.Status)
	}

	limit := s.MaxBytes
	if limit <= 0 {
		limit = maxRemoteBodyBytes
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, "", err
	}
	if int64(len(data)) > limit {
		return nil, "", ErrTooLarge
	}
	tag := strings.TrimSpace(resp.Header.Get("ETag"))
	if tag == "" {
		tag = NoVersion
	}
	return data, tag, nil
}

func (s *s3Backend) Push(ctx context.Context, payload []byte) (string, error) {
	_, _, err := s.PushWithTag(ctx, payload, NoVersion)
	return "", err
}

func (s *s3Backend) PushWithTag(ctx context.Context, payload []byte, previousTag string) (string, string, error) {
	limit := s.MaxBytes
	if limit <= 0 {
		limit = maxRemoteBodyBytes
	}
	if int64(len(payload)) > limit {
		return "", "", ErrTooLarge
	}

	headers := map[string]string{"Content-Type": "application/json"}
	switch {
	case previousTag == "":
		headers["If-None-Match"] = "*"
	case previousTag == NoVersion:
		// Unconditional overwrite fallback
	default:
		headers["If-Match"] = previousTag
	}

	resp, err := s.do(ctx, http.MethodPut, payload, headers)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()

	if previousTag != NoVersion && s3UnsupportedConditional(resp) {
		return s.putAfterHead(ctx, payload, previousTag)
	}
	if resp.StatusCode == http.StatusPreconditionFailed {
		return "", "", ErrChanged
	}
	if previousTag != "" && previousTag != NoVersion && resp.StatusCode == http.StatusNotFound {
		if code, _ := parseS3Failure(resp); code == "NoSuchKey" {
			return "", "", ErrChanged
		}
		return "", "", errors.New("s3: bucket not found")
	}
	if _, err := checkS3Response(resp); err != nil {
		return "", "", err
	}
	return strings.TrimSpace(resp.Header.Get("ETag")), "", nil
}

func (s *s3Backend) putAfterHead(ctx context.Context, payload []byte, previousTag string) (string, string, error) {
	head, err := s.do(ctx, http.MethodHead, nil, nil)
	if err != nil {
		return "", "", err
	}
	_ = head.Body.Close()

	switch {
	case head.StatusCode == http.StatusNotFound && previousTag == "":
	case head.StatusCode == http.StatusNotFound:
		return "", "", ErrChanged
	case previousTag == "" && head.StatusCode == http.StatusOK:
		return "", "", ErrChanged
	case head.StatusCode == http.StatusForbidden || head.StatusCode == http.StatusUnauthorized:
		return "", "", ErrUnauthorized
	case head.StatusCode != http.StatusOK:
		return "", "", fmt.Errorf("s3: HEAD failed (%s)", head.Status)
	case head.StatusCode == http.StatusOK && previousTag != NoVersion && strings.TrimSpace(head.Header.Get("ETag")) != previousTag:
		return "", "", ErrChanged
	}

	resp, err := s.do(ctx, http.MethodPut, payload, map[string]string{"Content-Type": "application/json"})
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()
	if _, err := checkS3Response(resp); err != nil {
		return "", "", err
	}
	return strings.TrimSpace(resp.Header.Get("ETag")), "", nil
}

func (s *s3Backend) Test(ctx context.Context) error {
	resp, err := s.do(ctx, http.MethodGet, nil, map[string]string{"Range": "bytes=0-0"})
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	code, err := checkS3Response(resp)
	switch {
	case resp.StatusCode == http.StatusNotFound && (code == "NoSuchKey" || code == ""):
		return nil
	case resp.StatusCode == http.StatusRequestedRangeNotSatisfiable:
		return nil
	}
	return err
}

// ----------------------------------------------------------------------------
// 3. GitHub Gist & Gitee Gist Backend
// ----------------------------------------------------------------------------

type gistBackend struct {
	cfg    model.SyncConfig
	base   *url.URL
	token  string
	http   *http.Client
	gitee  bool
}

func newGistBackend(cfg model.SyncConfig, token string, client *http.Client, gitee bool) (*gistBackend, error) {
	ep := strings.TrimRight(strings.TrimSpace(cfg.Endpoint), "/")
	if ep == "" {
		if gitee {
			ep = "https://gitee.com/api/v5/gists"
		} else {
			ep = "https://api.github.com/gists"
		}
	}
	base, err := url.Parse(ep)
	if err != nil || base.Host == "" {
		return nil, fmt.Errorf("invalid Gist endpoint %q", ep)
	}
	// Gist strictly forbids plain http:// away from loopback even if AllowInsecureHTTP is true.
	if err := CheckAddress(base, false); err != nil {
		return nil, err
	}
	return &gistBackend{
		cfg:   cfg,
		base:  base,
		token: strings.TrimSpace(token),
		http:  protectedHTTPClient(client, false),
		gitee: gitee,
	}, nil
}

func (g *gistBackend) fileName() string {
	name := strings.TrimLeft(strings.TrimSpace(g.cfg.Path), "/")
	if name == "" {
		return defaultSyncFileName
	}
	return path.Base(name)
}

func (g *gistBackend) resolveToken(ctx context.Context) (string, error) {
	if g.token != "" {
		return g.token, nil
	}
	if g.gitee {
		return "", errors.New("Gitee Gist access token is required")
	}
	// Dynamically invoke `gh auth token` without persisting to disk or struct state.
	return readGHCLIToken(ctx, CLIHost(g.base.String()))
}

func (g *gistBackend) gistURL(id, token string) string {
	u := g.base.String()
	if id != "" {
		u += "/" + url.PathEscape(id)
	}
	if g.gitee && token != "" {
		sep := "?"
		if strings.Contains(u, "?") {
			sep = "&"
		}
		u += sep + "access_token=" + url.QueryEscape(token)
	}
	return u
}

func (g *gistBackend) applyHeaders(req *http.Request, token string) {
	req.Header.Set("User-Agent", "ArcSSH-Sync/2.0")
	if !g.gitee {
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		return
	}
	req.Header.Set("Accept", "application/json")
}

type gistFile struct {
	Content   string `json:"content"`
	Truncated bool   `json:"truncated"`
	Size      int64  `json:"size"`
	RawURL    string `json:"raw_url"`
}

// gistFiles accepts both GitHub's JSON object and Gitee's JSON-encoded string.
type gistFiles map[string]gistFile

func (files *gistFiles) UnmarshalJSON(data []byte) error {
	data = bytes.TrimSpace(data)
	if len(data) == 0 || bytes.Equal(data, []byte("null")) {
		return nil
	}
	if data[0] == '"' {
		var encoded string
		if err := json.Unmarshal(data, &encoded); err != nil {
			return err
		}
		data = bytes.TrimSpace([]byte(encoded))
		if len(data) == 0 || bytes.Equal(data, []byte("null")) {
			return nil
		}
	}
	var parsed map[string]gistFile
	if err := json.Unmarshal(data, &parsed); err != nil {
		return err
	}
	*files = parsed
	return nil
}

// gistHistory accepts both GitHub's commit array and Gitee's opaque string.
type gistHistory []struct {
	Version string `json:"version"`
}

func (history *gistHistory) UnmarshalJSON(data []byte) error {
	data = bytes.TrimSpace(data)
	if len(data) == 0 || bytes.Equal(data, []byte("null")) {
		return nil
	}
	if data[0] == '"' {
		var encoded string
		if err := json.Unmarshal(data, &encoded); err != nil {
			return err
		}
		data = bytes.TrimSpace([]byte(encoded))
		if len(data) == 0 || data[0] != '[' {
			return nil
		}
	}
	if data[0] != '[' {
		return nil
	}
	var parsed []struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return err
	}
	*history = parsed
	return nil
}

type apiGist struct {
	ID        string      `json:"id"`
	UpdatedAt string      `json:"updated_at"`
	History   gistHistory `json:"history"`
	Files     gistFiles   `json:"files"`
	Truncated bool        `json:"truncated"`
}

type gistPayload struct {
	ID          string                     `json:"id,omitempty"`
	Description string                     `json:"description,omitempty"`
	Public      bool                       `json:"public"`
	Files       map[string]gistFileContent `json:"files"`
}

type gistFileContent struct {
	Content string `json:"content"`
}

func decodeGistResponse(r io.Reader) (apiGist, error) {
	data, err := io.ReadAll(io.LimitReader(r, maxGistRawBytes))
	if err != nil {
		return apiGist{}, err
	}
	data = bytes.TrimSpace(data)
	if len(data) > 0 && data[0] == '[' {
		var list []apiGist
		if err := json.Unmarshal(data, &list); err != nil {
			return apiGist{}, err
		}
		if len(list) == 0 {
			return apiGist{}, errors.New("gist response array was empty")
		}
		return list[0], nil
	}
	var g apiGist
	if err := json.Unmarshal(data, &g); err != nil {
		return apiGist{}, err
	}
	return g, nil
}

func contentSHA256Tag(content string) string {
	sum := sha256.Sum256([]byte(content))
	return "sha256:" + hex.EncodeToString(sum[:])
}

func (g *gistBackend) tagForGist(doc apiGist) string {
	if g.gitee {
		if f, ok := doc.Files[g.fileName()]; ok && !f.Truncated && f.Content != "" {
			return contentSHA256Tag(f.Content)
		}
		return ""
	}
	if len(doc.History) > 0 && doc.History[0].Version != "" {
		return doc.History[0].Version
	}
	if doc.UpdatedAt != "" {
		return doc.UpdatedAt
	}
	if f, ok := doc.Files[g.fileName()]; ok && !f.Truncated && f.Content != "" {
		return contentSHA256Tag(f.Content)
	}
	return ""
}

func (g *gistBackend) fetch(ctx context.Context, gistID, token string) (apiGist, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, g.gistURL(gistID, token), nil)
	if err != nil {
		return apiGist{}, false, err
	}
	g.applyHeaders(req, token)
	resp, err := g.http.Do(req)
	if err != nil {
		return apiGist{}, false, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return apiGist{}, false, nil
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return apiGist{}, false, ErrUnauthorized
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return apiGist{}, false, fmt.Errorf("Gist GET failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	doc, err := decodeGistResponse(resp.Body)
	if err != nil {
		return apiGist{}, false, err
	}
	return doc, true, nil
}

func (g *gistBackend) fetchRaw(ctx context.Context, file gistFile, token string) (string, error) {
	if strings.TrimSpace(file.RawURL) == "" {
		return "", ErrTooLarge
	}
	target, err := url.Parse(file.RawURL)
	if err != nil {
		return "", errors.New("gist: invalid raw_url")
	}
	if err := CheckAddress(target, false); err != nil {
		return "", err
	}
	if g.gitee && target.Query().Get("access_token") == "" && (strings.EqualFold(target.Host, g.base.Host) || strings.EqualFold(target.Host, "gitee.com")) && token != "" {
		q := target.Query()
		q.Set("access_token", token)
		target.RawQuery = q.Encode()
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "ArcSSH-Sync/2.0")
	// Never forward GitHub Authorization header to raw_url file host.
	resp, err := g.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return "", ErrUnauthorized
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("gist raw download failed (%d)", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxGistRawBytes+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxGistRawBytes {
		return "", ErrTooLarge
	}
	if file.Size > 0 && int64(len(raw)) != file.Size {
		return "", fmt.Errorf("gist raw download size mismatch: got %d bytes, expected %d", len(raw), file.Size)
	}
	return string(raw), nil
}

func (g *gistBackend) Pull(ctx context.Context) ([]byte, error) {
	data, _, err := g.PullWithTag(ctx)
	return data, err
}

func (g *gistBackend) PullWithTag(ctx context.Context) ([]byte, string, error) {
	token, err := g.resolveToken(ctx)
	if err != nil {
		return nil, "", err
	}
	gistID := strings.TrimSpace(g.cfg.GistID)
	if gistID == "" {
		return nil, "", ErrRemoteNotFound
	}
	doc, found, err := g.fetch(ctx, gistID, token)
	if err != nil {
		return nil, "", err
	}
	if !found {
		return nil, "", ErrRemoteNotFound
	}
	file, ok := doc.Files[g.fileName()]
	if !ok || (strings.TrimSpace(file.Content) == "" && !file.Truncated && !doc.Truncated) {
		return nil, "", ErrRemoteNotFound
	}
	content := file.Content
	if file.Truncated || (doc.Truncated && content == "") {
		content, err = g.fetchRaw(ctx, file, token)
		if err != nil {
			return nil, "", err
		}
	}
	tag := g.tagForGist(doc)
	if tag == "" && content != "" {
		tag = contentSHA256Tag(content)
	}
	if tag == "" {
		tag = NoVersion
	}
	return []byte(content), tag, nil
}

func (g *gistBackend) Push(ctx context.Context, payload []byte) (string, error) {
	_, gistID, err := g.PushWithTag(ctx, payload, NoVersion)
	return gistID, err
}

func (g *gistBackend) PushWithTag(ctx context.Context, payload []byte, previousTag string) (string, string, error) {
	token, err := g.resolveToken(ctx)
	if err != nil {
		return "", "", err
	}
	gistID := strings.TrimSpace(g.cfg.GistID)
	method := http.MethodPost
	if gistID != "" {
		method = http.MethodPatch
		if previousTag != NoVersion {
			doc, found, err := g.fetch(ctx, gistID, token)
			if err != nil {
				return "", "", err
			}
			file, hasFile := doc.Files[g.fileName()]
			curTag := g.tagForGist(doc)
			if curTag == "" && hasFile && (file.Truncated || doc.Truncated) && file.RawURL != "" {
				if rawContent, rErr := g.fetchRaw(ctx, file, token); rErr == nil {
					curTag = contentSHA256Tag(rawContent)
				}
			}
			if previousTag == "" && found && hasFile {
				return "", "", ErrChanged
			}
			if previousTag != "" && (!found || !hasFile || curTag != previousTag) {
				return "", "", ErrChanged
			}
		}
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
		return "", "", err
	}
	req, err := http.NewRequestWithContext(ctx, method, g.gistURL(gistID, token), bytes.NewReader(bodyBytes))
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Content-Type", "application/json")
	g.applyHeaders(req, token)

	resp, err := g.http.Do(req)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return "", "", ErrUnauthorized
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", "", fmt.Errorf("Gist %s failed (%d): %s", method, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	doc, err := decodeGistResponse(resp.Body)
	if err != nil {
		return contentSHA256Tag(string(payload)), gistID, nil
	}
	outID := gistID
	if doc.ID != "" {
		outID = doc.ID
	}
	newTag := g.tagForGist(doc)
	if newTag == "" {
		newTag = contentSHA256Tag(string(payload))
	}
	return newTag, outID, nil
}

func (g *gistBackend) Test(ctx context.Context) error {
	token, err := g.resolveToken(ctx)
	if err != nil {
		return err
	}
	if strings.TrimSpace(g.cfg.GistID) != "" {
		_, _, err := g.PullWithTag(ctx)
		if errors.Is(err, ErrRemoteNotFound) {
			return nil
		}
		return err
	}
	u := g.base.String() + "?per_page=1"
	if g.gitee {
		u += "&access_token=" + url.QueryEscape(token)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	g.applyHeaders(req, token)
	resp, err := g.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return ErrUnauthorized
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("Gist auth test failed (%d)", resp.StatusCode)
	}
	return nil
}
