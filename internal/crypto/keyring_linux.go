//go:build linux && !android

package crypto

import (
	"bytes"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"strings"
)

const (
	linuxKeyringService = "com.arcssh.desktop"
	linuxKeyringAccount = "vault-master-key"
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
	if !strings.EqualFold(strings.TrimSpace(os.Getenv("ARCSSH_KEYSTORE")), "file") {
		if tool, err := exec.LookPath("secret-tool"); err == nil {
			if existing, ok, err := readLinuxSecretTool(tool); err == nil && ok {
				return existing, nil
			}
			key, err := generateMasterKey()
			if err != nil {
				return nil, err
			}
			if err := writeLinuxSecretTool(tool, key); err == nil {
				return key, nil
			}
			clear(key)
		}
	}
	dir, err := resolveKeyDir()
	if err != nil {
		return nil, err
	}
	return loadOrCreateKeyFile(dir)
}

func readLinuxSecretTool(tool string) ([]byte, bool, error) {
	cmd := exec.Command(tool, "lookup", "service", linuxKeyringService, "account", linuxKeyringAccount)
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

func writeLinuxSecretTool(tool string, key []byte) error {
	hexBuf := make([]byte, hex.EncodedLen(len(key)))
	hex.Encode(hexBuf, key)
	defer clear(hexBuf)

	cmd := exec.Command(tool, "store", "--label=ArcSSH Vault Master Key", "service", linuxKeyringService, "account", linuxKeyringAccount)
	cmd.Stdin = bytes.NewReader(hexBuf)
	return cmd.Run()
}
