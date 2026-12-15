package sshclient

import (
	"arcssh/internal/model"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/crypto/ssh"
)

const maxCertificateSize = 1 << 20

// CertificateFor validates data as an OpenSSH user certificate for public and
// returns it. If public is non-nil, the certificate's embedded public key must match.
func CertificateFor(data []byte, public ssh.PublicKey) (*ssh.Certificate, error) {
	if len(data) > maxCertificateSize {
		return nil, errors.New("SSH certificate exceeds 1 MiB")
	}
	key, _, _, _, err := ssh.ParseAuthorizedKey(data)
	if err != nil {
		return nil, fmt.Errorf("parse SSH certificate: %w", err)
	}
	cert, ok := key.(*ssh.Certificate)
	if !ok {
		return nil, errors.New("certificate data is a plain public key, not an SSH certificate")
	}
	if cert.CertType != ssh.UserCert {
		return nil, fmt.Errorf("SSH certificate type %d is not a user certificate", cert.CertType)
	}
	if public != nil && !bytes.Equal(cert.Key.Marshal(), public.Marshal()) {
		return nil, errors.New("SSH certificate belongs to a different public key")
	}
	return cert, nil
}

// ReadCertificate reads and validates an OpenSSH user certificate file up to 1 MiB.
func ReadCertificate(path string, public ssh.PublicKey) (*ssh.Certificate, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if info.Size() > maxCertificateSize {
		return nil, errors.New("SSH certificate exceeds 1 MiB")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxCertificateSize+1))
	if err != nil {
		return nil, err
	}
	return CertificateFor(data, public)
}

func wrapCertificate(cert *ssh.Certificate, signer ssh.Signer) (ssh.Signer, error) {
	certified, err := ssh.NewCertSigner(cert, signer)
	if err != nil {
		return nil, fmt.Errorf("wrap SSH certificate %s: %w", ssh.FingerprintSHA256(cert.Key), err)
	}
	return certified, nil
}

// attachUserCertificate checks explicit host CertificateData, CredentialKey CertificateData,
// host CertificatePath, or a companion "<keyPath>-cert.pub" file and wraps signer
// using ssh.NewCertSigner when present. Mismatched or invalid certificates return
// an error instead of falling back silently to the bare key.
func attachUserCertificate(h model.HostConfig, keyPath, credCertData string, signer ssh.Signer) (ssh.Signer, error) {
	if signer == nil {
		return nil, nil
	}
	// If already a certificate signer, do not double wrap.
	if _, already := signer.PublicKey().(*ssh.Certificate); already {
		return signer, nil
	}

	candidates := []struct {
		label string
		data  string
	}{
		{"host certificateData", strings.TrimSpace(h.CertificateData)},
		{"credential certificateData", strings.TrimSpace(credCertData)},
	}
	for _, cand := range candidates {
		if cand.data == "" {
			continue
		}
		cert, err := CertificateFor([]byte(cand.data), signer.PublicKey())
		if err != nil {
			return nil, fmt.Errorf("%s: %w", cand.label, err)
		}
		return wrapCertificate(cert, signer)
	}

	if certPath := strings.TrimSpace(h.CertificatePath); certPath != "" {
		cert, err := ReadCertificate(certPath, signer.PublicKey())
		if err != nil {
			return nil, fmt.Errorf("certificate %s: %w", certPath, err)
		}
		return wrapCertificate(cert, signer)
	}

	if keyPath = strings.TrimSpace(keyPath); keyPath != "" {
		companion := keyPath + "-cert.pub"
		cert, err := ReadCertificate(companion, signer.PublicKey())
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return signer, nil
			}
			return nil, fmt.Errorf("companion certificate %s: %w", companion, err)
		}
		return wrapCertificate(cert, signer)
	}
	return signer, nil
}
