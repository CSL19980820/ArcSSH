//go:build darwin

package crypto

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

const (
	keychainService        = "com.arcssh.desktop"
	keychainAccount        = "vault-master-key"
	darwinKeychainTimeout  = 30 * time.Second
)

func protectPlatform(plain string) (string, error) {
	key, _, err := acquireMasterKey(true)
	if err != nil {
		return "", err
	}
	defer clear(key)
	return protectGCM(plain, key)
}

func unprotectDPAPI(string) (string, error) {
	return "", errors.New("dpapi ciphertext can only be decrypted on Windows; please export JSON on Windows first")
}

type darwinKeychainBackend struct{}

func (darwinKeychainBackend) load() ([]byte, error) {
	return readMacKeychainStrict()
}

func (darwinKeychainBackend) store(key []byte) error {
	return writeMacKeychainStrict(key)
}

func (darwinKeychainBackend) delete() error {
	return deleteMacKeychain()
}

func resolvePlatformMasterKey(allowCreate bool) ([]byte, error) {
	dir, err := resolveKeyDir()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("ARCSSH_KEYSTORE")), "file") {
		return resolveKeyWithBackend(dir, allowCreate, false, fileKeyBackend{dir: dir})
	}
	// Never overwrite or fall back to file key on Keychain denial/lock/timeout.
	return resolveKeyWithBackend(dir, allowCreate, false, darwinKeychainBackend{})
}

func resetPlatformMasterKey() error {
	dir, err := resolveKeyDir()
	if err != nil {
		return err
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("ARCSSH_KEYSTORE")), "file") {
		return fileKeyBackend{dir: dir}.delete()
	}
	return errors.Join(darwinKeychainBackend{}.delete(), fileKeyBackend{dir: dir}.delete())
}

func readMacKeychainStrict() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), darwinKeychainTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, "/usr/bin/security", "find-generic-password", "-s", keychainService, "-a", keychainAccount, "-w")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	defer clear(stdout.Bytes())

	if err != nil {
		return nil, classifyDarwinSecurityErr(err, stderr.String(), errors.Is(ctx.Err(), context.DeadlineExceeded))
	}
	key, decErr := decodeMasterKeyHex(stdout.String())
	if decErr != nil {
		// Corrupted entry in Keychain must NOT be misclassified as not-found and overwritten.
		return nil, fmt.Errorf("%w: invalid key format in macOS Keychain: %v", ErrKeystoreDenied, decErr)
	}
	return key, nil
}

// writeMacKeychainStrict writes the key via `security -i` without `-U` so an
// existing entry is never silently overwritten.
func writeMacKeychainStrict(key []byte) error {
	hexBuf := make([]byte, hex.EncodedLen(len(key)))
	hex.Encode(hexBuf, key)
	defer clear(hexBuf)

	var stdin bytes.Buffer
	stdin.WriteString("add-generic-password -s ")
	stdin.WriteString(keychainService)
	stdin.WriteString(" -a ")
	stdin.WriteString(keychainAccount)
	stdin.WriteString(" -w ")
	stdin.Write(hexBuf)
	stdin.WriteByte('\n')
	payload := stdin.Bytes()
	defer clear(payload)

	ctx, cancel := context.WithTimeout(context.Background(), darwinKeychainTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, "/usr/bin/security", "-i")
	cmd.Stdin = bytes.NewReader(payload)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return classifyDarwinSecurityErr(err, stderr.String(), errors.Is(ctx.Err(), context.DeadlineExceeded))
	}
	return nil
}

func deleteMacKeychain() error {
	ctx, cancel := context.WithTimeout(context.Background(), darwinKeychainTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, "/usr/bin/security", "delete-generic-password", "-s", keychainService, "-a", keychainAccount)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		classified := classifyDarwinSecurityErr(err, stderr.String(), errors.Is(ctx.Err(), context.DeadlineExceeded))
		if errors.Is(classified, ErrKeystoreNotFound) {
			return nil
		}
		return classified
	}
	return nil
}
