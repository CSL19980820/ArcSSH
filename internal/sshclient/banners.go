package sshclient

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// ErrCommandRefused indicates the remote server or gateway allows interactive
// shell sessions only and refuses auxiliary exec/command channels.
var ErrCommandRefused = errors.New("sshclient: command sessions are not supported on this connection")

const (
	// auxiliaryProbeSettle bounds how long a connection waits for optional
	// probes to report after transport failure.
	auxiliaryProbeSettle = 250 * time.Millisecond
	// auxiliaryProbeWindow bounds how soon after a failed probe a transport close
	// is attributed to probe refusal rather than transient link drop.
	auxiliaryProbeWindow = 3 * time.Second
)

// deviceSoftware names SSH servers on network hardware that expose a vendor
// CLI rather than a POSIX shell.
var deviceSoftware = [...]string{"cisco", "huawei", "h3c", "comware", "vrp", "rosssh", "rgos"}

// singleChannelSoftware names bastion SSH servers known to tear down the
// active interactive shell when a second session channel is opened.
var singleChannelSoftware = [...]string{"bhostssh", "term-sshd", "cloudbility", "cloudlinker"}

// gatewaySoftware names bastion/access proxies that multiplex channels and may
// reject exec channels or bind each transport to a single menu-selected asset.
var gatewaySoftware = [...]string{"jumpserver", "koko", "teleport", "warpgate", "sshportal", "bastion", "osmssh"}

// ptyShellSoftware names direct-session bastion proxies whose banner is not a
// standard OS SSH daemon but whose PTY serves a direct login shell.
var ptyShellSoftware = [...]string{"osmssh"}

// standardImplementation reports whether the server identification string names
// a standard SSH server implementation safe for auxiliary probes and setenv.
func standardImplementation(banner string) bool {
	b := strings.ToLower(banner)
	return strings.Contains(b, "openssh") ||
		strings.Contains(b, "dropbear") ||
		strings.Contains(b, "libssh") ||
		strings.Contains(b, "tailscale") ||
		strings.Contains(b, "orbstack")
}

// DeviceSoftware extracts the server software token after "SSH-2.0-" up to the
// first separator ('-', '_' or space).
func DeviceSoftware(banner string) (string, bool) {
	_, software, ok := strings.Cut(strings.TrimPrefix(strings.TrimSpace(banner), "SSH-"), "-")
	if !ok {
		return "", false
	}
	if cut := strings.IndexAny(software, "-_ "); cut >= 0 {
		software = software[:cut]
	}
	if software == "" {
		return "", false
	}
	return software, true
}

// DeviceBanner reports whether the server identification string belongs to a
// network appliance vendor SSH implementation.
func DeviceBanner(banner string) bool {
	software, ok := DeviceSoftware(banner)
	if !ok {
		return false
	}
	for _, name := range deviceSoftware {
		if strings.EqualFold(software, name) {
			return true
		}
	}
	return false
}

func bannerSoftwareVersion(banner string) (string, bool) {
	_, software, ok := strings.Cut(strings.TrimPrefix(strings.TrimSpace(banner), "SSH-"), "-")
	if !ok {
		return "", false
	}
	if cut := strings.IndexByte(software, ' '); cut >= 0 {
		software = software[:cut]
	}
	return software, software != ""
}

func hasSoftwareToken(software, token string) bool {
	if strings.EqualFold(software, token) {
		return true
	}
	if len(software) > len(token) && strings.EqualFold(software[:len(token)], token) {
		sep := software[len(token)]
		return sep == '-' || sep == '_' || sep == '.'
	}
	return false
}

func bannerHasSoftware(banner string, tokens []string) bool {
	software, ok := bannerSoftwareVersion(banner)
	if !ok {
		return false
	}
	for _, token := range tokens {
		if hasSoftwareToken(software, token) {
			return true
		}
	}
	return false
}

func singleChannelBanner(banner string) bool {
	return bannerHasSoftware(banner, singleChannelSoftware[:])
}

func ptyShellImplementation(banner string) bool {
	return standardImplementation(banner) || bannerHasSoftware(banner, ptyShellSoftware[:])
}

// InteractiveOnlyBanner reports whether the server identification string names
// a network appliance CLI or single-channel bastion that cannot safely accept
// auxiliary exec channels alongside the interactive shell.
func InteractiveOnlyBanner(banner string) bool {
	return DeviceBanner(banner) || singleChannelBanner(banner)
}

// GatewayBanner reports whether the server identification string names an SSH
// bastion/gateway (including Go's default SSH-2.0-Go used by KoKo).
func GatewayBanner(banner string) bool {
	return bannerHasSoftware(banner, gatewaySoftware[:])
}

