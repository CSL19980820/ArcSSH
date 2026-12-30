package keyidentity

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/des"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"encoding/asn1"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/crypto/pbkdf2"
	"golang.org/x/crypto/ssh"
)

func padPKCS7(data []byte, blockSize int) []byte {
	pad := blockSize - (len(data) % blockSize)
	out := make([]byte, len(data)+pad)
	copy(out, data)
	for i := len(data); i < len(out); i++ {
		out[i] = byte(pad)
	}
	return out
}

func wrapEncryptedPKCS8(alg algorithmIdentifier, ciphertext []byte) []byte {
	der, _ := asn1.Marshal(encryptedPrivateKeyInfo{
		Algorithm:     alg,
		EncryptedData: ciphertext,
	})
	return pem.EncodeToMemory(&pem.Block{
		Type:  pkcs8EncryptedType,
		Bytes: der,
	})
}

func encryptPBES2PKCS8(t *testing.T, pkcs8Plain, pass []byte, cipherOID asn1.ObjectIdentifier, keyLen, blockSize int, newBlock func([]byte) (cipher.Block, error), iters int) []byte {
	t.Helper()
	salt := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	iv := make([]byte, blockSize)
	for i := range iv {
		iv[i] = byte(0x10 + i)
	}
	key := pbkdf2.Key(pass, salt, iters, keyLen, sha256.New)
	blk, err := newBlock(key)
	if err != nil {
		t.Fatal(err)
	}
	padded := padPKCS7(pkcs8Plain, blockSize)
	ct := make([]byte, len(padded))
	cipher.NewCBCEncrypter(blk, iv).CryptBlocks(ct, padded)

	kdfParams, _ := asn1.Marshal(pbkdf2Params{
		Salt:       salt,
		Iterations: iters,
		KeyLength:  keyLen,
		PRF:        algorithmIdentifier{Algorithm: oidHMACSHA256, Parameters: asn1.NullRawValue},
	})
	ivParams, _ := asn1.Marshal(iv)
	p2Params, _ := asn1.Marshal(pbes2Params{
		KeyDerivation: algorithmIdentifier{Algorithm: oidPBKDF2, Parameters: asn1.RawValue{FullBytes: kdfParams}},
		Encryption:    algorithmIdentifier{Algorithm: cipherOID, Parameters: asn1.RawValue{FullBytes: ivParams}},
	})
	return wrapEncryptedPKCS8(algorithmIdentifier{
		Algorithm:  oidPBES2,
		Parameters: asn1.RawValue{FullBytes: p2Params},
	}, ct)
}

func TestInspectDataFormatsAndSizeLimit(t *testing.T) {
	// 1. Over 1 MiB must fail cleanly.
	oversized := make([]byte, MaxPrivateKeyBytes()+1)
	if _, err := Parse(oversized, nil); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("expected ErrTooLarge on Parse, got %v", err)
	}
	if _, err := InspectData("big_key", oversized); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("expected ErrTooLarge on InspectData, got %v", err)
	}

	tmp := t.TempDir()
	bigPath := filepath.Join(tmp, "too_big")
	if err := os.WriteFile(bigPath, oversized, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Inspect(bigPath); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("expected ErrTooLarge on Inspect file, got %v", err)
	}

	// 2. OpenSSH encrypted key exposes public key without passphrase.
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sshPub, _ := ssh.NewPublicKey(pub)
	encBlock, err := ssh.MarshalPrivateKeyWithPassphrase(priv, "alice@host", []byte("pass-123"))
	if err != nil {
		t.Fatal(err)
	}
	encPEM := pem.EncodeToMemory(encBlock)
	info, err := InspectData("id_ed25519", encPEM)
	if err != nil {
		t.Fatalf("InspectData OpenSSH encrypted: %v", err)
	}
	if !info.Encrypted || info.Algorithm != sshPub.Type() || info.Fingerprint == "" || info.PublicKey == "" {
		t.Fatalf("unexpected OpenSSH InspectData: %+v", info)
	}

	// 3. Hardware security key (sk-ssh-ed25519@openssh.com)
	skBlock, err := ssh.MarshalPrivateKey(priv, "sk-comment")
	if err != nil {
		t.Fatal(err)
	}
	// Construct synthetic OpenSSH sk-ssh-ed25519@openssh.com public half inside OpenSSH container.
	skContainer := buildOpenSSHSKKey(t, pub)
	_ = skBlock
	skInfo, err := InspectData("id_ed25519_sk", skContainer)
	if err != nil {
		t.Fatalf("InspectData sk key: %v", err)
	}
	if !skInfo.SecurityKey || skInfo.Algorithm != ssh.KeyAlgoSKED25519 || skInfo.PublicKey == "" {
		t.Fatalf("unexpected SK InspectData: %+v", skInfo)
	}
	_, err = Parse(skContainer, nil)
	var skErr *SecurityKeyError
	if !errors.As(err, &skErr) || !errors.Is(err, ErrSecurityKeyNeedsAgent) {
		t.Fatalf("expected *SecurityKeyError, got %v", err)
	}
}

