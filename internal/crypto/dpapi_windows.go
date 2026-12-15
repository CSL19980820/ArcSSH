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

type windowsDPAPIBackend struct {
	dir string
}

func (w windowsDPAPIBackend) mirrorPath() string {
	return filepath.Join(w.dir, ".master.key.dpapi")
}

func (w windowsDPAPIBackend) load() ([]byte, error) {
	raw, err := os.ReadFile(w.mirrorPath())
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrKeystoreNotFound
	}
	if err != nil {
		return nil, err
	}
	trimmed := strings.TrimSpace(string(raw))
	enc, ok := strings.CutPrefix(trimmed, prefixDPAPI)
	if !ok {
		return nil, errors.New("invalid Windows DPAPI master key mirror")
	}
	hexKey, err := unprotectDPAPI(enc)
	if err != nil {
		return nil, err
	}
	return decodeMasterKeyHex(hexKey)
}

func (w windowsDPAPIBackend) store(key []byte) error {
	if err := os.MkdirAll(w.dir, 0700); err != nil {
		return err
	}
	wrapped, err := protectDPAPI(hex.EncodeToString(key))
	if err != nil {
		return err
	}
	mirrorPath := w.mirrorPath()
	f, err := os.OpenFile(mirrorPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) {
		return errors.New("Windows DPAPI master key mirror already exists")
	}
	if err != nil {
		return err
	}
	_, writeErr := f.WriteString(wrapped + "\n")
	if writeErr == nil {
		writeErr = f.Sync()
	}
	closeErr := f.Close()
	if joinErr := errors.Join(writeErr, closeErr); joinErr != nil {
		_ = os.Remove(mirrorPath)
		return joinErr
	}
	return nil
}

func (w windowsDPAPIBackend) delete() error {
	if err := os.Remove(w.mirrorPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func resolvePlatformMasterKey(allowCreate bool) ([]byte, error) {
	dir, err := resolveKeyDir()
	if err != nil {
		return nil, err
	}
	return resolveKeyWithBackend(dir, allowCreate, false, windowsDPAPIBackend{dir: dir})
}

func resetPlatformMasterKey() error {
	dir, err := resolveKeyDir()
	if err != nil {
		return err
	}
	return errors.Join(windowsDPAPIBackend{dir: dir}.delete(), fileKeyBackend{dir: dir}.delete())
}
