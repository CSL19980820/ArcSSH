package app

import (
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/sshclient"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

// KeyGenerateRequest defines parameters for pure-Go SSH keypair generation.
type KeyGenerateRequest struct {
	Name       string `json:"name"`
	KeyType    string `json:"keyType"` // "ed25519" | "rsa-2048" | "rsa-4096" | "ecdsa-256" | "ecdsa-384"
	Passphrase string `json:"passphrase,omitempty"`
	Comment    string `json:"comment,omitempty"`
	Note       string `json:"note,omitempty"`
}

// DeployPublicKeyResult reports the outcome of one-click ssh-copy-id deployment.
type DeployPublicKeyResult struct {
	HostID          string `json:"hostId"`
	KeyID           string `json:"keyId"`
	AlreadyPresent  bool   `json:"alreadyPresent"`
	SwitchedHostKey bool   `json:"switchedHostKey"`
	Message         string `json:"message"`
}

func (a *App) ListCredentialKeys() ([]model.CredentialKey, error) {
	if err := a.guardAppLock(); err != nil {
		return nil, err
	}
	return a.store.ListCredentialKeys(), nil
}

func (a *App) SaveCredentialKey(k model.CredentialKey) (model.CredentialKey, error) {
	if err := a.guardAppLock(); err != nil {
		return model.CredentialKey{}, err
	}
	// If user imported a raw private key without public key/fingerprint, derive them automatically.
	if k.PrivateKeyRef != "" && k.PrivateKeyRef != "[sealed]" && (k.PublicKey == "" || k.Fingerprint == "" || k.KeyType == "") {
		var (
			signer ssh.Signer
			err    error
		)
		if k.PassphraseRef != "" && k.PassphraseRef != "[sealed]" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(k.PrivateKeyRef), []byte(k.PassphraseRef))
		} else {
			signer, err = ssh.ParsePrivateKey([]byte(k.PrivateKeyRef))
		}
		if err == nil && signer != nil {
			pub := signer.PublicKey()
			if k.PublicKey == "" {
				k.PublicKey = strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pub)))
			}
			if k.Fingerprint == "" {
				k.Fingerprint = ssh.FingerprintSHA256(pub)
			}
			if k.KeyType == "" {
				k.KeyType = pub.Type()
			}
		}
	}
	return a.store.SaveCredentialKey(k)
}

func (a *App) DeleteCredentialKey(id string) error {
	if err := a.guardAppLock(); err != nil {
		return err
	}
	return a.store.DeleteCredentialKey(id)
}

// GenerateCredentialKey creates an OpenSSH keypair purely in Go (zero dependency
// on external ssh-keygen), encrypts the private key/passphrase via Store, and returns
// the public CredentialKey metadata (with public key & SHA256 fingerprint).
func (a *App) GenerateCredentialKey(req KeyGenerateRequest) (model.CredentialKey, error) {
	if err := a.guardAppLock(); err != nil {
		return model.CredentialKey{}, err
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return model.CredentialKey{}, errors.New("密钥名称不能为空")
	}
	keyType := strings.ToLower(strings.TrimSpace(req.KeyType))
	if keyType == "" {
		keyType = "ed25519"
	}
	comment := strings.TrimSpace(req.Comment)
	if comment == "" {
		comment = name + "@arcssh"
	}

	var (
		privKey    any
		pubKeyRaw  any
		algoLabel  string
		err        error
	)
	switch keyType {
	case "ed25519":
		pub, priv, genErr := ed25519.GenerateKey(rand.Reader)
		privKey, pubKeyRaw, algoLabel, err = priv, pub, "ed25519", genErr
	case "rsa", "rsa-2048":
		priv, genErr := rsa.GenerateKey(rand.Reader, 2048)
		if genErr == nil {
			privKey, pubKeyRaw, algoLabel = priv, &priv.PublicKey, "rsa-2048"
		}
		err = genErr
	case "rsa-4096":
		priv, genErr := rsa.GenerateKey(rand.Reader, 4096)
		if genErr == nil {
			privKey, pubKeyRaw, algoLabel = priv, &priv.PublicKey, "rsa-4096"
		}
		err = genErr
	case "ecdsa", "ecdsa-256":
		priv, genErr := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if genErr == nil {
			privKey, pubKeyRaw, algoLabel = priv, &priv.PublicKey, "ecdsa-256"
		}
		err = genErr
	case "ecdsa-384":
		priv, genErr := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
		if genErr == nil {
			privKey, pubKeyRaw, algoLabel = priv, &priv.PublicKey, "ecdsa-384"
		}
		err = genErr
	default:
		return model.CredentialKey{}, fmt.Errorf("不支持的密钥算法: %s", keyType)
	}
	if err != nil {
		return model.CredentialKey{}, fmt.Errorf("生成密钥对失败: %w", err)
	}

	var pemBlock *pem.Block
	if req.Passphrase != "" {
		pemBlock, err = ssh.MarshalPrivateKeyWithPassphrase(privKey, comment, []byte(req.Passphrase))
	} else {
		pemBlock, err = ssh.MarshalPrivateKey(privKey, comment)
	}
	if err != nil {
		return model.CredentialKey{}, fmt.Errorf("封装 OpenSSH 私钥失败: %w", err)
	}
	privPem := string(pem.EncodeToMemory(pemBlock))

	sshPub, err := ssh.NewPublicKey(pubKeyRaw)
	if err != nil {
		return model.CredentialKey{}, fmt.Errorf("生成 OpenSSH 公钥失败: %w", err)
	}
	pubLine := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(sshPub)))
	if comment != "" {
		pubLine += " " + comment
	}

	return a.store.SaveCredentialKey(model.CredentialKey{
		Name:          name,
		KeyType:       algoLabel,
		PublicKey:     pubLine,
		PrivateKeyRef: privPem,
		PassphraseRef: req.Passphrase,
		Fingerprint:   ssh.FingerprintSHA256(sshPub),
		Note:          strings.TrimSpace(req.Note),
	})
}

