// Command updatesign manages offline Ed25519 release signing keys, produces the
// SIGNATURES manifest compatible with internal/updatesign, and verifies release
// packages and manifests against either a custom public key or the embedded key.
package main

import (
	"bufio"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"arcssh/internal/updatesign"
)

const (
	privKeyPrefix = "ARCSSH-ED25519-PRIV-V1:"
	pubKeyPrefix  = "ARCSSH-ED25519-PUB-V1:"
)

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "updatesign:", err)
		os.Exit(1)
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	if len(args) < 1 {
		return usageError()
	}
	switch args[0] {
	case "generate":
		return generate(args[1:], stdout, stderr)
	case "sign":
		return signCmd(args[1:], stdout)
	case "verify":
		return verifyCmd(args[1:], stdout)
	case "-h", "--help", "help":
		printUsage(stdout)
		return nil
	default:
		return fmt.Errorf("unknown subcommand %q (expected generate, sign, or verify)", args[0])
	}
}

func usageError() error {
	var b strings.Builder
	printUsage(&b)
	return errors.New(strings.TrimSpace(b.String()))
}

func printUsage(w io.Writer) {
	fmt.Fprint(w, `usage:
  updatesign generate -out PRIV_KEY [-pub-out PUB_KEY]
  updatesign sign -key PRIV_KEY -version VERSION (-dir DIR [-include-manifests] [-out SIGNATURES] | -file FILE)
  updatesign verify -version VERSION -dir DIR [-signatures SIGNATURES] [-pubkey PUB_KEY_OR_HEX]
`)
}

func formatPrivateKey(priv ed25519.PrivateKey, pub ed25519.PublicKey) string {
	return fmt.Sprintf(
		"# ArcSSH Ed25519 Release Signing Private Key (KEEP OFFLINE, NEVER COMMIT)\n"+
			"# PublicKeyHex: %s\n"+
			"%s%s\n",
		hex.EncodeToString(pub),
		privKeyPrefix,
		base64.StdEncoding.EncodeToString(priv),
	)
}

func formatPublicKey(pub ed25519.PublicKey) string {
	return fmt.Sprintf(
		"# ArcSSH Ed25519 Release Public Key\n"+
			"%s%s\n",
		pubKeyPrefix,
		hex.EncodeToString(pub),
	)
}

func parsePrivateKeyText(raw string) (ed25519.PrivateKey, error) {
	var token string
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if token != "" {
			return nil, errors.New("private key contains multiple data lines")
		}
		token = line
	}
	if token == "" {
		return nil, errors.New("empty private key")
	}
	token = strings.TrimPrefix(token, privKeyPrefix)
	token = strings.TrimSpace(token)

	var priv ed25519.PrivateKey
	switch {
	case len(token) == ed25519.PrivateKeySize*2:
		b, err := hex.DecodeString(token)
		if err != nil {
			return nil, fmt.Errorf("invalid hex private key: %w", err)
		}
		priv = ed25519.PrivateKey(b)
	case len(token) == ed25519.SeedSize*2:
		b, err := hex.DecodeString(token)
		if err != nil {
			return nil, fmt.Errorf("invalid hex private seed: %w", err)
		}
		priv = ed25519.NewKeyFromSeed(b)
	default:
		b, err := base64.StdEncoding.DecodeString(token)
		if err != nil {
			return nil, fmt.Errorf("invalid base64 private key: %w", err)
		}
		switch len(b) {
		case ed25519.PrivateKeySize:
			priv = ed25519.PrivateKey(b)
		case ed25519.SeedSize:
			priv = ed25519.NewKeyFromSeed(b)
		default:
			return nil, fmt.Errorf("invalid private key length %d bytes", len(b))
		}
	}
	if len(priv) != ed25519.PrivateKeySize {
		return nil, errors.New("invalid Ed25519 private key length")
	}
	derived := ed25519.NewKeyFromSeed(priv.Seed())
	if !priv.Equal(derived) {
		return nil, errors.New("corrupted Ed25519 private key (seed/public mismatch)")
	}
	return priv, nil
}

