//go:build !windows && !darwin && !(linux && !android) && !android

package crypto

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

func resolvePlatformMasterKey(allowCreate bool) ([]byte, error) {
	dir, err := resolveKeyDir()
	if err != nil {
		return nil, err
	}
	return resolveKeyWithBackend(dir, allowCreate, false, fileKeyBackend{dir: dir})
}

func resetPlatformMasterKey() error {
	dir, err := resolveKeyDir()
	if err != nil {
		return err
	}
	return fileKeyBackend{dir: dir}.delete()
}
