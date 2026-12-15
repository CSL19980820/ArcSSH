//go:build linux && !android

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
	linuxKeyringService = "com.arcssh.desktop"
	linuxKeyringAccount = "vault-master-key"
	linuxKeyringTimeout = 30 * time.Second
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

type linuxSecretToolBackend struct{}

func (linuxSecretToolBackend) load() ([]byte, error) {
	tool, err := exec.LookPath("secret-tool")
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrKeystoreUnavailable, err)
	}
	return readLinuxSecretToolStrict(tool)
}

func (linuxSecretToolBackend) store(key []byte) error {
	tool, err := exec.LookPath("secret-tool")
	if err != nil {
		return fmt.Errorf("%w: %v", ErrKeystoreUnavailable, err)
	}
	return writeLinuxSecretToolStrict(tool, key)
}

func (linuxSecretToolBackend) delete() error {
	tool, err := exec.LookPath("secret-tool")
	if err != nil {
		return nil
	}
	return deleteLinuxSecretTool(tool)
}

func resolvePlatformMasterKey(allowCreate bool) ([]byte, error) {
	dir, err := resolveKeyDir()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("ARCSSH_KEYSTORE")), "file") {
		return resolveKeyWithBackend(dir, allowCreate, false, fileKeyBackend{dir: dir})
	}
	// Only fall back to file key when Secret Service is unavailable; ErrKeystoreDenied
	// never triggers fallback or creation of a new file key.
	return resolveKeyWithBackend(dir, allowCreate, true, linuxSecretToolBackend{})
}

func resetPlatformMasterKey() error {
	dir, err := resolveKeyDir()
	if err != nil {
		return err
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("ARCSSH_KEYSTORE")), "file") {
		return fileKeyBackend{dir: dir}.delete()
	}
	return errors.Join(linuxSecretToolBackend{}.delete(), fileKeyBackend{dir: dir}.delete())
}

func readLinuxSecretToolStrict(tool string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), linuxKeyringTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, tool, "lookup", "service", linuxKeyringService, "account", linuxKeyringAccount)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	outStr := stdout.String()
	defer clear(stdout.Bytes())

	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = -1
		}
	}
	hasDBus := strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")) != ""
	if classErr := classifyLinuxSecretToolErr(exitCode, err, outStr, stderr.String(), hasDBus, errors.Is(ctx.Err(), context.DeadlineExceeded)); classErr != nil {
		return nil, classErr
	}

	key, decErr := decodeMasterKeyHex(outStr)
	if decErr != nil {
		return nil, fmt.Errorf("%w: invalid key format in Linux keyring: %v", ErrKeystoreDenied, decErr)
	}
	return key, nil
}

func writeLinuxSecretToolStrict(tool string, key []byte) error {
	hexBuf := make([]byte, hex.EncodedLen(len(key)))
	hex.Encode(hexBuf, key)
	defer clear(hexBuf)

	ctx, cancel := context.WithTimeout(context.Background(), linuxKeyringTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, tool, "store", "--label=ArcSSH Vault Master Key", "service", linuxKeyringService, "account", linuxKeyringAccount)
	cmd.Stdin = bytes.NewReader(hexBuf)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		exitCode := -1
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		}
		hasDBus := strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")) != ""
		return classifyLinuxSecretToolErr(exitCode, err, "", stderr.String(), hasDBus, errors.Is(ctx.Err(), context.DeadlineExceeded))
	}
	return nil
}

func deleteLinuxSecretTool(tool string) error {
	ctx, cancel := context.WithTimeout(context.Background(), linuxKeyringTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, tool, "clear", "service", linuxKeyringService, "account", linuxKeyringAccount)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		exitCode := -1
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		}
		hasDBus := strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")) != ""
		classified := classifyLinuxSecretToolErr(exitCode, err, "", stderr.String(), hasDBus, errors.Is(ctx.Err(), context.DeadlineExceeded))
		if errors.Is(classified, ErrKeystoreNotFound) || errors.Is(classified, ErrKeystoreUnavailable) {
			return nil
		}
		return classified
	}
	return nil
}
