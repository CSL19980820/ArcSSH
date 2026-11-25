package sshclient

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"context"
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
	mu      sync.Mutex
	file    string
	pending map[string]*pendingKey
	emit    func(string, any)
}

func NewKnownHosts(dir string, emit func(string, any)) *KnownHosts {
	return &KnownHosts{file: filepath.Join(dir, "known_hosts"), pending: make(map[string]*pendingKey), emit: emit}
}

type trustMode int

const (
	trustExisting trustMode = iota
	trustReturn
	trustWait
)

func (k *KnownHosts) verify(address string, remote net.Addr, key ssh.PublicKey) ([]knownhosts.KnownKey, error) {
	check, err := knownhosts.New(k.file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, &knownhosts.KeyError{}
	}
	if err != nil {
		return nil, err
	}
	err = check(address, remote, key)
	var rejected *knownhosts.KeyError
	if errors.As(err, &rejected) {
		return rejected.Want, err
	}
	return nil, err
}

func (k *KnownHosts) callback(ctx context.Context, h model.HostConfig, mode trustMode) ssh.HostKeyCallback {
	return func(address string, remote net.Addr, key ssh.PublicKey) error {
		k.mu.Lock()
		previous, err := k.verify(address, remote, key)
		var rejected *knownhosts.KeyError
		if !errors.As(err, &rejected) {
			k.mu.Unlock()
			return err
		}
		challenge := model.HostKeyChallenge{
			Host: h.Host, Port: h.Port, KeyType: key.Type(), Fingerprint: ssh.FingerprintSHA256(key), Status: "unknown",
		}
		if len(previous) > 0 {
			challenge.Status = "mismatch"
			challenge.PreviousFingerprint = ssh.FingerprintSHA256(previous[0].Key)
			for _, former := range previous {
				if former.Key.Type() == key.Type() {
					challenge.PreviousFingerprint = ssh.FingerprintSHA256(former.Key)
					break
				}
			}
		}
		if mode == trustExisting {
			k.mu.Unlock()
			return &UntrustedKeyError{Challenge: challenge}
		}
		challenge.ChallengeID = uuid.NewString()
		p := &pendingKey{challenge: challenge, address: address, remote: remote, key: key, expires: time.Now().Add(2 * time.Minute), reply: make(chan bool, 1)}
		for _, entry := range previous {
			p.previous = append(p.previous, ssh.FingerprintSHA256(entry.Key))
		}
		slices.Sort(p.previous)
		k.prune()
		k.pending[challenge.ChallengeID] = p
		k.mu.Unlock()
		k.emit("hostkey:challenge", challenge)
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
	previous, err := k.verify(p.address, p.remote, p.key)
	if err == nil {
		return nil
	}
	var rejected *knownhosts.KeyError
	if !errors.As(err, &rejected) {
		return err
	}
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
	lines := strings.Split(strings.TrimRight(string(data), "\r\n"), "\n")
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
	return store.WriteAtomic(k.file, []byte(strings.Join(lines, "\n")+"\n"))
}
