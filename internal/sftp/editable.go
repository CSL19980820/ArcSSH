package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/pkg/sftp"
	"golang.org/x/text/encoding/simplifiedchinese"
)

func checkSize(size int64, maxMB int) error {
	if size > int64(maxMB)<<20 {
		return fmt.Errorf("file is %d bytes, configured limit is %d MiB", size, maxMB)
	}
	return nil
}

func readFile(c *sftp.Client, target string, maxMB int, stopOnBinary bool) (v model.EditableFile, data []byte, err error) {
	v = model.EditableFile{Path: target, MaxSizeMB: maxMB}
	info, err := c.Stat(target)
	if err != nil {
		return v, nil, err
	}
	v.Size = info.Size()
	if err := checkSize(v.Size, maxMB); err != nil {
		return v, nil, err
	}
	if !info.Mode().IsRegular() {
		return v, nil, fmt.Errorf("%q is not a regular file", target)
	}
	f, err := c.Open(target)
	if err != nil {
		return v, nil, err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	var prefix [8192]byte
	n, err := io.ReadFull(f, prefix[:])
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		return v, nil, err
	}
	v.IsBinary = bytes.IndexByte(prefix[:n], 0) >= 0
	if stopOnBinary && v.IsBinary {
		return v, nil, nil
	}
	if n < len(prefix) {
		v.Size = int64(n)
		return v, prefix[:n], nil
	}
	buf := bytes.NewBuffer(make([]byte, 0, max(v.Size, int64(n))+bytes.MinRead))
	buf.Write(prefix[:n])
	_, err = buf.ReadFrom(io.LimitReader(f, (int64(maxMB)<<20)+1-int64(n)))
	if err != nil {
		return v, nil, err
	}
	v.Size = int64(buf.Len())
	return v, buf.Bytes(), checkSize(v.Size, maxMB)
}

func ReadText(c *sftp.Client, target string, maxMB int) (string, error) {
	_, data, err := readFile(c, target, maxMB, false)
	if err != nil {
		return "", err
	}
	if !utf8.Valid(data) {
		return "", errors.New("file is not valid UTF-8 text")
	}
	return string(data), nil
}

func ReadEditable(c *sftp.Client, target string, force bool, maxMB int) (model.EditableFile, error) {
	v, data, err := readFile(c, target, maxMB, !force)
	if err != nil || v.IsBinary && !force {
		return v, err
	}
	v.Encoding = "utf-8"
	if !utf8.Valid(data) {
		data, err = simplifiedchinese.GB18030.NewDecoder().Bytes(data)
		if err != nil {
			return v, err
		}
		v.Encoding = "gbk"
	}
	v.Content = string(data)
	return v, nil
}

func WriteEditable(c *sftp.Client, target, content, encoding string, maxMB int) error {
	switch encoding {
	case "gbk":
		value, err := simplifiedchinese.GB18030.NewEncoder().String(content)
		if err != nil {
			return err
		}
		content = value
	case "utf8", "utf-8", "":
		if !utf8.ValidString(content) {
			return errors.New("content is not valid UTF-8 text")
		}
	default:
		return fmt.Errorf("unknown encoding %q", encoding)
	}
	if err := checkSize(int64(len(content)), maxMB); err != nil {
		return err
	}
	return writeFile(c, target, content, true)
}

func WriteText(c *sftp.Client, target, content string, maxMB int) error {
	if err := checkSize(int64(len(content)), maxMB); err != nil {
		return err
	}
	if !utf8.ValidString(content) {
		return errors.New("content is not valid UTF-8 text")
	}
	return writeFile(c, target, content, false)
}

func writeFile(c *sftp.Client, target, content string, direct bool) (err error) {
	info, err := c.Stat(target)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	temp := path.Join(path.Dir(target), ".arcssh-"+uuid.NewString())
	f, err := c.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		var status *sftp.StatusError
		denied := errors.Is(err, os.ErrPermission) || errors.As(err, &status) && status.FxCode() == sftp.ErrSSHFxFailure && strings.Contains(strings.ToLower(status.Error()), "permission denied")
		if !direct || !denied || info == nil || !info.Mode().IsRegular() {
			return err
		}
		f, err = c.OpenFile(target, os.O_WRONLY|os.O_TRUNC)
		if err != nil {
			return err
		}
		_, err = io.WriteString(f, content)
		return errors.Join(err, f.Close())
	}
	defer func() {
		if err != nil {
			if cleanupErr := c.Remove(temp); cleanupErr != nil && !errors.Is(cleanupErr, os.ErrNotExist) {
				err = errors.Join(err, fmt.Errorf("remove temporary file: %w", cleanupErr))
			}
		}
	}()
	_, writeErr := io.WriteString(f, content)
	if err = errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	if info != nil {
		mode := info.Mode() & (os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky)
		if err = c.Chmod(temp, mode); err != nil {
			return err
		}
	}
	return replace(c, temp, target)
}