// DeployPublicKeyToHost performs idempotent ssh-copy-id: creates ~/.ssh (0700),
// checks if the public key already exists in ~/.ssh/authorized_keys, appends it
// with strict 0600 permissions, and optionally switches the host to use this key.
func (a *App) DeployPublicKeyToHost(keyId, hostId string, switchHostAuth bool) (DeployPublicKeyResult, error) {
	if err := a.guardAppLock(); err != nil {
		return DeployPublicKeyResult{}, err
	}
	key, err := a.store.GetCredentialKeyDecrypted(keyId)
	if err != nil {
		return DeployPublicKeyResult{}, err
	}
	pubLine := strings.TrimSpace(key.PublicKey)
	if pubLine == "" || strings.ContainsAny(pubLine, "\r\n") {
		return DeployPublicKeyResult{}, errors.New("无效的 SSH 公钥内容")
	}

	host, err := a.store.ResolveHostForConnect(hostId)
	if err != nil {
		return DeployPublicKeyResult{}, err
	}
	if host.ReadOnly {
		return DeployPublicKeyResult{}, errors.New("目标主机处于只读保护模式，禁止写入 authorized_keys")
	}

	// Single-quote shell escaping (safe against arbitrary comments or spaces).
	escaped := "'" + strings.ReplaceAll(pubLine, "'", `'\''`) + "'"
	posixScript := fmt.Sprintf(
		`umask 077; mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys; if grep -Fqx -- %s ~/.ssh/authorized_keys; then printf 'EXISTS'; else printf '%%s\n' %s >> ~/.ssh/authorized_keys && printf 'ADDED'; fi`,
		escaped, escaped,
	)
	winCmd := monitor.EncodePowerShellCommand(buildWindowsAuthorizedKeysScript(pubLine))

	ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
	defer cancel()

	var (
		outcome     string
		usedWindows bool
	)
	err = a.sessions.WithHost(ctx, host, true, func(runCtx context.Context, conn *sshclient.Connection) error {
		if monitor.IsWindowsServer(conn.Client) || strings.EqualFold(strings.TrimSpace(host.OSHint), "windows") {
			usedWindows = true
			out, runErr := conn.Output(runCtx, winCmd)
			if runErr != nil {
				return runErr
			}
			outcome = strings.TrimSpace(string(out))
			return nil
		}
		out, runErr := conn.Output(runCtx, posixScript)
		if runErr == nil {
			outcome = strings.TrimSpace(string(out))
			return nil
		}
		if wOut, wErr := conn.Output(runCtx, winCmd); wErr == nil {
			usedWindows = true
			outcome = strings.TrimSpace(string(wOut))
			return nil
		}
		return runErr
	})
	if err != nil {
		return DeployPublicKeyResult{}, fmt.Errorf("部署公钥到远端主机失败: %w", err)
	}

	res := DeployPublicKeyResult{
		HostID:         hostId,
		KeyID:          keyId,
		AlreadyPresent: outcome == "EXISTS",
	}

	if switchHostAuth {
		editHost, gErr := a.store.GetHostForEdit(hostId)
		if gErr == nil {
			editHost.CredentialKeyID = keyId
			editHost.Auth.Method = "key"
			if _, sErr := a.store.SaveHost(editHost); sErr == nil {
				res.SwitchedHostKey = true
			}
		}
	}

	if res.AlreadyPresent {
		res.Message = "公钥已存在于远端 authorized_keys，跳过重复追加"
	} else if usedWindows {
		res.Message = "公钥已安全写入远端 Windows authorized_keys"
	} else {
		res.Message = "公钥已安全写入远端 ~/.ssh/authorized_keys"
	}
	return res, nil
}

