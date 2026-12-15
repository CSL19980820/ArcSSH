// Package crashlog manages ArcSSH's runtime crash output (debug.SetCrashOutput),
// 1 MiB rotating arcssh.log files, clean-exit zero-byte cleanup, 5-file crash
// archival, and fault-tolerant multi-writers safe for GUI processes without stderr.
package crashlog

import (
	"arcssh/internal/model"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
)

const (
	logName        = "arcssh.log"
	crashName      = "crash.log"
	crashPrefix    = "crash-"
	crashSuffix    = ".log"
	maxLogBytes    = 1 << 20 // 1 MiB
	keptCrashes    = 5
	maxCrashReport = 64 << 10
)

// Dir returns the logs directory under dataDir (<DataDir>/logs).
func Dir(dataDir string) string {
	return filepath.Join(dataDir, "logs")
}

// Session holds open log and crash-output files for one process run.
type Session struct {
	dir           string
	PreviousCrash string

	mu    sync.Mutex
	log   *os.File
	size  int64
	crash *os.File
}

// Start initializes crash output and rotating arcssh.log inside dir, archiving any
// non-empty crash.log left by the previous run (retaining the latest 5 archives).
func Start(dir string) (*Session, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("crashlog: create dir: %w", err)
	}
	sess := &Session{dir: dir}
	sess.PreviousCrash = keepPreviousCrash(dir)

	logPath := filepath.Join(dir, logName)
	logFile, err := os.OpenFile(logPath, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return nil, fmt.Errorf("crashlog: open log: %w", err)
	}
	sess.log = logFile
	if info, serr := logFile.Stat(); serr == nil {
		sess.size = info.Size()
	}

	crashPath := filepath.Join(dir, crashName)
	crashFile, err := os.OpenFile(crashPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		_ = logFile.Close()
		return nil, fmt.Errorf("crashlog: open crash.log: %w", err)
	}
	sess.crash = crashFile
	if err := debug.SetCrashOutput(crashFile, debug.CrashOptions{}); err != nil {
		_ = crashFile.Close()
		_ = logFile.Close()
		return nil, fmt.Errorf("crashlog: SetCrashOutput: %w", err)
	}
	return sess, nil
}

// Write appends p to arcssh.log, rotating to arcssh.log.1 at 1 MiB.
// Never returns an error so callers (such as SafeMultiWriter / log.SetOutput) cannot fail.
func (s *Session) Write(p []byte) (int, error) {
	if s == nil {
		return len(p), nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.log == nil {
		return len(p), nil
	}
	if s.size+int64(len(p)) > maxLogBytes {
		s.rotateLocked()
	}
	if n, err := s.log.Write(p); err == nil {
		s.size += int64(n)
	}
	return len(p), nil
}

var _ io.Writer = (*Session)(nil)

func (s *Session) rotateLocked() {
	if s.log != nil {
		_ = s.log.Close()
		s.log = nil
	}
	cur := filepath.Join(s.dir, logName)
	_ = os.Remove(cur + ".1")
	_ = os.Rename(cur, cur+".1")
	f, err := os.OpenFile(cur, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	s.log = f
	s.size = 0
}

// Close detaches runtime crash output, closes open files, and removes a 0-byte crash.log
// so clean exits are never mistaken for a crash on the next startup.
func (s *Session) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.crash != nil {
		_ = debug.SetCrashOutput(nil, debug.CrashOptions{})
		_ = s.crash.Close()
		s.crash = nil
		crashPath := filepath.Join(s.dir, crashName)
		if info, err := os.Stat(crashPath); err == nil && info.Size() == 0 {
			_ = os.Remove(crashPath)
		}
	}
	if s.log != nil {
		_ = s.log.Close()
		s.log = nil
	}
}

// CrashLogPath returns the active crash.log path in s.dir.
func (s *Session) CrashLogPath() string {
	return filepath.Join(s.dir, crashName)
}

func keepPreviousCrash(dir string) string {
	cur := filepath.Join(dir, crashName)
	info, err := os.Stat(cur)
	if err != nil || info.Size() == 0 {
		if err == nil && info.Size() == 0 {
			_ = os.Remove(cur)
		}
		return ""
	}
	stamp := info.ModTime().UTC().Format("20060102-150405")
	kept := filepath.Join(dir, crashPrefix+stamp+crashSuffix)
	if _, serr := os.Stat(kept); serr == nil {
		kept = filepath.Join(dir, fmt.Sprintf("%s%s-%09d%s", crashPrefix, stamp, info.ModTime().UTC().Nanosecond(), crashSuffix))
	}
	if err := os.Rename(cur, kept); err != nil {
		return ""
	}
	pruneCrashes(dir)
	return kept
}

func pruneCrashes(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type archived struct {
		name  string
		mtime int64
	}
	var list []archived
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() && strings.HasPrefix(name, crashPrefix) && strings.HasSuffix(name, crashSuffix) {
			var mt int64
			if info, err := entry.Info(); err == nil {
				mt = info.ModTime().UnixNano()
			}
			list = append(list, archived{name: name, mtime: mt})
		}
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].name != list[j].name {
			return list[i].name < list[j].name
		}
		return list[i].mtime < list[j].mtime
	})
	for len(list) > keptCrashes {
		_ = os.Remove(filepath.Join(dir, list[0].name))
		list = list[1:]
	}
}

// ReadReport reads up to 64 KiB from the head of a crash log (keeping the panic
// message and offending goroutine first).
func ReadReport(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxCrashReport+1))
	if err != nil {
		return "", err
	}
	if len(data) > maxCrashReport {
		return string(data[:maxCrashReport]) + "\n… (truncated)", nil
	}
	return string(data), nil
}

// ListSummaries lists archived crash-*.log files newest-first.
func ListSummaries(dir string) ([]model.CrashLogSummary, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return []model.CrashLogSummary{}, nil
		}
		return nil, err
	}
	var out []model.CrashLogSummary
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasPrefix(name, crashPrefix) || !strings.HasSuffix(name, crashSuffix) {
			continue
		}
		info, ierr := e.Info()
		if ierr != nil {
			continue
		}
		p := filepath.Join(dir, name)
		firstLine := ""
		if snippet, rerr := ReadReport(p); rerr == nil {
			firstLine, _, _ = strings.Cut(strings.TrimSpace(snippet), "\n")
			if len(firstLine) > 200 {
				firstLine = firstLine[:200] + "…"
			}
		}
		out = append(out, model.CrashLogSummary{
			ID:        strings.TrimSuffix(name, crashSuffix),
			FileName:  name,
			Path:      p,
			Size:      info.Size(),
			CreatedAt: info.ModTime().UnixMilli(),
			Summary:   firstLine,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].FileName > out[j].FileName
	})
	return out, nil
}

// SafeMultiWriter fans out writes to every non-nil writer while ignoring individual
// sink errors (for example, Windows GUI processes where os.Stderr has no valid console handle).
type SafeMultiWriter struct {
	writers []io.Writer
}

// NewSafeMultiWriter constructs a fault-tolerant fan-out io.Writer.
func NewSafeMultiWriter(writers ...io.Writer) *SafeMultiWriter {
	var clean []io.Writer
	for _, w := range writers {
		if w != nil {
			clean = append(clean, w)
		}
	}
	return &SafeMultiWriter{writers: clean}
}

func (m *SafeMultiWriter) Write(p []byte) (int, error) {
	for _, w := range m.writers {
		_, _ = w.Write(p)
	}
	return len(p), nil
}
