package crypto

import (
	"encoding/base64"
	"errors"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const prefix = "dpapi:v1:"

func ProtectString(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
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
	return prefix + base64.StdEncoding.EncodeToString(result), nil
}

func UnprotectString(cipher string) (string, error) {
	if cipher == "" {
		return "", nil
	}
	encoded, found := strings.CutPrefix(cipher, prefix)
	if !found {
		return "", errors.New("unsupported ciphertext format")
	}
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
