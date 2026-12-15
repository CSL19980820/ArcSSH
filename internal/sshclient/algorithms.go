package sshclient

import (
	"arcssh/internal/model"
	"fmt"
	"slices"
	"strings"

	"golang.org/x/crypto/ssh"
)

// Algorithms narrows or widens what an SSH endpoint negotiates. Empty fields keep
// the default secure offer.
type Algorithms struct {
	KeyExchanges []string
	Ciphers      []string
	MACs         []string
	HostKeys     []string
}

// IsZero reports whether no algorithms are overridden.
func (a Algorithms) IsZero() bool {
	return len(a.KeyExchanges)+len(a.Ciphers)+len(a.MACs)+len(a.HostKeys) == 0
}

// CompatibleAlgorithms offers every algorithm x/crypto/ssh implements: secure
// choices first in default preference order, followed by legacy/weak algorithms.
func CompatibleAlgorithms() Algorithms {
	supported, weak := ssh.SupportedAlgorithms(), ssh.InsecureAlgorithms()
	return Algorithms{
		KeyExchanges: slices.Concat(supported.KeyExchanges, weak.KeyExchanges),
		Ciphers:      slices.Concat(supported.Ciphers, weak.Ciphers),
		MACs:         slices.Concat(supported.MACs, weak.MACs),
		HostKeys:     slices.Concat(supported.HostKeys, weak.HostKeys),
	}
}

// DefaultAlgorithms returns the default selectable algorithms (secure choices
// plus diffie-hellman-group14-sha1 for broad baseline SSH compatibility).
func DefaultAlgorithms() Algorithms {
	kex := defaultKeyExchanges()
	config := ssh.Config{KeyExchanges: kex}
	config.SetDefaults()
	kex = slices.DeleteFunc(kex, func(name string) bool { return !slices.Contains(config.KeyExchanges, name) })
	ciphers := []string{
		"aes128-gcm@openssh.com",
		"chacha20-poly1305@openssh.com",
		"aes256-gcm@openssh.com",
		"aes128-ctr",
		"aes192-ctr",
		"aes256-ctr",
	}
	return Algorithms{
		KeyExchanges: kex,
		Ciphers:      ciphers,
		MACs:         config.MACs,
		HostKeys:     ssh.SupportedAlgorithms().HostKeys,
	}
}

func defaultKeyExchanges() []string {
	return append(ssh.SupportedAlgorithms().KeyExchanges, ssh.InsecureKeyExchangeDH14SHA1)
}

// UnknownAlgorithmError identifies a configured algorithm name unsupported by this build.
type UnknownAlgorithmError struct{ Name string }

func (err *UnknownAlgorithmError) Error() string {
	return fmt.Sprintf("sshclient: unsupported SSH algorithm %q", err.Name)
}

