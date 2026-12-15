package ppk

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"math/big"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/ssh"
)

type ppkTestBuilder struct {
	version     int
	algorithm   string
	encryption  string
	comment     string
	public      []byte
	private     []byte
	passphrase  []byte
	argonMemory uint32
	argonPasses uint32
	argonThread uint32
}

func sshStr(s []byte) []byte {
	out := make([]byte, 4+len(s))
	binary.BigEndian.PutUint32(out, uint32(len(s)))
	copy(out[4:], s)
	return out
}

func mpintBytes(n *big.Int) []byte {
	raw := n.Bytes()
	if len(raw) > 0 && raw[0]&0x80 != 0 {
		raw = append([]byte{0}, raw...)
	}
	return sshStr(raw)
}

func hexLower(data []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 0, len(data)*2)
	for _, b := range data {
		out = append(out, digits[b>>4], digits[b&0x0f])
	}
	return string(out)
}

func buildPPK(w ppkTestBuilder) []byte {
	var b strings.Builder
	line := func(name, value string) {
		b.WriteString(name + ": " + value + "\n")
	}
	line("PuTTY-User-Key-File-"+strconv.Itoa(w.version), w.algorithm)
	line("Encryption", w.encryption)
	line("Comment", w.comment)
	blob := func(name string, data []byte) {
		enc := base64.StdEncoding.EncodeToString(data)
		count := (len(enc) + 63) / 64
		line(name, strconv.Itoa(count))
		for len(enc) > 64 {
			b.WriteString(enc[:64] + "\n")
			enc = enc[64:]
		}
		if enc != "" {
			b.WriteString(enc + "\n")
		}
	}
	blob("Public-Lines", w.public)

	private := w.private
	var key, iv, macKey, padded []byte
	if w.encryption == "aes256-cbc" {
		if w.version >= 3 {
			mem := w.argonMemory
			if mem == 0 {
				mem = 64
			}
			passes := w.argonPasses
			if passes == 0 {
				passes = 1
			}
			threads := w.argonThread
			if threads == 0 {
				threads = 1
			}
			salt := bytes.Repeat([]byte{7}, 16)
			material := argon2.IDKey(w.passphrase, salt, passes, mem, uint8(threads), 80)
			key, iv, macKey = material[:32], material[32:48], material[48:]
			line("Key-Derivation", "Argon2id")
			line("Argon2-Memory", strconv.FormatUint(uint64(mem), 10))
			line("Argon2-Passes", strconv.FormatUint(uint64(passes), 10))
			line("Argon2-Parallelism", strconv.FormatUint(uint64(threads), 10))
			line("Argon2-Salt", hexLower(salt))
		} else {
			var material []byte
			for ctr := uint32(0); len(material) < 32; ctr++ {
				h := sha1.New()
				var c [4]byte
				binary.BigEndian.PutUint32(c[:], ctr)
				h.Write(c[:])
				h.Write(w.passphrase)
				material = h.Sum(material)
			}
			key, iv = material[:32], make([]byte, 16)
			mac := sha1.Sum(append([]byte("putty-private-key-file-mac-key"), w.passphrase...))
			macKey = mac[:]
		}
		padded = append([]byte(nil), private...)
		for len(padded)%aes.BlockSize != 0 {
			padded = append(padded, 0xAB)
		}
		blk, _ := aes.NewCipher(key)
		private = make([]byte, len(padded))
		cipher.NewCBCEncrypter(blk, iv).CryptBlocks(private, padded)
	} else if w.version == 2 {
		mac := sha1.Sum([]byte("putty-private-key-file-mac-key"))
		macKey = mac[:]
	}

	blob("Private-Lines", private)
	macPrivate := private
	if padded != nil {
		macPrivate = padded
	}
	var in []byte
	in = append(in, sshStr([]byte(w.algorithm))...)
	in = append(in, sshStr([]byte(w.encryption))...)
	in = append(in, sshStr([]byte(w.comment))...)
	in = append(in, sshStr(w.public)...)
	in = append(in, sshStr(macPrivate)...)
	digest := hmac.New(sha1.New, macKey)
	if w.version >= 3 {
		digest = hmac.New(sha256.New, macKey)
	}
	digest.Write(in)
	line("Private-MAC", hexLower(digest.Sum(nil)))
	return []byte(b.String())
}

func makeEd25519PPK(t *testing.T, version int, encryption string, pass []byte) ppkTestBuilder {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubBlob := append(sshStr([]byte("ssh-ed25519")), sshStr(pub)...)
	return ppkTestBuilder{
		version: version, algorithm: "ssh-ed25519", encryption: encryption,
		comment: "ppk-test", public: pubBlob, private: append([]byte(nil), priv[:32]...), passphrase: pass,
	}
}

func assertSignVerify(t *testing.T, signer ssh.Signer) {
	t.Helper()
	msg := []byte("arcssh-ppk-test")
	sig, err := signer.Sign(rand.Reader, msg)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	if err := signer.PublicKey().Verify(msg, sig); err != nil {
		t.Fatalf("verify: %v", err)
	}
}