func parsePublicKeyText(raw string) (ed25519.PublicKey, error) {
	var token string
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if token != "" {
			return nil, errors.New("public key contains multiple data lines")
		}
		token = line
	}
	if token == "" {
		return nil, errors.New("empty public key")
	}
	token = strings.TrimPrefix(token, pubKeyPrefix)
	token = strings.TrimSpace(token)

	if len(token) == ed25519.PublicKeySize*2 {
		b, err := hex.DecodeString(token)
		if err != nil {
			return nil, fmt.Errorf("invalid hex public key: %w", err)
		}
		return ed25519.PublicKey(b), nil
	}
	b, err := base64.StdEncoding.DecodeString(token)
	if err != nil {
		return nil, fmt.Errorf("invalid public key encoding: %w", err)
	}
	if len(b) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("invalid public key length %d bytes", len(b))
	}
	return ed25519.PublicKey(b), nil
}

func loadPrivateKey(path string) (ed25519.PrivateKey, error) {
	var data []byte
	var err error
	if path == "-" {
		data, err = io.ReadAll(io.LimitReader(os.Stdin, 64<<10))
	} else {
		data, err = os.ReadFile(path)
	}
	if err != nil {
		return nil, err
	}
	return parsePrivateKeyText(string(data))
}

func loadPublicKey(spec string) (ed25519.PublicKey, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return updatesign.ReleasePublicKey(), nil
	}
	if info, err := os.Stat(spec); err == nil && !info.IsDir() {
		raw, readErr := os.ReadFile(spec)
		if readErr != nil {
			return nil, readErr
		}
		return parsePublicKeyText(string(raw))
	}
	return parsePublicKeyText(spec)
}

func generate(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("generate", flag.ContinueOnError)
	flags.SetOutput(stderr)
	outPath := flags.String("out", "", "path to write the private signing key")
	pubPath := flags.String("pub-out", "", "optional path to write the public verification key")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *outPath == "" || flags.NArg() != 0 {
		return errors.New("generate requires -out PRIV_KEY")
	}
	if _, err := os.Stat(*outPath); err == nil {
		return fmt.Errorf("%s already exists; refusing to overwrite private key", *outPath)
	}
	if *pubPath != "" {
		if _, err := os.Stat(*pubPath); err == nil {
			return fmt.Errorf("%s already exists; refusing to overwrite public key", *pubPath)
		}
	}

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	if dir := filepath.Dir(*outPath); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	if err := os.WriteFile(*outPath, []byte(formatPrivateKey(priv, pub)), 0o600); err != nil {
		return err
	}
	if *pubPath != "" {
		if dir := filepath.Dir(*pubPath); dir != "" && dir != "." {
			if err := os.MkdirAll(dir, 0o755); err != nil {
				return err
			}
		}
		if err := os.WriteFile(*pubPath, []byte(formatPublicKey(pub)), 0o644); err != nil {
			return err
		}
	}
	fmt.Fprintf(stderr, "private key written to %s (keep offline and never commit)\n", *outPath)
	fmt.Fprintf(stdout, "%s", formatPublicKey(pub))
	return nil
}

func collectSignTargets(dir string, includeManifests bool) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if name == "SIGNATURES" || strings.HasSuffix(name, ".tmp") || strings.HasSuffix(name, ".sig") {
			continue
		}
		if strings.HasPrefix(name, "ArcSSH-") {
			names = append(names, name)
			continue
		}
		if includeManifests && (name == "SHA256SUMS.txt" || name == "latest.json") {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	if len(names) == 0 {
		return nil, fmt.Errorf("%s contains no release artifacts to sign", dir)
	}
	return names, nil
}

