//go:build android

package crypto

import "errors"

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

func resolvePlatformMasterKey(bool) ([]byte, error) {
	return nil, errors.New("Android master key is not initialized; call SetExternalMasterKey before opening store")
}

func resetPlatformMasterKey() error {
	return nil
}
