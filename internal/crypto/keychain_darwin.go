//go:build darwin

package crypto

import (
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

const (
	keychainService = "com.arcssh.desktop"
	keychainAccount = "vault-master-key"
)

func protectPlatform(plain string) (string, error) {
	key, _, err := activeMasterKey()
	if err != nil {
		return "", err
	}
	defer clear(key)
	return protectGCM(plain, key)
}

func unprotectDPAPI(string) (string, error) {
	return "", errors.New("dpapi ciphertext can only be decrypted on Windows; please export JSON on Windows first")
}

func loadOrCreatePlatformKey() ([]byte, error) {
	if strings.EqualFold(strings.TrimSpace(os.Getenv("ARCSSH_KEYSTORE")), "file") {
		dir, err := resolveKeyDir()
		if err != nil {
			return nil, err
		}
		return loadOrCreateKeyFile(dir)
	}

	if existing, ok, err := readMacKeychain(); err == nil && ok {
		return existing, nil
	}

	key, err := generateMasterKey()
	if err != nil {
		return nil, err
	}
	if err := writeMacKeychain(key); err != nil {
		clear(key)
		return nil, fmt.Errorf("store master key in macOS Keychain: %w", err)
	}
	return key, nil
}

func readMacKeychain() ([]byte, bool, error) {
	cmd := exec.Command("/usr/bin/security", "find-generic-password", "-s", keychainService, "-a", keychainAccount, "-w")
	out, err := cmd.Output()
	if err != nil {
		return nil, false, err
	}
	defer clear(out)
	key, err := decodeMasterKeyHex(string(out))
	if err != nil {
		return nil, false, err
	}
	return key, true, nil
}

// writeMacKeychain uses interactive `security -i` over stdin so the secret never
// appears in process command-line arguments visible to `ps`.
func writeMacKeychain(key []byte) error {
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
	stdin.WriteString(" -U\n")
	payload := stdin.Bytes()
	defer clear(payload)

	cmd := exec.Command("/usr/bin/security", "-i")
	cmd.Stdin = bytes.NewReader(payload)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}
