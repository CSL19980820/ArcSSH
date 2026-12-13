//go:build windows

package crypto

import (
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

func protectPlatform(plain string) (string, error) {
	return protectDPAPI(plain)
}

func protectDPAPI(plain string) (string, error) {
	data := []byte(plain)
	defer clear(data)
	in := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var outBlob windows.DataBlob
	err := windows.CryptProtectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &outBlob)
	if err != nil {
		return "", err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(outBlob.Data)))
	result := append([]byte(nil), unsafe.Slice(outBlob.Data, outBlob.Size)...)
	return prefixDPAPI + base64.StdEncoding.EncodeToString(result), nil
}

func unprotectDPAPI(encoded string) (string, error) {
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(data) == 0 {
		return "", errors.New("invalid DPAPI ciphertext")
	}
	in := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var outBlob windows.DataBlob
	err = windows.CryptUnprotectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &outBlob)
	if err != nil {
		return "", err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(outBlob.Data)))
	result := append([]byte(nil), unsafe.Slice(outBlob.Data, outBlob.Size)...)
	defer clear(result)
	return string(result), nil
}

// loadOrCreatePlatformKey persists a DPAPI-wrapped recovery mirror of the 32-byte
// AES-256-GCM master key on Windows so gcm:v1 ciphertexts work seamlessly alongside dpapi:v1.
func loadOrCreatePlatformKey() ([]byte, error) {
	dir, err := resolveKeyDir()
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	mirrorPath := filepath.Join(dir, ".master.key.dpapi")
	if raw, err := os.ReadFile(mirrorPath); err == nil {
		trimmed := strings.TrimSpace(string(raw))
		if enc, ok := strings.CutPrefix(trimmed, prefixDPAPI); ok {
			hexKey, err := unprotectDPAPI(enc)
			if err != nil {
				return nil, err
			}
			return decodeMasterKeyHex(hexKey)
		}
		return nil, errors.New("invalid Windows DPAPI master key mirror")
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	key, err := generateMasterKey()
	if err != nil {
		return nil, err
	}
	wrapped, err := protectDPAPI(hex.EncodeToString(key))
	if err != nil {
		clear(key)
		return nil, err
	}
	f, err := os.OpenFile(mirrorPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) {
		clear(key)
		raw, readErr := os.ReadFile(mirrorPath)
		if readErr != nil {
			return nil, readErr
		}
		enc, ok := strings.CutPrefix(strings.TrimSpace(string(raw)), prefixDPAPI)
		if !ok {
			return nil, errors.New("invalid Windows DPAPI master key mirror")
		}
		hexKey, decErr := unprotectDPAPI(enc)
		if decErr != nil {
			return nil, decErr
		}
		return decodeMasterKeyHex(hexKey)
	}
	if err != nil {
		clear(key)
		return nil, err
	}
	_, writeErr := f.WriteString(wrapped + "\n")
	if writeErr == nil {
		writeErr = f.Sync()
	}
	closeErr := f.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		clear(key)
		_ = os.Remove(mirrorPath)
		return nil, err
	}
	return key, nil
}
