package lock

import (
	"arcssh/internal/paths"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/argon2"
)

const (
	lockFileName      = "applock.json"
	minPasswordLen    = 4
	maxPasswordLen    = 256
	defaultArgonTime  = uint32(3)
	defaultArgonMemKB = uint32(64 * 1024)
	defaultArgonPar   = uint8(4)
	defaultHashLen    = uint32(32)
	saltSize          = 16
	maxBackoff        = 5 * time.Minute
)

var (
	ErrLocked           = errors.New("application is locked")
	ErrInvalidPassword  = errors.New("invalid master password")
	ErrRateLimited      = errors.New("too many failed attempts, please try again later")
	ErrPasswordTooShort = fmt.Errorf("master password must be at least %d characters", minPasswordLen)
	ErrNotEnabled       = errors.New("app lock is not enabled")
)

// Status represents the public non-sensitive lock state safe to send to UI/MCP.
type Status struct {
	Enabled            bool  `json:"enabled"`
	Locked             bool  `json:"locked"`
	IdleTimeoutMin     int   `json:"idleTimeoutMin"`
	FailedAttempts     int   `json:"failedAttempts"`
	LockedUntil        int64 `json:"lockedUntil"`
	BiometricSupported bool  `json:"biometricSupported"`
}

type persistedConfig struct {
	Version        int    `json:"version"`
	Enabled        bool   `json:"enabled"`
	Algorithm      string `json:"algorithm"`
	Time           uint32 `json:"time"`
	MemoryKB       uint32 `json:"memoryKB"`
	Threads        uint8  `json:"threads"`
	SaltB64        string `json:"salt"`
	HashB64        string `json:"hash"`
	IdleTimeoutMin int    `json:"idleTimeoutMin"`
	UpdatedAt      int64  `json:"updatedAt"`
}

// Manager enforces Go-side master password hashing (Argon2id), exponential
// backoff, and idle auto-lock without ever exposing password hashes to UI.
type Manager struct {
	mu             sync.Mutex
	dataDir        string
	cfg            persistedConfig
	locked         bool
	failedAttempts int
	lockedUntil    time.Time
	lastActivity   time.Time
	now            func() time.Time
	onStateChange  func(Status)
	biometricCheck func() bool
	stopCh         chan struct{}
	stopOnce       sync.Once
}

// Open initializes an AppLock manager backed by <DataDir>/applock.json.
// If dataDir is empty, it uses paths.ResolveDataDir().
func Open(dataDir string, onStateChange func(Status)) (*Manager, error) {
	dir := strings.TrimSpace(dataDir)
	if dir == "" {
		res, err := paths.ResolveDataDir()
		if err != nil {
			return nil, fmt.Errorf("resolve data dir for app lock: %w", err)
		}
		dir = res.Dir
	} else {
		dir = filepath.Clean(dir)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}

	m := &Manager{
		dataDir:        dir,
		now:            time.Now,
		onStateChange:  onStateChange,
		biometricCheck: detectBiometricSupport,
		stopCh:         make(chan struct{}),
	}
	m.lastActivity = m.now()

	if err := m.loadLocked(); err != nil {
		return nil, err
	}
	// If app lock is enabled on disk, always start in locked state on cold launch.
	if m.cfg.Enabled && m.cfg.HashB64 != "" {
		m.locked = true
	}

	go m.idleWatchLoop()
	return m, nil
}

// Close stops background idle monitoring.
func (m *Manager) Close() {
	m.stopOnce.Do(func() {
		close(m.stopCh)
	})
}

func (m *Manager) filePath() string {
	return filepath.Join(m.dataDir, lockFileName)
}

func (m *Manager) loadLocked() error {
	raw, err := os.ReadFile(m.filePath())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read app lock config: %w", err)
	}
	var cfg persistedConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return fmt.Errorf("parse app lock config: %w", err)
	}
	m.cfg = cfg
	return nil
}

func (m *Manager) saveLocked(cfg persistedConfig) error {
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(m.dataDir, ".applock-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if runtime.GOOS != "windows" {
		_ = tmp.Chmod(0600)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, m.filePath()); err != nil {
		// On Windows os.Rename may fail when destination exists on older FS layers.
		_ = os.Remove(m.filePath())
		if err2 := os.Rename(tmpName, m.filePath()); err2 != nil {
			return err
		}
	}
	cleanup = false
	m.cfg = cfg
	return nil
}

func (m *Manager) statusLocked() Status {
	var lockedUntilMs int64
	if !m.lockedUntil.IsZero() && m.lockedUntil.After(m.now()) {
		lockedUntilMs = m.lockedUntil.UnixMilli()
	}
	bio := false
	if m.biometricCheck != nil {
		bio = m.biometricCheck()
	}
	return Status{
		Enabled:            m.cfg.Enabled && m.cfg.HashB64 != "",
		Locked:             m.cfg.Enabled && m.cfg.HashB64 != "" && m.locked,
		IdleTimeoutMin:     m.cfg.IdleTimeoutMin,
		FailedAttempts:     m.failedAttempts,
		LockedUntil:        lockedUntilMs,
		BiometricSupported: bio,
	}
}