// AlgorithmNames splits comma/whitespace separated algorithm lists.
func AlgorithmNames(list string) []string {
	return strings.FieldsFunc(list, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' || r == '\n' })
}

// ParseAlgorithms validates and classifies algorithm names into Algorithms.
func ParseAlgorithms(list string) (Algorithms, error) {
	available := CompatibleAlgorithms()
	var result Algorithms
	type kind struct {
		known  []string
		target *[]string
	}
	kinds := []kind{
		{available.KeyExchanges, &result.KeyExchanges},
		{available.Ciphers, &result.Ciphers},
		{available.MACs, &result.MACs},
		{available.HostKeys, &result.HostKeys},
	}
	for _, name := range AlgorithmNames(list) {
		placed := false
		for _, k := range kinds {
			if slices.Contains(k.known, name) {
				if !slices.Contains(*k.target, name) {
					*k.target = append(*k.target, name)
				}
				placed = true
				break
			}
		}
		if !placed {
			return Algorithms{}, &UnknownAlgorithmError{Name: name}
		}
	}
	return result, nil
}

func weakAlgorithmNames() []string {
	weak := ssh.InsecureAlgorithms()
	return slices.Concat(weak.KeyExchanges, weak.Ciphers, weak.MACs, weak.HostKeys)
}

// IsWeakAlgorithm reports whether name is classified by x/crypto/ssh as having known weaknesses.
func IsWeakAlgorithm(name string) bool {
	return name != "" && slices.Contains(weakAlgorithmNames(), name)
}

// Weak returns any configured algorithms in a that have known weaknesses.
func (a Algorithms) Weak() []string {
	var found []string
	known := weakAlgorithmNames()
	for _, list := range [][]string{a.KeyExchanges, a.Ciphers, a.MACs, a.HostKeys} {
		for _, name := range list {
			if slices.Contains(known, name) && !slices.Contains(found, name) {
				found = append(found, name)
			}
		}
	}
	return found
}

// Negotiated records the algorithms actually agreed upon during handshake.
type Negotiated struct {
	KeyExchange string `json:"keyExchange"`
	HostKey     string `json:"hostKey"`
	Cipher      string `json:"cipher"`
	MAC         string `json:"mac"`
}

func (n Negotiated) String() string {
	parts := []string{n.KeyExchange, n.HostKey, n.Cipher}
	if n.MAC != "" {
		parts = append(parts, n.MAC)
	}
	return strings.Join(parts, " · ")
}

// Weak returns any negotiated algorithms that have known weaknesses.
func (n Negotiated) Weak() []string {
	known := weakAlgorithmNames()
	var found []string
	for _, name := range []string{n.KeyExchange, n.HostKey, n.Cipher, n.MAC} {
		if name != "" && slices.Contains(known, name) && !slices.Contains(found, name) {
			found = append(found, name)
		}
	}
	return found
}

func negotiatedFrom(metadata ssh.ConnMetadata) (Negotiated, bool) {
	reporter, ok := metadata.(ssh.AlgorithmsConnMetadata)
	if !ok {
		return Negotiated{}, false
	}
	agreed := reporter.Algorithms()
	return Negotiated{
		KeyExchange: agreed.KeyExchange,
		HostKey:     agreed.HostKey,
		Cipher:      agreed.Read.Cipher,
		MAC:         agreed.Read.MAC,
	}, true
}

// AlgorithmsForHost builds the algorithm offer for h based on AlgorithmPolicy
// ("", "default", "compatible", "custom") and CustomKex/CustomCiphers/CustomMACs/CustomHostKeys.
func AlgorithmsForHost(h model.HostConfig) (Algorithms, error) {
	policy := strings.ToLower(strings.TrimSpace(h.AlgorithmPolicy))
	switch policy {
	case "", "default":
		return DefaultAlgorithms(), nil
	case "compatible":
		return CompatibleAlgorithms(), nil
	case "custom":
		avail := CompatibleAlgorithms()
		def := DefaultAlgorithms()
		validateList := func(items, known, fallback []string) ([]string, error) {
			if len(items) == 0 {
				return fallback, nil
			}
			var out []string
			for _, raw := range items {
				for _, name := range AlgorithmNames(raw) {
					if !slices.Contains(known, name) {
						return nil, &UnknownAlgorithmError{Name: name}
					}
					if !slices.Contains(out, name) {
						out = append(out, name)
					}
				}
			}
			if len(out) == 0 {
				return fallback, nil
			}
			return out, nil
		}
		kex, err := validateList(h.CustomKex, avail.KeyExchanges, def.KeyExchanges)
		if err != nil {
			return Algorithms{}, err
		}
		ciphers, err := validateList(h.CustomCiphers, avail.Ciphers, def.Ciphers)
		if err != nil {
			return Algorithms{}, err
		}
		macs, err := validateList(h.CustomMACs, avail.MACs, def.MACs)
		if err != nil {
			return Algorithms{}, err
		}
		hostKeys, err := validateList(h.CustomHostKeys, avail.HostKeys, nil)
		if err != nil {
			return Algorithms{}, err
		}
		return Algorithms{
			KeyExchanges: kex,
			Ciphers:      ciphers,
			MACs:         macs,
			HostKeys:     hostKeys,
		}, nil
	default:
		return Algorithms{}, fmt.Errorf("sshclient: unsupported algorithm policy %q", h.AlgorithmPolicy)
	}
}

// hostKeyAlgorithms moves trusted key types in known to the front of wanted
// (or default host key order when wanted is empty) so an existing host prefers
// the key algorithm already trusted in known_hosts.
func hostKeyAlgorithms(known, wanted []string) []string {
	if len(known) == 0 {
		return wanted
	}
	rest := wanted
	if len(rest) == 0 {
		rest = defaultHostKeys()
	}
	var first []string
	for _, name := range known {
		if slices.Contains(rest, name) {
			first = append(first, name)
		}
	}
	if len(first) == 0 && len(wanted) == 0 {
		first = known
	}
	offer := slices.Clone(first)
	for _, name := range rest {
		if !slices.Contains(offer, name) {
			offer = append(offer, name)
		}
	}
	return offer
}

func defaultHostKeys() []string {
	return slices.Concat(ssh.SupportedAlgorithms().HostKeys, ssh.InsecureAlgorithms().HostKeys)
}

func algorithmsForHostKeyType(keyType string) []string {
	if keyType == ssh.KeyAlgoRSA {
		return []string{ssh.KeyAlgoRSASHA512, ssh.KeyAlgoRSASHA256, ssh.KeyAlgoRSA}
	}
	return []string{keyType}
}
