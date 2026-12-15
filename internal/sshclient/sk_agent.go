package sshclient

import (
	"arcssh/internal/fidoaskpass"
	"arcssh/internal/model"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

const (
	skAgentStartTimeout = 10 * time.Second
	skAgentAddTimeout   = 3 * time.Minute
	skPromptTimeout     = 3 * time.Minute
	skTokenBytes        = 24
)

// skPromptFunc asks the UI for a FIDO2/U2F PIN/passphrase or notifies on device interaction.
type skPromptFunc func(ctx context.Context, prompt string) (string, error)

// pendingSecurityKeySigner offers an sk-* public key to the server during the
// publickey probe phase without spawning ssh-agent or touching the device.
// Only when the server accepts the public key and calls Sign/SignWithAlgorithm
// does it initialize the short-lived per-handshake agent.
type pendingSecurityKeySigner struct {
	public    ssh.PublicKey
	keyPath   string
	keyBytes  []byte
	sysAgent  agent.ExtendedAgent
	prompt    skPromptFunc
	ephemeral *ephemeralSKAgent

	mu       sync.Mutex
	resolved ssh.Signer
	err      error
}

func (s *pendingSecurityKeySigner) PublicKey() ssh.PublicKey { return s.public }

func (s *pendingSecurityKeySigner) Algorithms() []string {
	return []string{s.public.Type()}
}

func (s *pendingSecurityKeySigner) Sign(r io.Reader, data []byte) (*ssh.Signature, error) {
	resolved, err := s.resolve()
	if err != nil {
		return nil, err
	}
	return resolved.Sign(r, data)
}

func (s *pendingSecurityKeySigner) SignWithAlgorithm(r io.Reader, data []byte, algorithm string) (*ssh.Signature, error) {
	resolved, err := s.resolve()
	if err != nil {
		return nil, err
	}
	if algo, ok := resolved.(ssh.AlgorithmSigner); ok {
		return algo.SignWithAlgorithm(r, data, algorithm)
	}
	return resolved.Sign(r, data)
}

func (s *pendingSecurityKeySigner) resolve() (ssh.Signer, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.resolved != nil || s.err != nil {
		return s.resolved, s.err
	}
	// First check if a running system/custom agent already holds this key.
	if s.sysAgent != nil {
		if signers, err := s.sysAgent.Signers(); err == nil {
			for _, ag := range signers {
				if bytes.Equal(ag.PublicKey().Marshal(), s.public.Marshal()) {
					s.resolved = ag
					return ag, nil
				}
			}
		}
	}
	if s.ephemeral == nil {
		s.err = fmt.Errorf("security key %s requires an ssh-agent", ssh.FingerprintSHA256(s.public))
		return nil, s.err
	}
	signer, err := s.ephemeral.prepareSigner(s.public, s.keyPath, s.keyBytes, s.prompt)
	if err != nil {
		s.err = err
		return nil, err
	}
	s.resolved = signer
	return signer, nil
}

// ephemeralSKAgent manages a per-handshake temporary ssh-agent and private
// fidoaskpass IPC channel that is destroyed as soon as the SSH handshake finishes.
type ephemeralSKAgent struct {
	mu      sync.Mutex
	started bool
	closed  bool
	dir     string
	socket  string
	pid     int
	agent   string
	sshAdd  string
	prompts *skPromptServer
	keys    map[string]bool
	closers []io.Closer
}

func newEphemeralSKAgent() *ephemeralSKAgent {
	return &ephemeralSKAgent{keys: make(map[string]bool)}
}

func (a *ephemeralSKAgent) Close() {
	if a == nil {
		return
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return
	}
	a.closed = true
	closers := a.closers
	a.closers = nil
	prompts := a.prompts
	a.prompts = nil
	agentExe := a.agent
	sock := a.socket
	pid := a.pid
	dir := a.dir
	a.mu.Unlock()

	for _, c := range closers {
		_ = c.Close()
	}
	if prompts != nil {
		prompts.close()
	}
	if pid > 0 && agentExe != "" {
		killSKAgent(agentExe, sock, pid)
	}
	if dir != "" {
		_ = os.RemoveAll(dir)
	}
}

func (a *ephemeralSKAgent) prepareSigner(pub ssh.PublicKey, keyPath string, keyBytes []byte, prompt skPromptFunc) (ssh.Signer, error) {
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil, errors.New("security-key agent has been shut down")
	}
	if err := a.startLocked(prompt); err != nil {
		a.mu.Unlock()
		return nil, err
	}
	socket := a.socket
	agentAdd := a.sshAdd
	agentExe := a.agent
	pid := a.pid
	dir := a.dir
	prompts := a.prompts
	a.mu.Unlock()

	fp := ssh.FingerprintSHA256(pub)
	if err := a.addKey(fp, keyPath, keyBytes, dir, socket, pid, agentExe, agentAdd, prompts); err != nil {
		return nil, err
	}

	conn, err := dialSKAgentSocket(socket, 3*time.Second)
	if err != nil {
		return nil, fmt.Errorf("dial ephemeral ssh-agent %s: %w", socket, err)
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		_ = conn.Close()
		return nil, errors.New("security-key agent has been shut down")
	}
	a.closers = append(a.closers, conn)
	a.mu.Unlock()

	signers, err := agent.NewClient(conn).Signers()
	if err != nil {
		return nil, err
	}
	for _, s := range signers {
		if bytes.Equal(s.PublicKey().Marshal(), pub.Marshal()) {
			return s, nil
		}
	}
	return nil, errors.New("ephemeral ssh-agent does not offer the loaded security key")
}