func buildWindowsAuthorizedKeysScript(pubLine string) string {
	pubB64 := base64.StdEncoding.EncodeToString([]byte(pubLine))
	return fmt.Sprintf(`
$pub = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('%s')).Trim()
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$pr = New-Object Security.Principal.WindowsPrincipal($id)
$isAdmin = $pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or ($id.Groups -contains [Security.Principal.SecurityIdentifier]'S-1-5-32-544')
if (-not $isAdmin) {
  $wg = (whoami /groups 2>$null) -join "`+"`n"+`"
  if ($wg -match 'S-1-5-32-544') { $isAdmin = $true }
}
if ($isAdmin) {
  $dir = Join-Path $env:ProgramData 'ssh'
  $file = Join-Path $dir 'administrators_authorized_keys'
} else {
  $dir = Join-Path $env:USERPROFILE '.ssh'
  $file = Join-Path $dir 'authorized_keys'
}
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$exists = $false
if (Test-Path -LiteralPath $file) {
  $lines = [System.IO.File]::ReadAllLines($file, $utf8NoBom)
  foreach ($line in $lines) {
    if ($line.Trim() -eq $pub) { $exists = $true; break }
  }
}
if (-not $exists) {
  $content = if (Test-Path -LiteralPath $file) { [System.IO.File]::ReadAllText($file, $utf8NoBom) } else { '' }
  if ($content.Length -gt 0 -and -not $content.EndsWith("`+"`n"+`")) { $pub = "`+"`r`n"+`" + $pub }
  [System.IO.File]::AppendAllText($file, $pub + "`+"`r`n"+`", $utf8NoBom)
}
if ($isAdmin) {
  & icacls $file /inheritance:r /grant "*S-1-5-18:F" /grant "*S-1-5-32-544:F" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed with exit code $LASTEXITCODE" }
}
if ($exists) { Write-Output 'EXISTS' } else { Write-Output 'ADDED' }
`, pubB64)
}

func (a *App) ListIdentities() ([]model.Identity, error) {
	if err := a.guardAppLock(); err != nil {
		return nil, err
	}
	return a.store.ListIdentities(), nil
}

func (a *App) SaveIdentity(item model.Identity) (model.Identity, error) {
	if err := a.guardAppLock(); err != nil {
		return model.Identity{}, err
	}
	return a.store.SaveIdentity(item)
}

func (a *App) DeleteIdentity(id string) error {
	if err := a.guardAppLock(); err != nil {
		return err
	}
	return a.store.DeleteIdentity(id)
}

func (a *App) ListProxyProfiles() ([]model.ProxyProfile, error) {
	if err := a.guardAppLock(); err != nil {
		return nil, err
	}
	return a.store.ListProxyProfiles(), nil
}

func (a *App) SaveProxyProfile(item model.ProxyProfile) (model.ProxyProfile, error) {
	if err := a.guardAppLock(); err != nil {
		return model.ProxyProfile{}, err
	}
	return a.store.SaveProxyProfile(item)
}

func (a *App) DeleteProxyProfile(id string) error {
	if err := a.guardAppLock(); err != nil {
		return err
	}
	return a.store.DeleteProxyProfile(id)
}