func (m *Manager) emitStatus(st Status) {
	if m.onStateChange != nil {
		m.onStateChange(st)
	}
}

// Status returns the current lock status (never includes password salt/hash).
func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.checkIdleLocked()
	return m.statusLocked()
}

// IsLocked reports whether the application is currently locked.
func (m *Manager) IsLocked() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.checkIdleLocked()
	return m.cfg.Enabled && m.cfg.HashB64 != "" && m.locked
}

// Guard returns ErrLocked when the application is locked, suitable for guarding
// App, MCP, and SSHBridge endpoints.
func (m *Manager) Guard() error {
	if m == nil {
		return nil
	}
	if m.IsLocked() {
		return ErrLocked
	}
	return nil
}

// TouchActivity refreshes the idle timer when unlocked.
func (m *Manager) TouchActivity() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.locked {
		m.lastActivity = m.now()
	}
}

// Lock immediately locks the application if app lock is enabled.
func (m *Manager) Lock() (Status, error) {
	m.mu.Lock()
	if !m.cfg.Enabled || m.cfg.HashB64 == "" {
		st := m.statusLocked()
		m.mu.Unlock()
		return st, ErrNotEnabled
	}
	changed := !m.locked
	m.locked = true
	st := m.statusLocked()
	m.mu.Unlock()
	if changed {
		m.emitStatus(st)
	}
	return st, nil
}

// Setup configures or updates the master password and idle timeout.
// When app lock is already enabled, currentPassword must match before changing.
func (m *Manager) Setup(currentPassword, newPassword string, idleTimeoutMin int) (Status, error) {
	if len(newPassword) < minPasswordLen {
		return m.Status(), ErrPasswordTooShort
	}
	if len(newPassword) > maxPasswordLen {
		return m.Status(), fmt.Errorf("master password exceeds %d characters", maxPasswordLen)
	}
	if idleTimeoutMin < 0 {
		idleTimeoutMin = 0
	}

	m.mu.Lock()
	if m.cfg.Enabled && m.cfg.HashB64 != "" {
		if err := m.verifyLocked(currentPassword); err != nil {
			st := m.statusLocked()
			m.mu.Unlock()
			return st, err
		}
	}

	salt := make([]byte, saltSize)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		st := m.statusLocked()
		m.mu.Unlock()
		return st, err
	}
	hash := deriveArgon2id(newPassword, salt, defaultArgonTime, defaultArgonMemKB, defaultArgonPar)
	defer clear(hash)

	next := persistedConfig{
		Version:        1,
		Enabled:        true,
		Algorithm:      "argon2id",
		Time:           defaultArgonTime,
		MemoryKB:       defaultArgonMemKB,
		Threads:        defaultArgonPar,
		SaltB64:        base64.StdEncoding.EncodeToString(salt),
		HashB64:        base64.StdEncoding.EncodeToString(hash),
		IdleTimeoutMin: idleTimeoutMin,
		UpdatedAt:      m.now().UnixMilli(),
	}
	if err := m.saveLocked(next); err != nil {
		st := m.statusLocked()
		m.mu.Unlock()
		return st, err
	}
	m.locked = false
	m.failedAttempts = 0
	m.lockedUntil = time.Time{}
	m.lastActivity = m.now()
	st := m.statusLocked()
	m.mu.Unlock()
	m.emitStatus(st)
	return st, nil
}

// SetIdleTimeout updates the auto-lock timeout without changing password (must be unlocked).
func (m *Manager) SetIdleTimeout(idleTimeoutMin int) (Status, error) {
	if idleTimeoutMin < 0 {
		idleTimeoutMin = 0
	}
	m.mu.Lock()
	if !m.cfg.Enabled || m.cfg.HashB64 == "" {
		st := m.statusLocked()
		m.mu.Unlock()
		return st, ErrNotEnabled
	}
	if m.locked {
		st := m.statusLocked()
		m.mu.Unlock()
		return st, ErrLocked
	}
	next := m.cfg
	next.IdleTimeoutMin = idleTimeoutMin
	next.UpdatedAt = m.now().UnixMilli()
	if err := m.saveLocked(next); err != nil {
		st := m.statusLocked()
		m.mu.Unlock()
		return st, err
	}
	m.lastActivity = m.now()
	st := m.statusLocked()
	m.mu.Unlock()
	m.emitStatus(st)
	return st, nil
}