func buildOpenSSHSKKey(t *testing.T, pub ed25519.PublicKey) []byte {
	t.Helper()
	sshString := func(b []byte) []byte {
		out := make([]byte, 4+len(b))
		out[0], out[1], out[2], out[3] = byte(len(b)>>24), byte(len(b)>>16), byte(len(b)>>8), byte(len(b))
		copy(out[4:], b)
		return out
	}
	var pubWire []byte
	pubWire = append(pubWire, sshString([]byte(ssh.KeyAlgoSKED25519))...)
	pubWire = append(pubWire, sshString(pub)...)
	pubWire = append(pubWire, sshString([]byte("ssh:"))...)

	type container struct {
		CipherName  string
		KDFName     string
		KDFOptions  []byte
		NumKeys     uint32
		PublicKey   []byte
		PrivateKeys []byte `ssh:"rest"`
	}
	raw := append([]byte("openssh-key-v1\x00"), ssh.Marshal(container{
		CipherName:  "none",
		KDFName:     "none",
		NumKeys:     1,
		PublicKey:   pubWire,
		PrivateKeys: make([]byte, 16),
	})...)
	return pem.EncodeToMemory(&pem.Block{Type: "OPENSSH PRIVATE KEY", Bytes: raw})
}

func TestEncryptedPKCS8PBES2PBES1PKCS12AndConstantTimeBounds(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pkcs8Plain, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}

	// PBES2 + AES-128-CBC + PBKDF2-HMAC-SHA256
	aesPEM := encryptPBES2PKCS8(t, pkcs8Plain, []byte("aes-secret"), oidAES128CBC, 16, aes.BlockSize, aes.NewCipher, 2000)
	var missing *ssh.PassphraseMissingError
	if _, err := Parse(aesPEM, nil); !errors.As(err, &missing) {
		t.Fatalf("PBES2 nil passphrase: %v", err)
	}
	if _, err := Parse(aesPEM, []byte("wrong-pass")); !errors.Is(err, x509.IncorrectPasswordError) {
		t.Fatalf("PBES2 wrong passphrase: got %v, want IncorrectPasswordError", err)
	}
	signer, err := Parse(aesPEM, []byte("aes-secret"))
	if err != nil {
		t.Fatalf("PBES2 AES-128-CBC failed: %v", err)
	}
	if !bytes.Equal(signer.PublicKey().Marshal(), func() []byte {
		p, _ := ssh.NewPublicKey(priv.Public())
		return p.Marshal()
	}()) {
		t.Fatal("decoded key mismatch")
	}

	// PBES2 + 3DES-CBC
	des3PEM := encryptPBES2PKCS8(t, pkcs8Plain, []byte("3des-secret"), oidDESEDE3CBC, 24, des.BlockSize, des.NewTripleDESCipher, 1000)
	if _, err := Parse(des3PEM, []byte("3des-secret")); err != nil {
		t.Fatalf("PBES2 3DES failed: %v", err)
	}

	// PBKDF2 DoS bound (>10,000,000 iterations) must reject immediately without hanging.
	hugeItersPEM := encryptPBES2PKCS8(t, pkcs8Plain, []byte("pw"), oidAES128CBC, 16, aes.BlockSize, aes.NewCipher, 10_000_001)
	if _, err := Parse(hugeItersPEM, []byte("pw")); err == nil || !strings.Contains(err.Error(), "iteration") {
		t.Fatalf("expected iteration bound error, got %v", err)
	}

	// Legacy PBES1 (PBE-MD5-DES)
	pbes1Salt := []byte{9, 8, 7, 6, 5, 4, 3, 2}
	dk := derivePBES1([]byte("pbes1-pass"), pbes1Salt, 5, md5.New)
	desBlk, _ := des.NewCipher(dk[:8])
	pbes1Pad := padPKCS7(pkcs8Plain, des.BlockSize)
	pbes1CT := make([]byte, len(pbes1Pad))
	cipher.NewCBCEncrypter(desBlk, dk[8:16]).CryptBlocks(pbes1CT, pbes1Pad)
	pbes1Param, _ := asn1.Marshal(pbeParams{Salt: pbes1Salt, Iterations: 5})
	pbes1PEM := wrapEncryptedPKCS8(algorithmIdentifier{
		Algorithm:  oidPBEWithMD5AndDES,
		Parameters: asn1.RawValue{FullBytes: pbes1Param},
	}, pbes1CT)
	if _, err := Parse(pbes1PEM, []byte("pbes1-pass")); err != nil {
		t.Fatalf("PBES1 MD5-DES failed: %v", err)
	}

	// Legacy PKCS#12 PBE (SHA1 + 3DES)
	p12Salt := []byte{1, 3, 5, 7, 9, 11, 13, 15}
	p12Key := derivePKCS12SHA1(1, []byte("p12-pass"), p12Salt, 10, 24)
	p12IV := derivePKCS12SHA1(2, []byte("p12-pass"), p12Salt, 10, 8)
	p12Blk, _ := des.NewTripleDESCipher(p12Key)
	p12Pad := padPKCS7(pkcs8Plain, 8)
	p12CT := make([]byte, len(p12Pad))
	cipher.NewCBCEncrypter(p12Blk, p12IV).CryptBlocks(p12CT, p12Pad)
	p12Param, _ := asn1.Marshal(pbeParams{Salt: p12Salt, Iterations: 10})
	p12PEM := wrapEncryptedPKCS8(algorithmIdentifier{
		Algorithm:  oidPKCS12PBE3DES,
		Parameters: asn1.RawValue{FullBytes: p12Param},
	}, p12CT)
	if _, err := Parse(p12PEM, []byte("p12-pass")); err != nil {
		t.Fatalf("PKCS#12 3DES failed: %v", err)
	}

	// Constant-time PKCS#7 unpad validation
	if _, ok := unpad([]byte{1, 2, 3, 4, 5, 6, 7, 8}, 8); ok {
		t.Fatal("invalid pad 8 should fail")
	}
	if _, ok := unpad([]byte{1, 2, 3, 4, 5, 6, 2, 3}, 8); ok {
		t.Fatal("corrupted pad byte should fail")
	}
	got, ok := unpad([]byte{1, 2, 3, 4, 5, 6, 2, 2}, 8)
	if !ok || !bytes.Equal(got, []byte{1, 2, 3, 4, 5, 6}) {
		t.Fatalf("valid unpad got %x, ok=%v", got, ok)
	}
}

