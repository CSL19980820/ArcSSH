package demo

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
)

const Home = "/home/ops/workspace"
const Bin = Home + "/bin"

type filesystem struct {
	root          *os.Root
	mu            sync.Mutex
	symlinks      map[string]string
	symlinksByDir map[string][]string
	modes         map[string]os.FileMode
}

func newFilesystem(dir string) (*filesystem, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	f := &filesystem{
		root:          root,
		symlinks:      make(map[string]string),
		symlinksByDir: make(map[string][]string),
		modes:         make(map[string]os.FileMode),
	}
	if err := f.seed(); err != nil {
		root.Close()
		return nil, err
	}
	return f, nil
}

func (f *filesystem) addSymlinkLocked(linkPath, target string) {
	linkPath = path.Clean(linkPath)
	if _, exists := f.symlinks[linkPath]; !exists {
		dir := path.Dir(linkPath)
		f.symlinksByDir[dir] = append(f.symlinksByDir[dir], linkPath)
	}
	f.symlinks[linkPath] = target
}

func (f *filesystem) removeSymlinkLocked(linkPath string) bool {
	linkPath = path.Clean(linkPath)
	if _, ok := f.symlinks[linkPath]; !ok {
		return false
	}
	delete(f.symlinks, linkPath)
	dir := path.Dir(linkPath)
	list := f.symlinksByDir[dir]
	if idx := slices.Index(list, linkPath); idx >= 0 {
		list = slices.Delete(list, idx, idx+1)
		if len(list) == 0 {
			delete(f.symlinksByDir, dir)
		} else {
			f.symlinksByDir[dir] = list
		}
	}
	return true
}

func (f *filesystem) seed() error {
	for _, dir := range []string{"apps", "logs", "config", "scripts", "deploy", "usr/bin"} {
		if err := f.root.MkdirAll(f.native(path.Join(Home, dir)), 0755); err != nil {
			return err
		}
	}
	for name, content := range map[string]string{
		"README.md":            "# ArcSSH Demo Workspace\nThis directory is shared by the SSH shell and SFTP.\n",
		".env.example":         "PORT=8080\nENV=production\n",
		"logs/app.log":         "[INFO] API gateway started on port 8080\n",
		"apps/app.yml":         "app:\n  name: api-gateway\n  port: 8080\n",
		"config/nginx.conf":    "worker_processes auto;\nevents { worker_connections 1024; }\n",
		"scripts/health.sh":    "#!/usr/bin/env bash\ncurl -sf http://127.0.0.1:8080/health\n",
	} {
		if err := f.root.WriteFile(f.native(path.Join(Home, name)), []byte(content), 0644); err != nil {
			return err
		}
	}
	f.addSymlinkLocked(Bin, "usr/bin")
	return nil
}

// makeBigDir creates count entries in targetDir (15% virtual symlinks, 85% regular files)
// for high-density SFTP listing and virtualization stress testing.
func (f *filesystem) makeBigDir(targetDir string, count int) (filesCreated, linksCreated int, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cleanDir := f.resolveLocked(path.Clean(targetDir))
	if err := f.root.MkdirAll(f.native(cleanDir), 0755); err != nil {
		return 0, 0, err
	}
	if count >= 10 {
		linksCreated = count * 15 / 100
	}
	filesCreated = count - linksCreated
	for i := 0; i < filesCreated; i++ {
		name := fmt.Sprintf("item-%05d.log", i)
		full := path.Join(cleanDir, name)
		body := fmt.Sprintf("2026-12-13T12:00:00Z INFO worker-%02d seq=%d status=ok\n", i%16, i)
		if err := f.root.WriteFile(f.native(full), []byte(body), 0644); err != nil {
			return i, 0, err
		}
	}
	firstFile := "item-00000.log"
	for i := 0; i < linksCreated; i++ {
		name := fmt.Sprintf("link-%05d", i)
		f.addSymlinkLocked(path.Join(cleanDir, name), firstFile)
	}
	return filesCreated, linksCreated, nil
}

