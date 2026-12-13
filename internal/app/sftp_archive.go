package app

import (
	"arcssh/internal/sshclient"
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"
)

const archiveExecTimeout = 5 * time.Minute

// shellQuote wraps s in strict POSIX single quotes so no metacharacter,
// variable expansion, command substitution, or glob can ever be interpreted.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func validateArchiveName(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "", errors.New("archive name is required")
	}
	if trimmed == "." || trimmed == ".." || strings.ContainsAny(trimmed, `/\`) ||
		strings.ContainsAny(trimmed, "\x00\r\n") || strings.Contains(trimmed, "..") {
		return "", fmt.Errorf("invalid archive name %q", name)
	}
	lower := strings.ToLower(trimmed)
	if !strings.HasSuffix(lower, ".tar.gz") && !strings.HasSuffix(lower, ".tgz") {
		trimmed += ".tar.gz"
	}
	return trimmed, nil
}

func commonRemoteParent(paths []string) (parent string, rels []string, err error) {
	if len(paths) == 0 {
		return "", nil, errors.New("at least one remote path is required")
	}
	cleaned := make([]string, len(paths))
	for i, p := range paths {
		if err := validRemote(p); err != nil {
			return "", nil, err
		}
		if strings.ContainsAny(p, "\r\n") {
			return "", nil, errors.New("remote path contains invalid control characters")
		}
		c := path.Clean(strings.TrimRight(p, "/"))
		if !strings.HasPrefix(c, "/") {
			return "", nil, errors.New("remote path must be absolute")
		}
		if c == "" || c == "/" || c == "." {
			return "", nil, errors.New("cannot compress root or current directory")
		}
		cleaned[i] = c
	}

	parent = path.Dir(cleaned[0])
	for _, c := range cleaned[1:] {
		for !isRemoteAncestor(parent, c) {
			next := path.Dir(parent)
			if next == parent {
				break
			}
			parent = next
		}
	}

	rels = make([]string, len(cleaned))
	prefix := parent
	if !strings.HasSuffix(prefix, "/") {
		prefix += "/"
	}
	for i, c := range cleaned {
		rel := strings.TrimPrefix(c, prefix)
		if rel == "" || rel == "." || rel == ".." || strings.HasPrefix(rel, "../") || strings.Contains(rel, "/../") || path.IsAbs(rel) {
			return "", nil, fmt.Errorf("cannot compute relative archive path for %q", c)
		}
		rels[i] = rel
	}
	return parent, rels, nil
}

func isRemoteAncestor(ancestor, child string) bool {
	if ancestor == "/" {
		return strings.HasPrefix(child, "/") && child != "/"
	}
	return strings.HasPrefix(child, ancestor+"/")
}

func buildCompressCommand(remotePaths []string, archiveName string) (archivePath string, command string, err error) {
	parent, rels, err := commonRemoteParent(remotePaths)
	if err != nil {
		return "", "", err
	}
	if strings.TrimSpace(archiveName) == "" {
		archiveName = path.Base(rels[0]) + ".tar.gz"
	}
	safeName, err := validateArchiveName(archiveName)
	if err != nil {
		return "", "", err
	}
	archivePath = path.Join(parent, safeName)
	for _, rel := range rels {
		if path.Join(parent, rel) == archivePath {
			return "", "", fmt.Errorf("archive path %q conflicts with source path", archivePath)
		}
	}
	var b strings.Builder
	b.WriteString("tar -czf ")
	b.WriteString(shellQuote(archivePath))
	b.WriteString(" -C ")
	b.WriteString(shellQuote(parent))
	b.WriteString(" --")
	for _, rel := range rels {
		b.WriteByte(' ')
		b.WriteString(shellQuote(rel))
	}
	return archivePath, b.String(), nil
}

func buildExtractCommand(remotePath string) (string, error) {
	if err := validRemote(remotePath); err != nil {
		return "", err
	}
	if strings.ContainsAny(remotePath, "\r\n") {
		return "", errors.New("remote path contains invalid control characters")
	}
	cleaned := path.Clean(strings.TrimRight(remotePath, "/"))
	if !strings.HasPrefix(cleaned, "/") {
		return "", errors.New("remote path must be absolute")
	}
	if cleaned == "" || cleaned == "/" || cleaned == "." {
		return "", errors.New("invalid archive path")
	}
	parentDir := path.Dir(cleaned)
	lower := strings.ToLower(cleaned)
	quotedArchive := shellQuote(cleaned)
	quotedDir := shellQuote(parentDir)
	switch {
	case strings.HasSuffix(lower, ".tar.gz"), strings.HasSuffix(lower, ".tgz"):
		return "tar -xzf " + quotedArchive + " -C " + quotedDir, nil
	case strings.HasSuffix(lower, ".tar"):
		return "tar -xf " + quotedArchive + " -C " + quotedDir, nil
	case strings.HasSuffix(lower, ".tar.bz2"):
		return "tar -xjf " + quotedArchive + " -C " + quotedDir, nil
	case strings.HasSuffix(lower, ".tar.xz"):
		return "tar -xJf " + quotedArchive + " -C " + quotedDir, nil
	case strings.HasSuffix(lower, ".zip"):
		return "unzip -o " + quotedArchive + " -d " + quotedDir, nil
	default:
		return "", fmt.Errorf("unsupported archive format: %s", path.Base(cleaned))
	}
}

func (a *App) SftpCompress(sessionId string, remotePaths []string, archiveName string) (string, error) {
	archivePath, cmd, err := buildCompressCommand(remotePaths, archiveName)
	if err != nil {
		return "", err
	}
	err = a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		execCtx, cancel := context.WithTimeout(ctx, archiveExecTimeout)
		defer cancel()
		res, execErr := session.ExecCommand(execCtx, cmd)
		if execErr != nil {
			return execErr
		}
		if res.ExitCode != 0 {
			msg := strings.TrimSpace(res.Stderr)
			if msg == "" {
				msg = strings.TrimSpace(res.Stdout)
			}
			if msg == "" {
				msg = fmt.Sprintf("tar exited with status %d", res.ExitCode)
			}
			return errors.New(msg)
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	return archivePath, nil
}

func (a *App) SftpExtract(sessionId, remotePath string) error {
	cmd, err := buildExtractCommand(remotePath)
	if err != nil {
		return err
	}
	return a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		execCtx, cancel := context.WithTimeout(ctx, archiveExecTimeout)
		defer cancel()
		res, execErr := session.ExecCommand(execCtx, cmd)
		if execErr != nil {
			return execErr
		}
		if res.ExitCode != 0 {
			msg := strings.TrimSpace(res.Stderr)
			if msg == "" {
				msg = strings.TrimSpace(res.Stdout)
			}
			if msg == "" {
				msg = fmt.Sprintf("extract exited with status %d", res.ExitCode)
			}
			return errors.New(msg)
		}
		return nil
	})
}