func (a *ephemeralSKAgent) startLocked(prompt skPromptFunc) error {
	if a.started {
		return nil
	}
	agentPath, err := findModernSSHAgent()
	if err != nil {
		return err
	}
	sshAddPath, err := findCompanionSSHAdd(agentPath)
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "arcssh-sk-")
	if err != nil {
		return fmt.Errorf("create security-key temp dir: %w", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		_ = os.RemoveAll(dir)
		return fmt.Errorf("chmod security-key temp dir: %w", err)
	}
	if err := restrictPathToCurrentUser(dir); err != nil {
		_ = os.RemoveAll(dir)
		return fmt.Errorf("restrict security-key temp dir ACL: %w", err)
	}
	prompts, err := newSKPromptServer(dir, prompt)
	if err != nil {
		_ = os.RemoveAll(dir)
		return err
	}
	socket := filepath.Join(dir, "agent.sock")
	output, err := runSKAgentProcess(agentPath, socket, prompts.env())
	if err != nil {
		output, err = runSKAgentProcess(agentPath, "", prompts.env())
		if err != nil {
			prompts.close()
			_ = os.RemoveAll(dir)
			return fmt.Errorf("start ssh-agent: %w", err)
		}
		socket = ""
	}
	agentSocket, pid := parseSKAgentOutput(output)
	if agentSocket != "" {
		socket = agentSocket
	}
	if socket == "" || pid == 0 {
		prompts.close()
		_ = os.RemoveAll(dir)
		return errors.New("ssh-agent started without reporting SSH_AUTH_SOCK and SSH_AGENT_PID")
	}
	a.started = true
	a.dir = dir
	a.socket = socket
	a.pid = pid
	a.agent = agentPath
	a.sshAdd = sshAddPath
	a.prompts = prompts
	return nil
}

func (a *ephemeralSKAgent) addKey(fp, keyPath string, keyBytes []byte, dir, socket string, pid int, agentExe, sshAddExe string, prompts *skPromptServer) error {
	a.mu.Lock()
	if a.keys[fp] {
		a.mu.Unlock()
		return nil
	}
	a.mu.Unlock()

	targetPath := keyPath
	if len(keyBytes) > 0 {
		tmp, err := os.CreateTemp(dir, "sk-key-*")
		if err != nil {
			return fmt.Errorf("create temp security key file: %w", err)
		}
		targetPath = tmp.Name()
		defer os.Remove(targetPath)
		if err := tmp.Chmod(0o600); err != nil {
			_ = tmp.Close()
			return fmt.Errorf("chmod temp security key file: %w", err)
		}
		if _, err := tmp.Write(keyBytes); err != nil {
			_ = tmp.Close()
			return fmt.Errorf("write temp security key file: %w", err)
		}
		if err := tmp.Close(); err != nil {
			return fmt.Errorf("close temp security key file: %w", err)
		}
		if err := restrictPathToCurrentUser(targetPath); err != nil {
			return fmt.Errorf("restrict temp security key file ACL: %w", err)
		}
	} else if targetPath == "" {
		return errors.New("security key has neither file path nor key data")
	}

	ctx, cancel := context.WithTimeout(context.Background(), skAgentAddTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, sshAddExe, targetPath)
	hideSKAgentWindow(cmd)
	env := append(os.Environ(), prompts.env()...)
	env = append(env,
		"SSH_AUTH_SOCK="+socket,
		fmt.Sprintf("SSH_AGENT_PID=%d", pid),
	)
	cmd.Env = prependEnvPath(env, filepath.Dir(sshAddExe), filepath.Dir(agentExe))
	var output bytes.Buffer
	cmd.Stdout = &output
	cmd.Stderr = &output
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(output.String())
		if len(detail) > 400 {
			detail = detail[:400]
		}
		if detail == "" {
			detail = err.Error()
		}
		return fmt.Errorf("ssh-add security key: %s", detail)
	}
	a.mu.Lock()
	a.keys[fp] = true
	a.mu.Unlock()
	return nil
}