func (f *filesystem) native(remote string) string {
	local := strings.TrimPrefix(path.Clean("/"+remote), "/")
	if local == "" {
		return "."
	}
	return filepath.FromSlash(local)
}

func (f *filesystem) resolveLocked(remote string) string {
	cur := path.Clean(remote)
	for range 8 {
		if target, ok := f.symlinks[cur]; ok {
			if path.IsAbs(target) {
				cur = path.Clean(target)
			} else {
				cur = path.Join(path.Dir(cur), target)
			}
			continue
		}
		matchedPrefix := false
		for linkPath, target := range f.symlinks {
			if strings.HasPrefix(cur, linkPath+"/") {
				base := target
				if !path.IsAbs(base) {
					base = path.Join(path.Dir(linkPath), target)
				}
				cur = path.Clean(base + strings.TrimPrefix(cur, linkPath))
				matchedPrefix = true
				break
			}
		}
		if !matchedPrefix {
			break
		}
	}
	return cur
}

func (f *filesystem) RealPath(remote string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !path.IsAbs(remote) {
		remote = path.Join(Home, remote)
	}
	return f.resolveLocked(path.Clean(remote)), nil
}

func (f *filesystem) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.root.Open(f.native(f.resolveLocked(r.Filepath)))
}

func (f *filesystem) Filewrite(r *sftp.Request) (io.WriterAt, error) { return f.OpenFile(r) }

func (f *filesystem) OpenFile(r *sftp.Request) (sftp.WriterAtReaderAt, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	bits := r.Pflags()
	flags := os.O_WRONLY
	if bits.Read {
		flags = os.O_RDWR
	}
	if bits.Creat {
		flags |= os.O_CREATE
	}
	if bits.Trunc {
		flags |= os.O_TRUNC
	}
	if bits.Excl {
		flags |= os.O_EXCL
	}
	return f.root.OpenFile(f.native(f.resolveLocked(r.Filepath)), flags, 0644)
}

func (f *filesystem) Filecmd(r *sftp.Request) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	cleaned := path.Clean(r.Filepath)
	name := f.native(f.resolveLocked(cleaned))
	switch r.Method {
	case "Mkdir":
		return f.root.Mkdir(name, 0755)
	case "Rmdir", "Remove":
		if _, isLink := f.symlinks[cleaned]; isLink {
			if r.Method == "Rmdir" {
				return os.ErrInvalid
			}
			f.removeSymlinkLocked(cleaned)
			return nil
		}
		err := f.root.Remove(name)
		if err == nil {
			delete(f.modes, name)
		}
		return err
	case "Rename":
		return f.rename(r, false)
	case "Setstat":
		if _, err := f.root.Stat(name); err != nil {
			return err
		}
		if r.AttrFlags().Permissions {
			f.modes[name] = r.Attributes().FileMode()
		}
		if r.AttrFlags().Size {
			file, err := f.root.OpenFile(name, os.O_WRONLY, 0)
			if err != nil {
				return err
			}
			return errors.Join(file.Truncate(int64(r.Attributes().Size)), file.Close())
		}
		return nil
	default:
		return os.ErrInvalid
	}
}

func (f *filesystem) PosixRename(r *sftp.Request) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.rename(r, true)
}