func signCmd(args []string, stdout io.Writer) error {
	flags := flag.NewFlagSet("sign", flag.ContinueOnError)
	keyPath := flags.String("key", "", "private key file (or - for stdin)")
	version := flags.String("version", "", "release version without leading v")
	dir := flags.String("dir", "", "directory holding release packages")
	file := flags.String("file", "", "single file to sign (prints signature envelope to stdout)")
	out := flags.String("out", "", "signatures output path (default DIR/SIGNATURES)")
	includeManifests := flags.Bool("include-manifests", false, "also sign SHA256SUMS.txt and latest.json when present")
	if err := flags.Parse(args); err != nil {
		return err
	}
	ver := strings.TrimPrefix(strings.TrimSpace(*version), "v")
	if *keyPath == "" || ver == "" || flags.NArg() != 0 {
		return errors.New("sign requires -key, -version, and either -dir or -file")
	}
	if (*dir == "" && *file == "") || (*dir != "" && *file != "") {
		return errors.New("specify exactly one of -dir or -file")
	}
	priv, err := loadPrivateKey(*keyPath)
	if err != nil {
		return err
	}

	now := time.Now().UTC()
	if *file != "" {
		f, err := os.Open(*file)
		if err != nil {
			return err
		}
		defer f.Close()
		sig, err := updatesign.Sign(priv, f, ver, filepath.Base(*file), now)
		if err != nil {
			return err
		}
		fmt.Fprintln(stdout, sig)
		return nil
	}

	if *out == "" {
		*out = filepath.Join(*dir, "SIGNATURES")
	}
	names, err := collectSignTargets(*dir, *includeManifests)
	if err != nil {
		return err
	}
	var manifest strings.Builder
	for _, name := range names {
		if strings.ContainsAny(name, "\t\r\n") {
			return fmt.Errorf("invalid artifact filename %q", name)
		}
		f, err := os.Open(filepath.Join(*dir, name))
		if err != nil {
			return err
		}
		sig, signErr := updatesign.Sign(priv, f, ver, name, now)
		closeErr := f.Close()
		if signErr != nil {
			return fmt.Errorf("signing %s: %w", name, signErr)
		}
		if closeErr != nil {
			return closeErr
		}
		fmt.Fprintf(&manifest, "%s\t%s\n", name, sig)
		fmt.Fprintf(stdout, "  signed %s\n", name)
	}
	tmp := *out + ".tmp"
	if err := os.WriteFile(tmp, []byte(manifest.String()), 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, *out); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	fmt.Fprintf(stdout, "wrote %s (%d files)\n", *out, len(names))
	return nil
}

func verifyCmd(args []string, stdout io.Writer) error {
	flags := flag.NewFlagSet("verify", flag.ContinueOnError)
	version := flags.String("version", "", "release version without leading v")
	dir := flags.String("dir", "", "directory holding release artifacts")
	manifestPath := flags.String("signatures", "", "signatures file path (default DIR/SIGNATURES)")
	pubSpec := flags.String("pubkey", "", "public key file or hex/base64 string (default embedded ReleasePublicKey)")
	if err := flags.Parse(args); err != nil {
		return err
	}
	ver := strings.TrimPrefix(strings.TrimSpace(*version), "v")
	if ver == "" || *dir == "" || flags.NArg() != 0 {
		return errors.New("verify requires -version and -dir")
	}
	if *manifestPath == "" {
		*manifestPath = filepath.Join(*dir, "SIGNATURES")
	}
	pub, err := loadPublicKey(*pubSpec)
	if err != nil {
		return err
	}
	f, err := os.Open(*manifestPath)
	if err != nil {
		return err
	}
	defer f.Close()

	seen := make(map[string]bool)
	verified := 0
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		name, sig, ok := strings.Cut(line, "\t")
		if !ok || name == "" || sig == "" {
			return fmt.Errorf("%s: malformed signature entry", *manifestPath)
		}
		if filepath.Base(name) != name || strings.ContainsAny(name, `/\`) {
			return fmt.Errorf("%s: unsafe artifact name %q", *manifestPath, name)
		}
		if seen[name] {
			return fmt.Errorf("%s: duplicate entry for %s", *manifestPath, name)
		}
		seen[name] = true

		target := filepath.Join(*dir, name)
		if err := updatesign.VerifyFile(pub, target, ver, name, sig); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		fmt.Fprintf(stdout, "  verified %s\n", name)
		verified++
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if verified == 0 {
		return fmt.Errorf("%s contains no signatures", *manifestPath)
	}
	fmt.Fprintf(stdout, "verified %d files\n", verified)
	return nil
}
