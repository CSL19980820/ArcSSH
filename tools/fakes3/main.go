package main

import (
	"crypto/md5"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const maxObjectSize = 64 << 20 // 64 MiB safety limit for in-memory fake S3 objects

// Config configures the lightweight loopback fake S3 server.
type Config struct {
	// Addr must resolve to loopback (default "127.0.0.1:0" for Server, "127.0.0.1:19000" for CLI).
	Addr string
	// AccessKey optionally enforces an exact SigV4 AccessKey; when empty any valid non-empty AccessKey is accepted.
	AccessKey string
	// BaseHost adds an extra base host suffix for VirtualHost parsing (e.g. "s3.internal").
	BaseHost string
	// OnRequest is an optional synchronous hook invoked before locking/handling an authorized request (useful in tests).
	OnRequest func(r *http.Request, bucket, key string)
}

type storedObject struct {
	data        []byte
	etag        string // quoted lowercase hex MD5, e.g. `"d41d8cd98f00b204e9800998ecf8427e"`
	contentType string
	modTime     time.Time
}

// Server is an in-memory, loopback-only S3-compatible HTTP stub implemented solely with the Go standard library.
type Server struct {
	cfg       Config
	baseHosts []string
	listener  net.Listener
	httpSrv   *http.Server

	mu      sync.RWMutex
	objects map[string]map[string]storedObject // bucket -> key -> object
}

// ValidateLoopbackAddr checks that addr binds strictly to a loopback IP (defaulting to 127.0.0.1).
func ValidateLoopbackAddr(addr string) (string, error) {
	addr = strings.TrimSpace(addr)
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "", fmt.Errorf("invalid listen address %q: %w", addr, err)
	}
	if host == "" {
		return "", fmt.Errorf("refusing wildcard bind %q: only 127.0.0.1 loopback is allowed", addr)
	}
	if strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return "", fmt.Errorf("refusing non-loopback listen host %q: only loopback (127.0.0.1) is permitted", host)
	}
	return net.JoinHostPort(ip.String(), port), nil
}

// NewServer starts an in-memory fake S3 server listening strictly on loopback.
func NewServer(cfg Config) (*Server, error) {
	bindAddr, err := ValidateLoopbackAddr(cfg.Addr)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp4", bindAddr)
	if err != nil {
		return nil, err
	}

	baseHosts := []string{"127.0.0.1", "localhost", "s3.local", "s3.test"}
	if bh := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(cfg.BaseHost), ".")); bh != "" {
		baseHosts = append(baseHosts, bh)
	}

	s := &Server{
		cfg:       cfg,
		baseHosts: baseHosts,
		listener:  ln,
		objects:   make(map[string]map[string]storedObject),
	}
	s.httpSrv = &http.Server{
		Handler:           s,
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		if err := s.httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("fakes3 serve error: %v", err)
		}
	}()
	return s, nil
}

// Endpoint returns the base HTTP URL (e.g. "http://127.0.0.1:54321").
func (s *Server) Endpoint() string {
	return "http://" + s.listener.Addr().String()
}

// Addr returns the listener host:port string.
func (s *Server) Addr() string {
	return s.listener.Addr().String()
}

// Close stops the server cleanly.
func (s *Server) Close() error {
	return s.httpSrv.Close()
}

// ServeHTTP handles S3 SigV4 validation, VirtualHost/PathStyle routing, and ETag optimistic locking.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if code, msg := validateSigV4Authorization(r.Header.Get("Authorization"), s.cfg.AccessKey); code != "" {
		writeS3Error(w, http.StatusForbidden, code, msg)
		return
	}

	bucket, key, ok := parseBucketAndKey(r.Host, r.URL.Path, s.baseHosts)
	if !ok || bucket == "" {
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "The specified bucket does not exist.")
		return
	}

	if s.cfg.OnRequest != nil {
		s.cfg.OnRequest(r, bucket, key)
	}

	switch r.Method {
	case http.MethodGet:
		s.handleGet(w, r, bucket, key)
	case http.MethodHead:
		s.handleHead(w, r, bucket, key)
	case http.MethodPut:
		s.handlePut(w, r, bucket, key)
	case http.MethodDelete:
		s.handleDelete(w, r, bucket, key)
	default:
		writeS3Error(w, http.StatusMethodNotAllowed, "MethodNotAllowed", "Unsupported HTTP method.")
	}
}