func TestLegacyKeyPayloadErrors(t *testing.T) {
	for _, kind := range []string{"RSA PRIVATE KEY", "EC PRIVATE KEY", "PRIVATE KEY"} {
		if signer, err := parseLegacyKey(kind, []byte("invalid")); signer != nil || !errors.Is(err, x509.IncorrectPasswordError) {
			t.Errorf("%s 无效内容的错误分类不一致: %v", kind, err)
		}
	}
	if _, err := parseLegacyKey("UNKNOWN", nil); err == nil || errors.Is(err, x509.IncorrectPasswordError) {
		t.Fatalf("不支持的类型应单独提示: %v", err)
	}
}

func TestLegacyEncryptedPEM(t *testing.T) {
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalECPrivateKey(ecKey)
	if err != nil {
		t.Fatal(err)
	}
	iv := []byte("0123456789abcdef")
	pass := []byte("legacy-pem-pw")
	key := evpBytesToKeyMD5(pass, iv, 16)
	blk, _ := aes.NewCipher(key)
	padded := padPKCS7(der, aes.BlockSize)
	ct := make([]byte, len(padded))
	cipher.NewCBCEncrypter(blk, iv).CryptBlocks(ct, padded)

	block := pem.EncodeToMemory(&pem.Block{
		Type: "EC PRIVATE KEY",
		Headers: map[string]string{
			"Proc-Type": "4,ENCRYPTED",
			"DEK-Info":  "AES-128-CBC," + strings.ToUpper(hex.EncodeToString(iv)),
		},
		Bytes: ct,
	})
	var missing *ssh.PassphraseMissingError
	if _, err := Parse(block, nil); !errors.As(err, &missing) {
		t.Fatalf("expected PassphraseMissingError, got %v", err)
	}
	if _, err := Parse(block, []byte("wrong")); !errors.Is(err, x509.IncorrectPasswordError) {
		t.Fatalf("expected IncorrectPasswordError, got %v", err)
	}
	signer, err := Parse(block, pass)
	if err != nil {
		t.Fatalf("legacy PEM decrypt failed: %v", err)
	}
	msg := []byte("legacy")
	sig, err := signer.Sign(rand.Reader, msg)
	if err != nil {
		t.Fatal(err)
	}
	if err := signer.PublicKey().Verify(msg, sig); err != nil {
		t.Fatalf("legacy PEM verify: %v", err)
	}
	_ = sha1.New()
}