func findModernSSHAgent() (string, error) {
	if path := strings.TrimSpace(os.Getenv("ARCSSH_SSH_AGENT")); path != "" {
		return path, nil
	}
	var candidates []string
	switch runtime.GOOS {
	case "darwin":
		candidates = append(candidates,
			"/opt/homebrew/bin/ssh-agent",
			"/usr/local/bin/ssh-agent",
			"/usr/bin/ssh-agent",
		)
	case "windows":
		for _, root := range []string{
			os.Getenv("ProgramFiles"),
			os.Getenv("ProgramFiles(x86)"),
			filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs"),
		} {
			if root != "" {
				candidates = append(candidates, filepath.Join(root, "Git", "usr", "bin", "ssh-agent.exe"))
			}
		}
		for _, scoop := range []string{
			os.Getenv("SCOOP"),
			filepath.Join(os.Getenv("USERPROFILE"), "scoop"),
			filepath.Join(os.Getenv("ProgramData"), "scoop"),
		} {
			if scoop != "" {
				candidates = append(candidates, filepath.Join(scoop, "apps", "git", "current", "usr", "bin", "ssh-agent.exe"))
			}
		}
		if gitPath, err := exec.LookPath("git"); err == nil {
			dir := filepath.Dir(gitPath)
			parent := filepath.Dir(dir)
			grandparent := filepath.Dir(parent)
			candidates = append(candidates,
				filepath.Join(dir, "ssh-agent.exe"),
				filepath.Join(parent, "usr", "bin", "ssh-agent.exe"),
				filepath.Join(grandparent, "usr", "bin", "ssh-agent.exe"),
			)
		}
		candidates = append(candidates,
			`C:\msys64\usr\bin\ssh-agent.exe`,
			`C:\cygwin64\bin\ssh-agent.exe`,
		)
	}
	if path, err := exec.LookPath("ssh-agent"); err == nil {
		candidates = append(candidates, path)
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c, nil
		}
	}
	return "", errors.New("modern OpenSSH ssh-agent not found (install Git for Windows or OpenSSH with FIDO2 support)")
}

func findCompanionSSHAdd(agentPath string) (string, error) {
	if path := strings.TrimSpace(os.Getenv("ARCSSH_SSH_ADD")); path != "" {
		return path, nil
	}
	base := "ssh-add"
	if runtime.GOOS == "windows" {
		base = "ssh-add.exe"
	}
	cand := filepath.Join(filepath.Dir(agentPath), base)
	if info, err := os.Stat(cand); err == nil && !info.IsDir() {
		return cand, nil
	}
	if path, err := exec.LookPath(base); err == nil {
		return path, nil
	}
	return "", errors.New("ssh-add executable not found")
}

func runSKAgentProcess(agentPath, socket string, env []string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), skAgentStartTimeout)
	defer cancel()
	args := []string{"-s"}
	if socket != "" {
		args = append(args, "-a", socket)
	}
	cmd := exec.CommandContext(ctx, agentPath, args...)
	hideSKAgentWindow(cmd)
	cmd.Env = prependEnvPath(append(os.Environ(), env...), filepath.Dir(agentPath))
	out, err := cmd.Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && len(exitErr.Stderr) > 0 {
			return nil, fmt.Errorf("%w: %s", err, strings.TrimSpace(string(exitErr.Stderr)))
		}
		return nil, err
	}
	return out, nil
}

func parseSKAgentOutput(output []byte) (socket string, pid int) {
	for _, line := range strings.Split(string(output), "\n") {
		line = strings.TrimSpace(line)
		if val, ok := strings.CutPrefix(line, "SSH_AUTH_SOCK="); ok {
			socket = strings.TrimSpace(strings.SplitN(val, ";", 2)[0])
		}
		if val, ok := strings.CutPrefix(line, "SSH_AGENT_PID="); ok {
			val = strings.TrimSpace(strings.SplitN(val, ";", 2)[0])
			_, _ = fmt.Sscanf(val, "%d", &pid)
		}
	}
	return socket, pid
}

func killSKAgent(agentPath, socket string, pid int) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, agentPath, "-k")
	hideSKAgentWindow(cmd)
	cmd.Env = prependEnvPath([]string{
		"PATH=" + os.Getenv("PATH"),
		"SSH_AUTH_SOCK=" + socket,
		fmt.Sprintf("SSH_AGENT_PID=%d", pid),
	}, filepath.Dir(agentPath))
	if err := cmd.Run(); err != nil && runtime.GOOS != "windows" {
		if proc, findErr := os.FindProcess(pid); findErr == nil {
			_ = proc.Kill()
		}
	}
}

