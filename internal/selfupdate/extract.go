package selfupdate

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const (
	DefaultMaxExtractFiles = 10000
	DefaultMaxExtractBytes = 1 << 30 // 1 GiB
)

var (
	ErrUnsafePath = errors.New("selfupdate: unsafe archive entry path (zip slip)")
	ErrBombLimit  = errors.New("selfupdate: archive exceeds file count or byte budget (zip bomb)")
	ErrBadEntry   = errors.New("selfupdate: unsupported symlink or special entry in archive")
)

type extractor struct {
	dest     string
	maxFiles int
	maxBytes int64
	files    int
	bytes    int64
}

func (x *extractor) target(name string) (string, error) {
	if name == "" || strings.ContainsRune(name, 0) || strings.Contains(name, `\`) || strings.HasPrefix(name, "/") {
		return "", fmt.Errorf("%w: %q", ErrUnsafePath, name)
	}
	if len(name) >= 2 && name[1] == ':' {
		return "", fmt.Errorf("%w: %q", ErrUnsafePath, name)
	}
	for _, seg := range strings.Split(name, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: %q", ErrUnsafePath, name)
		}
	}
	target := filepath.Join(x.dest, filepath.FromSlash(name))
	rel, err := filepath.Rel(x.dest, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("%w: %q", ErrUnsafePath, name)
	}
	return target, nil
}

func (x *extractor) write(target string, mode fs.FileMode, size int64, r io.Reader) error {
	x.files++
	if size < 0 || x.files > x.maxFiles {
		return ErrBombLimit
	}
	remaining := x.maxBytes - x.bytes
	if size > remaining {
		return ErrBombLimit
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	perm := fs.FileMode(0o644)
	if mode&0o111 != 0 {
		perm = 0o755
	}
	f, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return err
	}
	// Limit actual stream reading regardless of lying header size (guards zip bomb payloads).
	maxAllowed := min(size, remaining)
	n, copyErr := io.Copy(f, io.LimitReader(r, maxAllowed+1))
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(target)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(target)
		return closeErr
	}
	if n > remaining || n != size {
		_ = os.Remove(target)
		if n > remaining || n > size {
			return ErrBombLimit
		}
		return errors.New("selfupdate: archive entry shorter than declared size")
	}
	x.bytes += n
	return os.Chmod(target, perm)
}

// ExtractZip safely extracts a zip archive into a fresh directory dest, defending against
// zip slip path traversal, symlink entries, and zip bombs.
func ExtractZip(archive, dest string) error {
	return extractZipWithBudget(archive, dest, DefaultMaxExtractFiles, DefaultMaxExtractBytes)
}

func extractZipWithBudget(archive, dest string, maxFiles int, maxBytes int64) error {
	zr, err := zip.OpenReader(archive)
	if err != nil {
		return err
	}
	defer zr.Close()
	if err := os.Mkdir(dest, 0o700); err != nil {
		return err
	}
	x := &extractor{dest: filepath.Clean(dest), maxFiles: maxFiles, maxBytes: maxBytes}
	for _, entry := range zr.File {
		trimmed := strings.TrimSuffix(entry.Name, "/")
		if trimmed == "." || trimmed == "" {
			continue
		}
		target, err := x.target(trimmed)
		if err != nil {
			return err
		}
		info := entry.FileInfo()
		switch {
		case info.Mode()&fs.ModeSymlink != 0:
			return fmt.Errorf("%w: %q", ErrBadEntry, entry.Name)
		case info.IsDir():
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case info.Mode().IsRegular():
			if entry.UncompressedSize64 > uint64(maxBytes) {
				return ErrBombLimit
			}
			rc, err := entry.Open()
			if err != nil {
				return err
			}
			werr := x.write(target, info.Mode(), int64(entry.UncompressedSize64), rc)
			_ = rc.Close()
			if werr != nil {
				return werr
			}
		default:
			return fmt.Errorf("%w: %q", ErrBadEntry, entry.Name)
		}
	}
	return nil
}

// ExtractTarGz safely extracts a .tar.gz archive into a fresh directory dest,
// defending against path traversal, symlinks/hardlinks, and archive bombs.
func ExtractTarGz(archive, dest string) error {
	return extractTarGzWithBudget(archive, dest, DefaultMaxExtractFiles, DefaultMaxExtractBytes)
}

func extractTarGzWithBudget(archive, dest string, maxFiles int, maxBytes int64) error {
	f, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)

	if err := os.Mkdir(dest, 0o700); err != nil {
		return err
	}
	x := &extractor{dest: filepath.Clean(dest), maxFiles: maxFiles, maxBytes: maxBytes}
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		name := strings.TrimPrefix(strings.TrimSuffix(hdr.Name, "/"), "./")
		if name == "." || name == "" {
			continue
		}
		target, err := x.target(name)
		if err != nil {
			return err
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := x.write(target, hdr.FileInfo().Mode(), hdr.Size, tr); err != nil {
				return err
			}
		default:
			return fmt.Errorf("%w: %q", ErrBadEntry, hdr.Name)
		}
	}
}