func TestPPKV2AndV3PlainAndEncrypted(t *testing.T) {
	// v2 plain + encrypted
	s2p, err := Parse(buildPPK(makeEd25519PPK(t, 2, "none", nil)), nil)
	if err != nil {
		t.Fatalf("v2 plain: %v", err)
	}
	assertSignVerify(t, s2p)

	enc2 := buildPPK(makeEd25519PPK(t, 2, "aes256-cbc", []byte("secret-v2")))
	var missing *ssh.PassphraseMissingError
	if _, err := Parse(enc2, nil); !errors.As(err, &missing) || missing.PublicKey == nil {
		t.Fatalf("v2 nil passphrase: %v", err)
	}
	if _, err := Parse(enc2, []byte("wrong")); !errors.Is(err, ErrWrongPassphrase) {
		t.Fatalf("v2 wrong passphrase: %v", err)
	}
	s2e, err := Parse(enc2, []byte("secret-v2"))
	if err != nil {
		t.Fatalf("v2 encrypted: %v", err)
	}
	assertSignVerify(t, s2e)

	// v3 plain + encrypted (Argon2id)
	s3p, err := Parse(buildPPK(makeEd25519PPK(t, 3, "none", nil)), nil)
	if err != nil {
		t.Fatalf("v3 plain: %v", err)
	}
	assertSignVerify(t, s3p)

	enc3 := buildPPK(makeEd25519PPK(t, 3, "aes256-cbc", []byte("secret-v3")))
	if _, err := Parse(enc3, nil); !errors.As(err, &missing) {
		t.Fatalf("v3 nil passphrase: %v", err)
	}
	if _, err := Parse(enc3, []byte("wrong")); !errors.Is(err, ErrWrongPassphrase) {
		t.Fatalf("v3 wrong passphrase: %v", err)
	}
	s3e, err := Parse(enc3, []byte("secret-v3"))
	if err != nil {
		t.Fatalf("v3 encrypted: %v", err)
	}
	assertSignVerify(t, s3e)

	pub, comment, isEnc, err := ParsePublic(enc3)
	if err != nil || pub == nil || comment != "ppk-test" || !isEnc {
		t.Fatalf("ParsePublic got (%v, %q, %v, %v)", pub, comment, isEnc, err)
	}
}

func TestPPKRSAAndECDSAAndInconsistentRejection(t *testing.T) {
	// RSA 2048
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rsaKey.Precompute()
	rsaPub := append(sshStr([]byte("ssh-rsa")), mpintBytes(big.NewInt(int64(rsaKey.E)))...)
	rsaPub = append(rsaPub, mpintBytes(rsaKey.N)...)
	rsaPriv := append(mpintBytes(rsaKey.D), mpintBytes(rsaKey.Primes[0])...)
	rsaPriv = append(rsaPriv, mpintBytes(rsaKey.Primes[1])...)
	rsaPriv = append(rsaPriv, mpintBytes(rsaKey.Precomputed.Qinv)...)
	rsaData := buildPPK(ppkTestBuilder{
		version: 3, algorithm: "ssh-rsa", encryption: "aes256-cbc", comment: "rsa",
		public: rsaPub, private: rsaPriv, passphrase: []byte("rsa-pass"),
	})
	rsaSigner, err := Parse(rsaData, []byte("rsa-pass"))
	if err != nil {
		t.Fatalf("RSA PPK parse: %v", err)
	}
	assertSignVerify(t, rsaSigner)

	// ECDSA P-256
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	point := elliptic.Marshal(elliptic.P256(), ecKey.X, ecKey.Y)
	ecPub := append(sshStr([]byte("ecdsa-sha2-nistp256")), sshStr([]byte("nistp256"))...)
	ecPub = append(ecPub, sshStr(point)...)
	ecData := buildPPK(ppkTestBuilder{
		version: 3, algorithm: "ecdsa-sha2-nistp256", encryption: "none", comment: "ec",
		public: ecPub, private: mpintBytes(ecKey.D),
	})
	ecSigner, err := Parse(ecData, nil)
	if err != nil {
		t.Fatalf("ECDSA PPK parse: %v", err)
	}
	assertSignVerify(t, ecSigner)

	// Mismatched ECDSA public/private must fail consistency validation
	_, otherEc, _ := elliptic.P256(), func() *ecdsa.PrivateKey {
		k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		return k
	}(), 0
	badEC := buildPPK(ppkTestBuilder{
		version: 3, algorithm: "ecdsa-sha2-nistp256", encryption: "none", comment: "bad-ec",
		public: ecPub, private: mpintBytes(otherEc.D),
	})
	if _, err := Parse(badEC, nil); err == nil {
		t.Fatal("expected inconsistent ECDSA PPK to be rejected")
	}

	// Mismatched Ed25519 must fail consistency validation
	_, otherEd, _ := ed25519.GenerateKey(rand.Reader)
	badEd := makeEd25519PPK(t, 3, "none", nil)
	badEd.private = append([]byte(nil), otherEd[:32]...)
	if _, err := Parse(buildPPK(badEd), nil); err == nil {
		t.Fatal("expected inconsistent Ed25519 PPK to be rejected")
	}
}

func TestPPKArgon2DoSBounds(t *testing.T) {
	// Directly construct files exceeding memory (>512 MiB), passes (>4096), and parallelism (>64).
	base := makeEd25519PPK(t, 3, "aes256-cbc", []byte("pw"))
	baseData := string(buildPPK(base))

	cases := []struct {
		name string
		old  string
		want string
	}{
		{"memory", "Argon2-Memory: 64", "Argon2-Memory: 524289"},
		{"passes", "Argon2-Passes: 1", "Argon2-Passes: 4097"},
		{"lanes", "Argon2-Parallelism: 1", "Argon2-Parallelism: 65"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tampered := strings.Replace(baseData, tc.old, tc.want, 1)
			if _, err := Parse([]byte(tampered), []byte("pw")); err == nil {
				t.Fatalf("expected Argon2 %s bound error", tc.name)
			}
		})
	}
}