func (f *filesystem) rename(r *sftp.Request, replace bool) error {
	oldClean, newClean := path.Clean(r.Filepath), path.Clean(r.Target)
	if _, ok := f.symlinks[oldClean]; ok {
		return os.ErrPermission
	}
	if _, ok := f.symlinks[newClean]; ok {
		return os.ErrPermission
	}
	oldName, newName := f.native(f.resolveLocked(oldClean)), f.native(f.resolveLocked(newClean))
	if !replace {
		_, err := f.root.Lstat(newName)
		if err == nil {
			return os.ErrExist
		}
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if err := f.root.Rename(oldName, newName); err != nil {
		return err
	}
	delete(f.modes, newName)
	for name, mode := range f.modes {
		if name == oldName || strings.HasPrefix(name, oldName+string(filepath.Separator)) {
			f.modes[newName+strings.TrimPrefix(name, oldName)] = mode
			delete(f.modes, name)
		}
	}
	return nil
}

type listItems []os.FileInfo

func (items listItems) ListAt(dest []os.FileInfo, offset int64) (int, error) {
	if offset >= int64(len(items)) {
		return 0, io.EOF
	}
	n := copy(dest, items[offset:])
	if n < len(dest) {
		return n, io.EOF
	}
	return n, nil
}

type demoInfo struct {
	os.FileInfo
	mode    os.FileMode
	name    string
	size    int64
	modTime time.Time
}

func (i demoInfo) Mode() os.FileMode { return i.mode }
func (i demoInfo) Name() string      { return i.name }
func (i demoInfo) Size() int64 {
	if i.FileInfo == nil {
		return i.size
	}
	return i.FileInfo.Size()
}
func (i demoInfo) IsDir() bool { return i.mode.IsDir() }
func (i demoInfo) ModTime() time.Time {
	if i.FileInfo == nil {
		if i.modTime.IsZero() {
			return time.Now()
		}
		return i.modTime
	}
	return i.FileInfo.ModTime()
}
func (i demoInfo) Sys() any { return nil }

func makeLinkInfo(linkPath, target string) os.FileInfo {
	return demoInfo{
		name:    path.Base(linkPath),
		mode:    os.ModeSymlink | 0777,
		size:    int64(len(target)),
		modTime: time.Now(),
	}
}

func (f *filesystem) info(name string, info os.FileInfo) os.FileInfo {
	mode, found := f.modes[name]
	if !found {
		mode = 0644
		if info.IsDir() {
			mode = 0755
		}
	}
	return demoInfo{FileInfo: info, name: info.Name(), mode: info.Mode().Type() | mode}
}

func (f *filesystem) Lstat(r *sftp.Request) (sftp.ListerAt, error) {
	return f.stat(r.Filepath, true)
}

func (f *filesystem) stat(remote string, noFollow bool) (sftp.ListerAt, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cleaned := path.Clean(remote)
	if noFollow {
		if target, ok := f.symlinks[cleaned]; ok {
			return listItems{makeLinkInfo(cleaned, target)}, nil
		}
	}
	name := f.native(f.resolveLocked(cleaned))
	info, err := f.root.Stat(name)
	if err != nil {
		return nil, err
	}
	return listItems{f.info(name, info)}, nil
}

func (f *filesystem) Readlink(p string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if target, ok := f.symlinks[path.Clean(p)]; ok {
		return target, nil
	}
	return "", os.ErrInvalid
}

func (f *filesystem) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	if r.Method == "Stat" {
		return f.stat(r.Filepath, false)
	}
	return f.list(r.Filepath)
}

func (f *filesystem) list(remote string) (listItems, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	resolved := f.resolveLocked(path.Clean(remote))
	name := f.native(resolved)
	entries, err := f.root.Open(name)
	if err != nil {
		return nil, err
	}
	rows, err := entries.Readdir(-1)
	if err := errors.Join(err, entries.Close()); err != nil {
		return nil, err
	}
	links := f.symlinksByDir[resolved]
	result := make(listItems, 0, len(rows)+len(links))
	for _, info := range rows {
		result = append(result, f.info(filepath.Join(name, info.Name()), info))
	}
	for _, linkPath := range links {
		if target, ok := f.symlinks[linkPath]; ok {
			result = append(result, makeLinkInfo(linkPath, target))
		}
	}
	return result, nil
}

func (f *filesystem) read(remote string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.root.ReadFile(f.native(f.resolveLocked(remote)))
}