// auxiliaryProbes tracks optional auxiliary exec sessions opened beside an
// interactive shell to recognize single-channel bastions that drop the
// transport when a second session channel is opened.
type auxiliaryProbes struct {
	mu       sync.Mutex
	inFlight int
	failedAt time.Time
	answered bool
	changed  chan struct{}
}

func newAuxiliaryProbes() *auxiliaryProbes {
	return &auxiliaryProbes{changed: make(chan struct{}, 1)}
}

func (p *auxiliaryProbes) begin() {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.inFlight++
	p.mu.Unlock()
}

func (p *auxiliaryProbes) end(failure error, answered bool) (first bool) {
	if p == nil {
		return false
	}
	p.mu.Lock()
	if p.inFlight > 0 {
		p.inFlight--
	}
	if failure != nil {
		p.failedAt = time.Now()
	}
	if answered && !p.answered {
		p.answered = true
		first = true
	}
	p.mu.Unlock()
	if p.changed != nil {
		select {
		case p.changed <- struct{}{}:
		default:
		}
	}
	return first
}

func (p *auxiliaryProbes) failedRecentlyLocked() bool {
	return !p.answered && !p.failedAt.IsZero() && time.Since(p.failedAt) <= auxiliaryProbeWindow
}

func (p *auxiliaryProbes) settle(limit time.Duration) bool {
	if p == nil {
		return false
	}
	timer := time.NewTimer(limit)
	defer timer.Stop()
	for {
		p.mu.Lock()
		if p.answered {
			p.mu.Unlock()
			return false
		}
		failed, idle := p.failedRecentlyLocked(), p.inFlight == 0
		p.mu.Unlock()
		if failed {
			return true
		}
		if idle {
			return false
		}
		select {
		case <-p.changed:
		case <-timer.C:
			p.mu.Lock()
			failed = p.failedRecentlyLocked()
			p.mu.Unlock()
			return failed
		}
	}
}

func (p *auxiliaryProbes) refused() bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.failedRecentlyLocked()
}

// probeOutcome classifies how an auxiliary probe command ended.
func probeOutcome(ctx, connCtx context.Context, err error) (failure error, answered bool) {
	if err == nil {
		return nil, true
	}
	var exit *ssh.ExitError
	if errors.As(err, &exit) {
		return nil, true
	}
	return probeFailure(ctx, connCtx, err), false
}

func probeFailure(ctx, connCtx context.Context, err error) error {
	if err == nil || errors.Is(err, errAuthCancelled) || errors.Is(err, context.Canceled) {
		return nil
	}
	if ctx != nil && ctx.Err() != nil {
		return nil
	}
	if connCtx != nil && connCtx.Err() != nil {
		return nil
	}
	return err
}

func (c *Connection) probeState() *auxiliaryProbes {
	if c == nil {
		return nil
	}
	c.probeMu.Lock()
	defer c.probeMu.Unlock()
	if c.probes == nil {
		c.probes = newAuxiliaryProbes()
	}
	return c.probes
}

func (c *Connection) beginProbeCommand() {
	c.probeState().begin()
}

func (c *Connection) endProbeCommand(failure error, answered bool) {
	p := c.probeState()
	if p == nil {
		return
	}
	if !answered && failure != nil {
		// Record refusal when no probe has succeeded yet.
		p.end(failure, false)
		return
	}
	if p.end(failure, answered) {
		c.probesAnswered.Store(true)
	}
}

// ProbesRefused reports whether auxiliary exec probes were recently refused on
// this transport (indicating a single-channel gateway/bastion).
func (c *Connection) ProbesRefused() bool {
	if c == nil {
		return false
	}
	return c.probeState().refused()
}

// ProbesAnswered reports whether at least one auxiliary exec probe succeeded.
func (c *Connection) ProbesAnswered() bool {
	return c != nil && c.probesAnswered.Load()
}

// SettleProbeRefusal waits briefly when a transport dies right after an
// auxiliary probe to classify whether probe refusal kicked the session.
func (c *Connection) SettleProbeRefusal(limit time.Duration) bool {
	if c == nil {
		return false
	}
	if limit <= 0 {
		limit = auxiliaryProbeSettle
	}
	return c.probeState().settle(limit)
}

// InteractiveOnlySession reports whether auxiliary exec probes, env requests,
// and separate file transports must be suppressed for this connection.
func (c *Connection) InteractiveOnlySession() bool {
	if c == nil {
		return false
	}
	if c.hostCfg.InteractiveOnly || c.interactiveOnly.Load() {
		return true
	}
	if InteractiveOnlyBanner(c.serverVersion) {
		return true
	}
	return !c.ProbesAnswered() && c.ProbesRefused()
}

// ServerVersion returns the negotiated remote SSH identification banner.
func (c *Connection) ServerVersion() string {
	if c == nil {
		return ""
	}
	return c.serverVersion
}
