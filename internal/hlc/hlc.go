package hlc

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	WallDigits    = 12
	CounterDigits = 4
	DeviceDigits  = 8
	StampLength   = WallDigits + 1 + CounterDigits + 1 + DeviceDigits
	MaxCounter    = uint16(0xffff)
	maxWallMs     = int64(0xffffffffffff)

	// MaxFuture bounds how far ahead of the local wall clock a remote HLC stamp
	// may be before Observe rejects it to prevent future-clock poisoning.
	MaxFuture = 7 * 24 * time.Hour
)

var (
	ErrInvalidStamp = errors.New("hlc: invalid stamp format")
	ErrFutureStamp  = errors.New("hlc: remote stamp exceeds maximum future skew")
)

// Stamp is a fixed-width sortable hybrid logical clock timestamp formatted as
// "<12-hex wall_ms>.<4-hex counter>.<8-hex device>".
type Stamp string

func (s Stamp) String() string { return string(s) }

// Valid reports whether s matches "<12 hex>.<4 hex>.<8 hex>" using lowercase hex.
func (s Stamp) Valid() bool {
	_, err := Parse(string(s))
	return err == nil
}

// Parse validates raw and returns a typed Stamp.
func Parse(raw string) (Stamp, error) {
	if len(raw) != StampLength {
		return "", ErrInvalidStamp
	}
	if raw[WallDigits] != '.' || raw[WallDigits+1+CounterDigits] != '.' {
		return "", ErrInvalidStamp
	}
	wallHex := raw[:WallDigits]
	counterHex := raw[WallDigits+1 : WallDigits+1+CounterDigits]
	deviceHex := raw[StampLength-DeviceDigits:]
	if !isLowerHex(wallHex) || !isLowerHex(counterHex) || !isLowerHex(deviceHex) {
		return "", ErrInvalidStamp
	}
	return Stamp(raw), nil
}

// Format builds a canonical Stamp from components.
func Format(wallMs int64, counter uint16, device string) (Stamp, error) {
	if wallMs < 0 || wallMs > maxWallMs {
		return "", fmt.Errorf("%w: wall time out of range", ErrInvalidStamp)
	}
	if len(device) != DeviceDigits || !isLowerHex(device) {
		return "", fmt.Errorf("%w: invalid device id", ErrInvalidStamp)
	}
	return Stamp(fmt.Sprintf("%0*x.%0*x.%s", WallDigits, wallMs, CounterDigits, counter, device)), nil
}

// Compare orders two stamps chronologically by wall time, counter, then device.
// Invalid stamps always sort before valid stamps.
func Compare(a, b Stamp) int {
	pa, errA := Parse(string(a))
	pb, errB := Parse(string(b))
	if errA != nil && errB != nil {
		return strings.Compare(string(a), string(b))
	}
	if errA != nil {
		return -1
	}
	if errB != nil {
		return 1
	}
	return strings.Compare(string(pa), string(pb))
}

func (s Stamp) WallMillis() int64 {
	if _, err := Parse(string(s)); err != nil {
		return 0
	}
	v, err := strconv.ParseInt(string(s[:WallDigits]), 16, 64)
	if err != nil {
		return 0
	}
	return v
}

func (s Stamp) Counter() uint16 {
	if _, err := Parse(string(s)); err != nil {
		return 0
	}
	v, err := strconv.ParseUint(string(s[WallDigits+1:WallDigits+1+CounterDigits]), 16, 16)
	if err != nil {
		return 0
	}
	return uint16(v)
}

func (s Stamp) Device() string {
	if _, err := Parse(string(s)); err != nil {
		return ""
	}
	return string(s[StampLength-DeviceDigits:])
}

func (s Stamp) Time() time.Time {
	if _, err := Parse(string(s)); err != nil {
		return time.Time{}
	}
	return time.UnixMilli(s.WallMillis())
}

// CutoffStamp builds a prefix stamp representing the given instant for pruning comparisons.
func CutoffStamp(t time.Time) Stamp {
	ms := max(int64(0), min(maxWallMs, t.UnixMilli()))
	return Stamp(fmt.Sprintf("%0*x", WallDigits, ms))
}

func isLowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func normalizeDeviceID(device string) string {
	trimmed := strings.ToLower(strings.TrimSpace(device))
	if len(trimmed) == DeviceDigits && isLowerHex(trimmed) {
		return trimmed
	}
	if trimmed != "" {
		sum := sha256.Sum256([]byte(trimmed))
		return hex.EncodeToString(sum[:DeviceDigits/2])
	}
	raw := make([]byte, DeviceDigits/2)
	if _, err := rand.Read(raw); err != nil {
		sum := sha256.Sum256([]byte(fmt.Sprintf("%d", time.Now().UnixNano())))
		return hex.EncodeToString(sum[:DeviceDigits/2])
	}
	return hex.EncodeToString(raw)
}

// Clock generates strictly monotonic HLC stamps immune to wall-clock regressions.
type Clock struct {
	mu      sync.Mutex
	device  string
	wall    int64
	counter uint16
	nowFn   func() time.Time
}

// New creates a new Clock bound to device (auto-generated 8-hex id if empty, or
// hashed to 8-hex if not already an 8-char lowercase hex identifier).
func New(device string) *Clock {
	return &Clock{
		device: normalizeDeviceID(device),
		nowFn:  time.Now,
	}
}

func (c *Clock) Device() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.device
}

func (c *Clock) State() (wallMs int64, counter uint16) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.wall, c.counter
}

// Last returns the serialized "<12-hex>.<4-hex>" clock watermark without device suffix.
func (c *Clock) Last() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return fmt.Sprintf("%0*x.%0*x", WallDigits, c.wall, CounterDigits, c.counter)
}

// Load restores the persisted HLC watermark ("<12-hex>.<4-hex>" or full Stamp).
func (c *Clock) Load(saved string) error {
	trimmed := strings.TrimSpace(saved)
	if trimmed == "" {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	candidate := trimmed
	if len(trimmed) == WallDigits+1+CounterDigits {
		candidate = trimmed + "." + c.device
	}
	parsed, err := Parse(candidate)
	if err != nil {
		return err
	}
	wall := parsed.WallMillis()
	counter := parsed.Counter()
	if wall > c.wall || (wall == c.wall && counter > c.counter) {
		c.wall = wall
		c.counter = counter
	}
	return nil
}

// Next issues a stamp strictly greater than any stamp previously generated or observed.
func (c *Clock) Next() Stamp {
	c.mu.Lock()
	now := c.nowFn()
	c.mu.Unlock()
	return c.NextAt(now)
}

// NextAt issues a stamp at explicit physical time now, remaining monotonic even if now regresses.
func (c *Clock) NextAt(now time.Time) Stamp {
	c.mu.Lock()
	defer c.mu.Unlock()
	wall := max(int64(0), min(maxWallMs, now.UnixMilli()))
	switch {
	case wall > c.wall:
		c.wall = wall
		c.counter = 0
	case c.counter < MaxCounter:
		c.counter++
	default:
		if c.wall < maxWallMs {
			c.wall++
		}
		c.counter = 0
	}
	return Stamp(fmt.Sprintf("%0*x.%0*x.%s", WallDigits, c.wall, CounterDigits, c.counter, c.device))
}

// Acceptable reports whether remote is valid and within MaxFuture of now.
func (c *Clock) Acceptable(remote Stamp, now time.Time) bool {
	parsed, err := Parse(string(remote))
	if err != nil {
		return false
	}
	limit := now.UnixMilli() + MaxFuture.Milliseconds()
	return parsed.WallMillis() <= limit
}

// Observe validates a remote stamp against current time (rejecting stamps further
// than MaxFuture ahead) and advances the local clock past it.
func (c *Clock) Observe(remote Stamp) error {
	c.mu.Lock()
	now := c.nowFn()
	c.mu.Unlock()
	return c.ObserveAt(remote, now)
}

// ObserveAt validates remote against explicit physical time now and advances the clock.
func (c *Clock) ObserveAt(remote Stamp, now time.Time) error {
	parsed, err := Parse(string(remote))
	if err != nil {
		return err
	}
	remoteWall := parsed.WallMillis()
	remoteCounter := parsed.Counter()
	maxAllowed := now.UnixMilli() + MaxFuture.Milliseconds()
	if remoteWall > maxAllowed {
		return fmt.Errorf("%w: remote=%s", ErrFutureStamp, remote)
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if remoteWall > c.wall || (remoteWall == c.wall && remoteCounter > c.counter) {
		c.wall = remoteWall
		c.counter = remoteCounter
	}
	return nil
}
