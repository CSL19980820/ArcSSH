package demo

import (
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
)

const Home = "/home/qizhi/workdir"
const Bin = Home + "/bin"

type filesystem struct {
	root   *os.Root
	mu     sync.Mutex
	hasBin bool
	modes  map[string]os.FileMode
}

func newFilesystem(dir string) (*filesystem, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	f := &filesystem{root: root, hasBin: true, modes: make(map[string]os.FileMode)}
	if err := f.seed(); err != nil {
		root.Close()
		return nil, err
	}
	return f, nil
}

func (f *filesystem) seed() error {
	for _, dir := range []string{"apps", "logs", "nacos", "platform", "qiz_server", "usr/bin"} {
		if err := f.root.MkdirAll(f.native(path.Join(Home, dir)), 0755); err != nil {
			return err
		}
	}
	for name, content := range map[string]string{
		"README.md":         "# ArcSSH demo\nThis directory is shared by the SSH shell and SFTP.\n",
		".env.example":      "PORT=8080\n",
		"logs/platform.log": "[INFO] Platform started on port 8080\n",
		"apps/app.yml":      "app:\n  name: qiz-platform\n  port: 8080\n",
	} {
		if err := f.root.WriteFile(f.native(path.Join(Home, name)), []byte(content), 0644); err != nil {
			return err
		}
	}
	return nil
}

func (f *filesystem) native(remote string) string {
	local := strings.TrimPrefix(path.Clean("/"+remote), "/")
	if local == "" {
		return "."
	}
	return filepath.FromSlash(local)
}

func (f *filesystem) resolve(remote string) string {
	if f.hasBin && (remote == Bin || strings.HasPrefix(remote, Bin+"/")) {
		return Home + "/usr/bin" + strings.TrimPrefix(remote, Bin)
	}
	return remote
}

func (f *filesystem) RealPath(remote string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !path.IsAbs(remote) {
		remote = path.Join(Home, remote)
	}
	return f.resolve(path.Clean(remote)), nil
}

func (f *filesystem) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.root.Open(f.native(f.resolve(r.Filepath)))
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
	return f.root.OpenFile(f.native(f.resolve(r.Filepath)), flags, 0644)
}

func (f *filesystem) Filecmd(r *sftp.Request) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	name := f.native(f.resolve(r.Filepath))
	switch r.Method {
	case "Mkdir":
		return f.root.Mkdir(name, 0755)
	case "Rmdir", "Remove":
		if r.Filepath == Bin && f.hasBin {
			if r.Method == "Rmdir" {
				return os.ErrInvalid
			}
			f.hasBin = false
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
	if f.hasBin && (r.Filepath == Bin || r.Target == Bin) {
		return os.ErrPermission
	}
	oldName, newName := f.native(f.resolve(r.Filepath)), f.native(f.resolve(r.Target))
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
	mode os.FileMode
	name string
}

func (i demoInfo) Mode() os.FileMode { return i.mode }
func (i demoInfo) Name() string      { return i.name }
func (i demoInfo) Size() int64 {
	if i.FileInfo == nil {
		return int64(len("usr/bin"))
	}
	return i.FileInfo.Size()
}
func (i demoInfo) IsDir() bool { return i.mode.IsDir() }
func (i demoInfo) ModTime() time.Time {
	if i.FileInfo == nil {
		return time.Now()
	}
	return i.FileInfo.ModTime()
}
func (i demoInfo) Sys() any { return nil }

var linkInfo = os.FileInfo(demoInfo{name: "bin", mode: os.ModeSymlink | 0777})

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
	if f.hasBin && remote == Bin && noFollow {
		return listItems{linkInfo}, nil
	}
	name := f.native(f.resolve(remote))
	info, err := f.root.Stat(name)
	if err != nil {
		return nil, err
	}
	return listItems{f.info(name, info)}, nil
}

func (f *filesystem) Readlink(p string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.hasBin && p == Bin {
		return "usr/bin", nil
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
	name := f.native(f.resolve(remote))
	entries, err := f.root.Open(name)
	if err != nil {
		return nil, err
	}
	rows, err := entries.Readdir(-1)
	if err := errors.Join(err, entries.Close()); err != nil {
		return nil, err
	}
	result := make(listItems, 0, len(rows)+1)
	for _, info := range rows {
		result = append(result, f.info(filepath.Join(name, info.Name()), info))
	}
	if f.hasBin && remote == Home {
		result = append(result, linkInfo)
	}
	return result, nil
}

func (f *filesystem) read(remote string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.root.ReadFile(f.native(f.resolve(remote)))
}