func prependEnvPath(env []string, dirs ...string) []string {
	out := make([]string, len(env))
	copy(out, env)
	pathIdx := -1
	pathKey := "PATH"
	pathVal := ""
	for i, entry := range out {
		k, v, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if k == "PATH" || (runtime.GOOS == "windows" && strings.EqualFold(k, "PATH")) {
			pathIdx = i
			pathKey = k
			pathVal = v
		}
	}
	existing := filepath.SplitList(pathVal)
	var prepend []string
	for _, dir := range dirs {
		if dir == "" || dir == "." {
			continue
		}
		clean := filepath.Clean(dir)
		dup := false
		for _, item := range existing {
			if (runtime.GOOS == "windows" && strings.EqualFold(filepath.Clean(item), clean)) || filepath.Clean(item) == clean {
				dup = true
				break
			}
		}
		if !dup {
			prepend = append(prepend, clean)
		}
	}
	if len(prepend) == 0 {
		return out
	}
	combined := append(prepend, existing...)
	entry := pathKey + "=" + strings.Join(combined, string(os.PathListSeparator))
	if pathIdx >= 0 {
		out[pathIdx] = entry
	} else {
		out = append(out, entry)
	}
	return out
}

type skPromptServer struct {
	listener fidoaskpass.ListenCloser
	address  string
	token    string
	exe      string
	prompt   skPromptFunc
	once     sync.Once
}

func newSKPromptServer(dir string, prompt skPromptFunc) (*skPromptServer, error) {
	listener, address, err := fidoaskpass.Listen(dir)
	if err != nil {
		return nil, fmt.Errorf("open fidoaskpass channel: %w", err)
	}
	var tokBytes [skTokenBytes]byte
	if _, err := rand.Read(tokBytes[:]); err != nil {
		_ = listener.Close()
		return nil, err
	}
	exe, err := os.Executable()
	if err != nil {
		_ = listener.Close()
		return nil, fmt.Errorf("resolve executable for SSH_ASKPASS: %w", err)
	}
	srv := &skPromptServer{
		listener: listener,
		address:  address,
		token:    hex.EncodeToString(tokBytes[:]),
		exe:      exe,
		prompt:   prompt,
	}
	go srv.serve()
	return srv, nil
}

func (s *skPromptServer) env() []string {
	return []string{
		"SSH_ASKPASS=" + s.exe,
		"SSH_ASKPASS_REQUIRE=force",
		fidoaskpass.EnvFlag + "=1",
		fidoaskpass.EnvSocket + "=" + s.address,
		fidoaskpass.EnvToken + "=" + s.token,
	}
}

func (s *skPromptServer) serve() {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		go s.handle(conn)
	}
}

func (s *skPromptServer) handle(conn fidoaskpass.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(skPromptTimeout))
	var req fidoaskpass.Request
	if err := json.NewDecoder(conn).Decode(&req); err != nil {
		return
	}
	if req.Token != s.token || s.prompt == nil {
		_ = json.NewEncoder(conn).Encode(fidoaskpass.Response{})
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), skPromptTimeout)
	defer cancel()
	ans, err := s.prompt(ctx, req.Prompt)
	_ = json.NewEncoder(conn).Encode(fidoaskpass.Response{OK: err == nil, Response: ans})
}

func (s *skPromptServer) close() {
	s.once.Do(func() {
		_ = s.listener.Close()
	})
}

func makeHostSKPromptFunc(ctx context.Context, h model.HostConfig, handshakePrompt AuthPromptFunc) skPromptFunc {
	if handshakePrompt == nil {
		return nil
	}
	return func(callCtx context.Context, promptText string) (string, error) {
		msg := strings.TrimSpace(promptText)
		if msg == "" {
			msg = "请输入硬件安全密钥口令或触碰安全密钥确认"
		}
		answers, accepted, err := handshakePrompt(callCtx, model.AuthPromptChallenge{
			ChallengeID: uuid.NewString(),
			Host:        h.Host,
			Port:        h.Port,
			Username:    h.Auth.Username,
			Title:       "security-key",
			Instruction: msg,
			Questions: []model.AuthPromptQuestion{
				{Prompt: msg, Echo: false},
			},
		})
		if err != nil {
			return "", err
		}
		if !accepted {
			return "", errAuthCancelled
		}
		if len(answers) == 0 {
			return "", nil
		}
		return answers[0], nil
	}
}
