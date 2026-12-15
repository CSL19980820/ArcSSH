package sshclient

import (
	khpkg "arcssh/internal/knownhosts"
	"arcssh/internal/model"
	"arcssh/internal/store"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

type pendingKey struct {
	challenge model.HostKeyChallenge
	address   string
	remote    net.Addr
	key       ssh.PublicKey
	previous  []string
	expires   time.Time
	reply     chan bool
}

type UntrustedKeyError struct {
	Challenge model.HostKeyChallenge
}

func (e *UntrustedKeyError) Error() string {
	return fmt.Sprintf("SSH host key %s for %s", e.Challenge.Status, net.JoinHostPort(e.Challenge.Host, strconv.Itoa(e.Challenge.Port)))
}

type KnownHosts struct {
	mu            sync.RWMutex
	file          string
	mgr           *khpkg.File
	pending       map[string]*pendingKey
	emit          func(string, any)
	cachedCheck   ssh.HostKeyCallback
	cachedModTime time.Time
	cachedSize    int64
	cachedValid   bool
}

func NewKnownHosts(dir string, emit func(string, any)) *KnownHosts {
	p := filepath.Join(dir, "known_hosts")
	return &KnownHosts{
		file:    p,
		mgr:     khpkg.New(p),
		pending: make(map[string]*pendingKey),
		emit:    emit,
	}
}

// Manager returns the underlying CAS-protected known_hosts file manager.
func (k *KnownHosts) Manager() *khpkg.File {
	if k == nil {
		return nil
	}
	return k.mgr
}

// ListEntries returns all parseable entries from known_hosts as DTO models.
func (k *KnownHosts) ListEntries() ([]model.KnownHostEntry, error) {
	if k == nil || k.mgr == nil {
		return nil, nil
	}
	return k.mgr.ListModels()
}

// DeleteEntries atomically deletes entries by stable ID using CAS validation and
// refreshes the verification cache.
func (k *KnownHosts) DeleteEntries(ids ...string) error {
	if k == nil || k.mgr == nil || len(ids) == 0 {
		return nil
	}
	khIDs := make([]khpkg.ID, len(ids))
	for i, id := range ids {
		khIDs[i] = khpkg.ID(id)
	}
	if err := k.mgr.DeleteIDs(khIDs...); err != nil {
		return err
	}
	k.mu.Lock()
	k.cachedCheck = nil
	k.cachedValid = false
	_, _ = k.loadCacheLocked(true)
	k.mu.Unlock()
	return nil
}

type trustMode int

const (
	trustExisting trustMode = iota
	trustReturn
	trustWait
)

func verifyWithCheck(check ssh.HostKeyCallback, address string, remote net.Addr, key ssh.PublicKey) ([]knownhosts.KnownKey, error) {
	err := check(address, knownHostsRemote(remote), key)
	var rejected *knownhosts.KeyError
	if errors.As(err, &rejected) {
		return rejected.Want, err
	}
	return nil, err
}

// knownHostsRemote strips IPv6 link-local zone names when they prevent
// net.SplitHostPort from parsing remote.String() (e.g. Windows adapter names
// containing square brackets like "%Example VPN Adapter [0123]").
func knownHostsRemote(remote net.Addr) net.Addr {
	if remote == nil {
		return nil
	}
	if _, _, err := net.SplitHostPort(remote.String()); err == nil {
		return remote
	}
	tcp, ok := remote.(*net.TCPAddr)
	if !ok || tcp.Zone == "" {
		return remote
	}
	withoutZone := *tcp
	withoutZone.Zone = ""
	return &withoutZone
}

func isCertificatePublicKey(key ssh.PublicKey) bool {
	if key == nil {
		return false
	}
	if _, ok := key.(*ssh.Certificate); ok {
		return true
	}
	return strings.HasSuffix(key.Type(), "-cert-v01@openssh.com")
}

// PreferredHostKeyAlgorithms returns host key signature algorithms already
// trusted for address in known_hosts (with RSA keys expanded to SHA-2 variants).
func (k *KnownHosts) PreferredHostKeyAlgorithms(address string) []string {
	if k == nil || k.file == "" {
		return nil
	}
	data, err := os.ReadFile(k.file)
	if err != nil {
		return nil
	}
	want := knownhosts.Normalize(address)
	var algs []string
	for len(data) > 0 {
		marker, hosts, key, _, rest, err := ssh.ParseKnownHosts(data)
		if err != nil {
			// Skip unparseable lines cleanly rather than aborting the whole file.
			nl := slices.Index(data, '\n')
			if nl < 0 {
				break
			}
			data = data[nl+1:]
			continue
		}
		data = rest
		if marker != "" {
			continue
		}
		matched := false
		for _, pattern := range hosts {
			if pattern == want || hashedKnownHostMatches(pattern, want) {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		for _, alg := range algorithmsForHostKeyType(key.Type()) {
			if !slices.Contains(algs, alg) {
				algs = append(algs, alg)
			}
		}
	}
	return algs
}

func hashedKnownHostMatches(pattern, host string) bool {
	parts := strings.Split(pattern, "|")
	if len(parts) != 4 || parts[0] != "" || parts[1] != "1" {
		return false
	}
	salt, err := base64.StdEncoding.DecodeString(parts[2])
	if err != nil {
		return false
	}
	want, err := base64.StdEncoding.DecodeString(parts[3])
	if err != nil {
		return false
	}
	mac := hmac.New(sha1.New, salt)
	mac.Write([]byte(host))
	return hmac.Equal(mac.Sum(nil), want)
}

func (k *KnownHosts) cachedCheckerRLocked() (ssh.HostKeyCallback, bool, error) {
	info, err := os.Stat(k.file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if k.cachedValid && info.Size() == k.cachedSize && info.ModTime().Equal(k.cachedModTime) {
		return k.cachedCheck, true, nil
	}
	return nil, false, nil
}

func (k *KnownHosts) loadCacheLocked(force bool) (ssh.HostKeyCallback, error) {
	info, err := os.Stat(k.file)
	if errors.Is(err, os.ErrNotExist) {
		k.cachedCheck = nil
		k.cachedValid = false
		return nil, os.ErrNotExist
	}
	if err != nil {
		return nil, err
	}
	if !force && k.cachedValid && info.Size() == k.cachedSize && info.ModTime().Equal(k.cachedModTime) {
		return k.cachedCheck, nil
	}
	check, err := knownhosts.New(k.file)
	if err != nil {
		k.cachedCheck = nil
		k.cachedValid = false
		return nil, err
	}
	k.cachedCheck = check
	k.cachedModTime = info.ModTime()
	k.cachedSize = info.Size()
	k.cachedValid = true
	return check, nil
}

func downgradeHostCert(key ssh.PublicKey) ssh.PublicKey {
	if cert, ok := key.(*ssh.Certificate); ok && cert.Key != nil {
		return cert.Key
	}
	return key
}

func isRevokedKeyErr(err error) bool {
	var revoked *knownhosts.RevokedError
	return errors.As(err, &revoked)
}

func (k *KnownHosts) verifyWithCertFallback(check ssh.HostKeyCallback, address string, remote net.Addr, key ssh.PublicKey) ([]knownhosts.KnownKey, ssh.PublicKey, error) {
	prev, err := verifyWithCheck(check, address, remote, key)
	if err == nil {
		return prev, key, nil
	}
	if !isCertificatePublicKey(key) || isRevokedKeyErr(err) {
		return prev, key, err
	}
	// Unknown or uncertified host certificate: downgrade to the embedded host key
	// so users can trust/verify the underlying host public key and fingerprint.
	plain := downgradeHostCert(key)
	prevPlain, plainErr := verifyWithCheck(check, address, remote, plain)
	if plainErr == nil {
		return prevPlain, plain, nil
	}
	return prevPlain, plain, plainErr
}

func (k *KnownHosts) verifyLocked(address string, remote net.Addr, key ssh.PublicKey) ([]knownhosts.KnownKey, ssh.PublicKey, error) {
	check, err := k.loadCacheLocked(false)
	if errors.Is(err, os.ErrNotExist) {
		return nil, downgradeHostCert(key), &knownhosts.KeyError{}
	}
	if err != nil {
		return nil, downgradeHostCert(key), err
	}
	return k.verifyWithCertFallback(check, address, remote, key)
}

func (k *KnownHosts) callback(ctx context.Context, h model.HostConfig, mode trustMode) ssh.HostKeyCallback {
	return func(address string, remote net.Addr, key ssh.PublicKey) error {
		normalizedRemote := knownHostsRemote(remote)
		k.mu.RLock()
		check, hit, statErr := k.cachedCheckerRLocked()
		k.mu.RUnlock()
		if statErr != nil {
			return statErr
		}
		if hit {
			_, _, err := k.verifyWithCertFallback(check, address, normalizedRemote, key)
			if err == nil {
				return nil
			}
			var rejected *knownhosts.KeyError
			if !errors.As(err, &rejected) {
				return err
			}
		}

		k.mu.Lock()
		previous, effectiveKey, err := k.verifyLocked(address, normalizedRemote, key)
		var rejected *knownhosts.KeyError
		if err == nil {
			k.mu.Unlock()
			return nil
		}
		if !errors.As(err, &rejected) {
			k.mu.Unlock()
			return err
		}
		challenge := model.HostKeyChallenge{
			Host: h.Host, Port: h.Port, KeyType: effectiveKey.Type(), Fingerprint: ssh.FingerprintSHA256(effectiveKey), Status: "unknown",
		}
		if len(previous) > 0 {
			for _, former := range previous {
				if former.Key.Type() == effectiveKey.Type() {
					challenge.Status = "mismatch"
					challenge.PreviousFingerprint = ssh.FingerprintSHA256(former.Key)
					break
				}
			}
			// Also report mismatch if existing trusted keys exist even when only type changed
			if challenge.Status != "mismatch" {
				challenge.Status = "mismatch"
				challenge.PreviousFingerprint = ssh.FingerprintSHA256(previous[0].Key)
			}
		}
		if mode == trustExisting {
			k.mu.Unlock()
			return &UntrustedKeyError{Challenge: challenge}
		}
		challenge.ChallengeID = uuid.NewString()
		p := &pendingKey{challenge: challenge, address: address, remote: normalizedRemote, key: effectiveKey, expires: time.Now().Add(2 * time.Minute), reply: make(chan bool, 1)}
		for _, entry := range previous {
			p.previous = append(p.previous, ssh.FingerprintSHA256(entry.Key))
		}
		slices.Sort(p.previous)
		k.prune()
		k.pending[challenge.ChallengeID] = p
		k.mu.Unlock()
		if k.emit != nil {
			k.emit("hostkey:challenge", challenge)
		}
		if mode == trustReturn {
			return &UntrustedKeyError{Challenge: challenge}
		}
		defer func() {
			k.mu.Lock()
			delete(k.pending, challenge.ChallengeID)
			k.mu.Unlock()
		}()
		select {
		case accepted := <-p.reply:
			if accepted {
				return nil
			}
			return errors.New("SSH host key rejected")
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (k *KnownHosts) prune() {
	now := time.Now()
	for id, p := range k.pending {
		if now.After(p.expires) {
			delete(k.pending, id)
		}
	}
}

func (k *KnownHosts) Respond(id string, accept bool) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.prune()
	p, ok := k.pending[id]
	if !ok {
		return fmt.Errorf("host key challenge %q expired or already answered", id)
	}
	if accept {
		if err := k.persist(p); err != nil {
			return err
		}
	}
	delete(k.pending, id)
	p.reply <- accept
	return nil
}

func (k *KnownHosts) persist(p *pendingKey) error {
	previous, effectiveKey, err := k.verifyLocked(p.address, p.remote, p.key)
	if err == nil {
		return nil
	}
	var rejected *knownhosts.KeyError
	if !errors.As(err, &rejected) {
		return err
	}
	p.key = effectiveKey
	fingerprints := make([]string, 0, len(previous))
	for _, entry := range previous {
		fingerprints = append(fingerprints, ssh.FingerprintSHA256(entry.Key))
	}
	slices.Sort(fingerprints)
	if !slices.Equal(p.previous, fingerprints) {
		return errors.New("known host keys changed while awaiting approval")
	}
	data, err := os.ReadFile(k.file)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var lines []string
	if len(data) > 0 {
		lines = strings.Split(strings.TrimRight(string(data), "\r\n"), "\n")
	}
	normalize := knownhosts.Normalize(p.address)
	for _, prior := range previous {
		if prior.Key.Type() != p.key.Type() {
			continue
		}
		line := prior.Line - 1
		if line < 0 || line >= len(lines) {
			return errors.New("known_hosts changed while awaiting approval")
		}
		fields := strings.Fields(lines[line])
		if len(fields) == 0 {
			continue
		}
		names := strings.Split(fields[0], ",")
		index := slices.Index(names, normalize)
		if index < 0 {
			if len(names) == 1 && strings.HasPrefix(names[0], "|1|") {
				lines[line] = ""
				continue
			}
			return errors.New("cannot replace a wildcard or certified known host entry")
		}
		names = slices.Delete(names, index, index+1)
		if len(names) == 0 {
			lines[line] = ""
			continue
		}
		fields[0] = strings.Join(names, ",")
		lines[line] = strings.Join(fields, " ")
	}
	lines = slices.DeleteFunc(lines, func(line string) bool { return line == "" })
	lines = append(lines, knownhosts.Line([]string{p.address}, p.key))
	if err := store.WriteAtomic(k.file, []byte(strings.Join(lines, "\n")+"\n")); err != nil {
		return err
	}
	if _, err := k.loadCacheLocked(true); err != nil {
		k.cachedCheck = nil
		k.cachedValid = false
	}
	return nil
}