func (s *Server) handleGet(w http.ResponseWriter, r *http.Request, bucket, key string) {
	if key == "" {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>%s</Name><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>`, xmlEscape(bucket))
		return
	}

	s.mu.RLock()
	obj, exists := s.getLocked(bucket, key)
	s.mu.RUnlock()
	if !exists {
		writeS3Error(w, http.StatusNotFound, "NoSuchKey", "The specified key does not exist.")
		return
	}

	if ifMatch := r.Header.Get("If-Match"); ifMatch != "" && !etagMatchesHeader(ifMatch, obj.etag) {
		writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "At least one pre-condition you specified did not hold.")
		return
	}
	if ifNone := r.Header.Get("If-None-Match"); ifNone != "" && etagMatchesHeader(ifNone, obj.etag) {
		w.Header().Set("ETag", obj.etag)
		w.WriteHeader(http.StatusNotModified)
		return
	}

	ct := obj.contentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("ETag", obj.etag)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Last-Modified", obj.modTime.UTC().Format(http.TimeFormat))

	if rng := strings.TrimSpace(r.Header.Get("Range")); rng != "" {
		start, end, ok := parseByteRange(rng, int64(len(obj.data)))
		if !ok {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(obj.data)))
			writeS3Error(w, http.StatusRequestedRangeNotSatisfiable, "InvalidRange", "The requested range is not satisfiable.")
			return
		}
		slice := obj.data[start : end+1]
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(obj.data)))
		w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(slice)
		return
	}

	w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(obj.data)
}

func (s *Server) handleHead(w http.ResponseWriter, r *http.Request, bucket, key string) {
	if key == "" {
		w.WriteHeader(http.StatusOK)
		return
	}
	s.mu.RLock()
	obj, exists := s.getLocked(bucket, key)
	s.mu.RUnlock()
	if !exists {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	ct := obj.contentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("ETag", obj.etag)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Last-Modified", obj.modTime.UTC().Format(http.TimeFormat))
	w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
	w.WriteHeader(http.StatusOK)
}

func (s *Server) handlePut(w http.ResponseWriter, r *http.Request, bucket, key string) {
	if key == "" {
		w.WriteHeader(http.StatusOK)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxObjectSize+1))
	if err != nil {
		writeS3Error(w, http.StatusBadRequest, "IncompleteBody", err.Error())
		return
	}
	if int64(len(body)) > maxObjectSize {
		writeS3Error(w, http.StatusRequestEntityTooLarge, "EntityTooLarge", "Object exceeds maximum supported size.")
		return
	}

	sum := md5.Sum(body)
	etag := `"` + hex.EncodeToString(sum[:]) + `"`
	ct := r.Header.Get("Content-Type")
	if ct == "" {
		ct = "application/octet-stream"
	}

	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))
	ifNoneMatch := strings.TrimSpace(r.Header.Get("If-None-Match"))

	s.mu.Lock()
	defer s.mu.Unlock()

	cur, exists := s.getLocked(bucket, key)
	if ifNoneMatch != "" {
		if ifNoneMatch == "*" && exists {
			writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "At least one pre-condition you specified did not hold.")
			return
		}
		if exists && etagMatchesHeader(ifNoneMatch, cur.etag) {
			writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "At least one pre-condition you specified did not hold.")
			return
		}
	}
	if ifMatch != "" {
		if !exists || !etagMatchesHeader(ifMatch, cur.etag) {
			writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "At least one pre-condition you specified did not hold.")
			return
		}
	}

	bkt := s.objects[bucket]
	if bkt == nil {
		bkt = make(map[string]storedObject)
		s.objects[bucket] = bkt
	}
	copied := make([]byte, len(body))
	copy(copied, body)
	bkt[key] = storedObject{
		data:        copied,
		etag:        etag,
		contentType: ct,
		modTime:     time.Now().UTC(),
	}

	w.Header().Set("ETag", etag)
	w.WriteHeader(http.StatusOK)
}

func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request, bucket, key string) {
	if key == "" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	ifMatch := strings.TrimSpace(r.Header.Get("If-Match"))

	s.mu.Lock()
	defer s.mu.Unlock()

	cur, exists := s.getLocked(bucket, key)
	if ifMatch != "" && (!exists || !etagMatchesHeader(ifMatch, cur.etag)) {
		writeS3Error(w, http.StatusPreconditionFailed, "PreconditionFailed", "At least one pre-condition you specified did not hold.")
		return
	}
	if bkt := s.objects[bucket]; bkt != nil {
		delete(bkt, key)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) getLocked(bucket, key string) (storedObject, bool) {
	bkt := s.objects[bucket]
	if bkt == nil {
		return storedObject{}, false
	}
	obj, ok := bkt[key]
	return obj, ok
}

// parseBucketAndKey supports both VirtualHost (<bucket>.<baseHost>/<key>) and PathStyle (/<bucket>/<key>).
func parseBucketAndKey(rawHost, urlPath string, baseHosts []string) (bucket string, key string, ok bool) {
	hostOnly := strings.ToLower(strings.TrimSuffix(stripHostPort(rawHost), "."))
	cleanPath := strings.TrimPrefix(urlPath, "/")

	for _, bh := range baseHosts {
		if bh == "" {
			continue
		}
		if hostOnly == bh {
			return splitPathBucketKey(cleanPath)
		}
		suffix := "." + bh
		if strings.HasSuffix(hostOnly, suffix) {
			sub := strings.TrimSuffix(hostOnly, suffix)
			if sub != "" {
				return sub, cleanPath, true
			}
		}
	}
	return splitPathBucketKey(cleanPath)
}

func stripHostPort(hostport string) string {
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		return h
	}
	return hostport
}

func splitPathBucketKey(cleanPath string) (string, string, bool) {
	if cleanPath == "" {
		return "", "", false
	}
	parts := strings.SplitN(cleanPath, "/", 2)
	if len(parts) == 1 {
		return parts[0], "", true
	}
	return parts[0], parts[1], true
}

// validateSigV4Authorization verifies AWS4-HMAC-SHA256 header format, credential scope, and AccessKey.
func validateSigV4Authorization(authHeader, expectedAccessKey string) (code string, msg string) {
	authHeader = strings.TrimSpace(authHeader)
	if authHeader == "" {
		return "AccessDenied", "Missing SigV4 Authorization header."
	}
	const prefix = "AWS4-HMAC-SHA256 "
	if !strings.HasPrefix(authHeader, prefix) {
		return "AuthorizationHeaderMalformed", "Authorization header must use AWS4-HMAC-SHA256."
	}

	params := make(map[string]string)
	rest := strings.TrimSpace(strings.TrimPrefix(authHeader, prefix))
	for _, part := range strings.Split(rest, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		kv := strings.SplitN(part, "=", 2)
		if len(kv) != 2 {
			return "AuthorizationHeaderMalformed", "Malformed SigV4 authorization parameter."
		}
		k := strings.TrimSpace(kv[0])
		v := strings.TrimSpace(kv[1])
		params[k] = v
	}

	cred, okCred := params["Credential"]
	signedHeaders, okSH := params["SignedHeaders"]
	sig, okSig := params["Signature"]
	if !okCred || !okSH || !okSig || signedHeaders == "" {
		return "AuthorizationHeaderMalformed", "SigV4 header missing Credential, SignedHeaders, or Signature."
	}

	credParts := strings.Split(cred, "/")
	if len(credParts) != 5 {
		return "AuthorizationHeaderMalformed", "SigV4 Credential must have 5 slash-separated segments."
	}
	accessKey, dateStr, region, service, terminator := credParts[0], credParts[1], credParts[2], credParts[3], credParts[4]
	if accessKey == "" || strings.ContainsAny(accessKey, " \t\r\n") {
		return "InvalidAccessKeyId", "SigV4 AccessKey must be non-empty."
	}
	if expectedAccessKey != "" && subtle.ConstantTimeCompare([]byte(accessKey), []byte(expectedAccessKey)) != 1 {
		return "InvalidAccessKeyId", "The AWS Access Key Id you provided does not exist in our records."
	}
	if len(dateStr) != 8 || !isAllDigits(dateStr) {
		return "AuthorizationHeaderMalformed", "SigV4 Credential date must be YYYYMMDD."
	}
	if region == "" {
		return "AuthorizationHeaderMalformed", "SigV4 Credential region must be non-empty."
	}
	if service != "s3" || terminator != "aws4_request" {
		return "AuthorizationHeaderMalformed", "SigV4 Credential scope must target s3/aws4_request."
	}
	if !isHex64(sig) {
		return "SignatureDoesNotMatch", "SigV4 Signature must be 64 hexadecimal characters."
	}
	return "", ""
}

func isAllDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return len(s) > 0
}

func isHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !isHex {
			return false
		}
	}
	return true
}

func etagMatchesHeader(headerVal, objectETag string) bool {
	normObj := normalizeETag(objectETag)
	for _, token := range strings.Split(headerVal, ",") {
		t := strings.TrimSpace(token)
		if t == "*" {
			return true
		}
		if normObj != "" && normalizeETag(t) == normObj {
			return true
		}
	}
	return false
}

func normalizeETag(s string) string {
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "W/")
	s = strings.TrimPrefix(s, "w/")
	s = strings.Trim(s, `"`)
	return strings.ToLower(strings.TrimSpace(s))
}

func parseByteRange(header string, size int64) (start int64, end int64, ok bool) {
	if size <= 0 || !strings.HasPrefix(strings.ToLower(header), "bytes=") {
		return 0, 0, false
	}
	spec := strings.TrimSpace(header[len("bytes="):])
	if idx := strings.IndexByte(spec, ','); idx >= 0 {
		spec = strings.TrimSpace(spec[:idx])
	}
	dash := strings.IndexByte(spec, '-')
	if dash < 0 {
		return 0, 0, false
	}
	left := strings.TrimSpace(spec[:dash])
	right := strings.TrimSpace(spec[dash+1:])
	if left == "" {
		// Suffix range: bytes=-N
		n, err := strconv.ParseInt(right, 10, 64)
		if err != nil || n <= 0 {
			return 0, 0, false
		}
		if n > size {
			n = size
		}
		return size - n, size - 1, true
	}
	s, err := strconv.ParseInt(left, 10, 64)
	if err != nil || s < 0 || s >= size {
		return 0, 0, false
	}
	if right == "" {
		return s, size - 1, true
	}
	e, err := strconv.ParseInt(right, 10, 64)
	if err != nil || e < s {
		return 0, 0, false
	}
	if e >= size {
		e = size - 1
	}
	return s, e, true
}

func writeS3Error(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>%s</Code><Message>%s</Message></Error>`, xmlEscape(code), xmlEscape(message))
}

func xmlEscape(s string) string {
	repl := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")
	return repl.Replace(s)
}

func main() {
	addr := flag.String("addr", "127.0.0.1:19000", "loopback listen address (127.0.0.1:<port>)")
	accessKey := flag.String("access-key", os.Getenv("FAKES3_ACCESS_KEY"), "optional expected SigV4 AccessKey")
	baseHost := flag.String("base-host", os.Getenv("FAKES3_BASE_HOST"), "optional extra base host for VirtualHost mode")
	flag.Parse()

	srv, err := NewServer(Config{
		Addr:      *addr,
		AccessKey: *accessKey,
		BaseHost:  *baseHost,
	})
	if err != nil {
		log.Fatalf("fakes3 failed to start: %v", err)
	}
	defer func() { _ = srv.Close() }()

	fmt.Printf("FakeS3 listening on %s\n", srv.Endpoint())

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	<-sigCh
}