// Disable verifies the master password and disables app lock, deleting stored hash.
func (m *Manager) Disable(currentPassword string) (Status, error) {
	m.mu.Lock()
	if !m.cfg.Enabled || m.cfg.HashB64 == "" {
		st := m.statusLocked()
		m.mu.Unlock()
		return st, nil
	}
	if err := m.verifyLocked(currentPassword); err != nil {
		st := m.statusLocked()
		m.mu.Unlock()
		return st, err
	}
	next := persistedConfig{
		Version:   1,
		Enabled:   false,
		UpdatedAt: m.now().UnixMilli(),
	}
	if err := m.saveLocked(next); err != nil {
		st := m.statusLocked()
		m.mu.Unlock()
		return st, err
	}
	m.locked = false
	m.failedAttempts = 0
	m.lockedUntil = time.Time{}
	st := m.statusLocked()
	m.mu.Unlock()
	m.emitStatus(st)
	return st, nil
}

// Unlock verifies the master password on the Go side with exponential backoff.
func (m *Manager) Unlock(password string) (Status, error) {
	m.mu.Lock()
	if !m.cfg.Enabled || m.cfg.HashB64 == "" {
		m.locked = false
		st := m.statusLocked()
		m.mu.Unlock()
		return st, nil
	}
	if err := m.verifyLocked(password); err != nil {
		st := m.statusLocked()
		m.mu.Unlock()
		m.emitStatus(st)
		return st, err
	}
	m.locked = false
	m.failedAttempts = 0
	m.lockedUntil = time.Time{}
	m.lastActivity = m.now()
	st := m.statusLocked()
	m.mu.Unlock()
	m.emitStatus(st)
	return st, nil
}

// UnlockVerified unlocks after an authoritative OS-level biometric check (Windows Hello /
// Touch ID / Android BiometricPrompt) has already succeeded.
func (m *Manager) UnlockVerified() Status {
	m.mu.Lock()
	m.locked = false
	m.failedAttempts = 0
	m.lockedUntil = time.Time{}
	m.lastActivity = m.now()
	st := m.statusLocked()
	m.mu.Unlock()
	m.emitStatus(st)
	return st
}

func (m *Manager) verifyLocked(password string) error {
	now := m.now()
	if !m.lockedUntil.IsZero() && now.Before(m.lockedUntil) {
		return fmt.Errorf("%w (retry in %ds)", ErrRateLimited, int(m.lockedUntil.Sub(now).Seconds())+1)
	}
	salt, err := base64.StdEncoding.DecodeString(m.cfg.SaltB64)
	if err != nil || len(salt) == 0 {
		return errors.New("corrupted app lock salt")
	}
	expected, err := base64.StdEncoding.DecodeString(m.cfg.HashB64)
	if err != nil || len(expected) == 0 {
		return errors.New("corrupted app lock hash")
	}
	t := m.cfg.Time
	mem := m.cfg.MemoryKB
	par := m.cfg.Threads
	if t == 0 {
		t = defaultArgonTime
	}
	if mem == 0 {
		mem = defaultArgonMemKB
	}
	if par == 0 {
		par = defaultArgonPar
	}
	actual := deriveArgon2id(password, salt, t, mem, par)
	defer clear(actual)

	if subtle.ConstantTimeCompare(actual, expected) == 1 {
		return nil
	}
	m.failedAttempts++
	if delay := backoffDuration(m.failedAttempts); delay > 0 {
		m.lockedUntil = now.Add(delay)
	}
	return ErrInvalidPassword
}

func deriveArgon2id(password string, salt []byte, timeCost, memKB uint32, threads uint8) []byte {
	return argon2.IDKey([]byte(password), salt, timeCost, memKB, threads, defaultHashLen)
}

func backoffDuration(attempts int) time.Duration {
	if attempts < 3 {
		return 0
	}
	// 3 -> 5s, 4 -> 10s, 5 -> 20s, 6 -> 40s, 7 -> 80s, 8 -> 160s, >=9 -> 300s
	shift := attempts - 3
	if shift > 6 {
		shift = 6
	}
	d := 5 * time.Second * time.Duration(1<<shift)
	if d > maxBackoff {
		return maxBackoff
	}
	return d
}

func (m *Manager) checkIdleLocked() bool {
	if !m.cfg.Enabled || m.cfg.HashB64 == "" || m.locked || m.cfg.IdleTimeoutMin <= 0 {
		return false
	}
	timeout := time.Duration(m.cfg.IdleTimeoutMin) * time.Minute
	if m.now().Sub(m.lastActivity) >= timeout {
		m.locked = true
		return true
	}
	return false
}

func (m *Manager) idleWatchLoop() {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case <-ticker.C:
			m.mu.Lock()
			becameLocked := m.checkIdleLocked()
			var st Status
			if becameLocked {
				st = m.statusLocked()
			}
			m.mu.Unlock()
			if becameLocked {
				m.emitStatus(st)
			}
		}
	}
}

func detectBiometricSupport() bool {
	switch runtime.GOOS {
	case "darwin", "windows", "android":
		return true
	default:
		return false
	}
}
