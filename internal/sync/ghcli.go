package sync

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

var (
	ErrNoGHCLI          = errors.New("gist: the GitHub CLI (gh) was not found")
	ErrGHCLINotSignedIn = errors.New("gist: the GitHub CLI is not signed in to that host")
)

const ghCLITimeout = 15 * time.Second

var ghPath = findGH

func findGH() (string, error) {
	name := "gh"
	if runtime.GOOS == "windows" {
		name = "gh.exe"
	}
	if p, err := exec.LookPath(name); err == nil {
		return p, nil
	}
	for _, dir := range ghInstallDirs() {
		candidate := filepath.Join(dir, name)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate, nil
		}
	}
	return "", ErrNoGHCLI
}

func ghInstallDirs() []string {
	var dirs []string
	if runtime.GOOS == "windows" {
		for _, root := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA")} {
			if root != "" {
				dirs = append(dirs, filepath.Join(root, "GitHub CLI"), filepath.Join(root, "Programs", "GitHub CLI"))
			}
		}
		return dirs
	}
	dirs = append(dirs, "/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/home/linuxbrew/.linuxbrew/bin", "/snap/bin")
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		for _, sub := range []string{".local/bin", "bin", ".nix-profile/bin"} {
			dirs = append(dirs, filepath.Join(home, filepath.FromSlash(sub)))
		}
	}
	return dirs
}

// CLIHost returns the GitHub CLI hostname corresponding to apiBase.
func CLIHost(apiBase string) string {
	parsed, err := url.Parse(apiBase)
	if err != nil || parsed.Hostname() == "" {
		return "github.com"
	}
	host := parsed.Hostname()
	if strings.EqualFold(host, "api.github.com") {
		return "github.com"
	}
	return host
}

var readGHCLIToken = cliToken

// UseGitHubCLIForTests overrides `gh auth token` resolution in tests and returns a restore callback.
func UseGitHubCLIForTests(fn func(host string) (string, error)) func() {
	prev := readGHCLIToken
	readGHCLIToken = func(_ context.Context, host string) (string, error) {
		return fn(host)
	}
	return func() {
		readGHCLIToken = prev
	}
}

func cliToken(ctx context.Context, host string) (string, error) {
	bin, err := ghPath()
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, ghCLITimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, bin, "auth", "token", "--hostname", host)
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1", "NO_COLOR=1", "GH_NO_UPDATE_NOTIFIER=1")
	hideGHWindow(cmd)

	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return "", fmt.Errorf("gist: the GitHub CLI did not answer: %w", ctx.Err())
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			detail := strings.Join(strings.Fields(stderr.String()), " ")
			return "", fmt.Errorf("%w (%s)", ErrGHCLINotSignedIn, detail)
		}
		return "", fmt.Errorf("gist: the GitHub CLI could not run: %w", err)
	}
	token := strings.TrimSpace(stdout.String())
	if token == "" || strings.ContainsAny(token, " \r\n\x00") {
		return "", fmt.Errorf("%w (no token)", ErrGHCLINotSignedIn)
	}
	return token, nil
}
