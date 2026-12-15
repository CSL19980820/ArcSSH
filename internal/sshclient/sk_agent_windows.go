//go:build windows

package sshclient

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

const (
	cygwinSocketPrefix  = "!<socket >"
	maxCygwinSocketSize = 256
)

func hideSKAgentWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
	}
}

func restrictPathToCurrentUser(path string) error {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return fmt.Errorf("read process token user: %w", err)
	}
	acl, err := windows.ACLFromEntries([]windows.EXPLICIT_ACCESS{{
		AccessPermissions: windows.GENERIC_ALL,
		AccessMode:        windows.SET_ACCESS,
		Inheritance:       windows.NO_INHERITANCE,
		Trustee: windows.TRUSTEE{
			TrusteeForm:  windows.TRUSTEE_IS_SID,
			TrusteeType:  windows.TRUSTEE_IS_USER,
			TrusteeValue: windows.TrusteeValueFromSID(user.User.Sid),
		},
	}}, nil)
	if err != nil {
		return fmt.Errorf("build owner ACL: %w", err)
	}
	return windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, acl, nil,
	)
}

func dialSKAgentSocket(address string, timeout time.Duration) (io.ReadWriteCloser, error) {
	if strings.HasPrefix(address, `\\.\pipe\`) || strings.HasPrefix(address, `//./pipe/`) {
		pipePath := strings.ReplaceAll(address, "/", `\`)
		u16, err := windows.UTF16PtrFromString(pipePath)
		if err != nil {
			return nil, err
		}
		h, err := windows.CreateFile(u16, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, 0, 0)
		if err != nil {
			return nil, err
		}
		return &winNamedPipeRW{handle: h}, nil
	}
	if spec, ok, err := readCygwinSocket(address); err != nil {
		return nil, err
	} else if ok {
		return dialCygwinSocket(spec, timeout)
	}
	return net.DialTimeout("unix", address, timeout)
}

type cygwinSocketSpec struct {
	port   uint16
	secret [16]byte
}

func readCygwinSocket(address string) (cygwinSocketSpec, bool, error) {
	info, err := os.Stat(address)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxCygwinSocketSize {
		return cygwinSocketSpec{}, false, nil
	}
	file, err := os.Open(address)
	if err != nil {
		return cygwinSocketSpec{}, false, nil
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxCygwinSocketSize+1))
	if err != nil || len(data) > maxCygwinSocketSize || !bytes.HasPrefix(data, []byte(cygwinSocketPrefix)) {
		return cygwinSocketSpec{}, false, nil
	}
	text := strings.TrimRight(string(data), "\x00\r\n\t ")
	rest, _ := strings.CutPrefix(text, cygwinSocketPrefix)
	fields := strings.Fields(rest)
	if len(fields) != 3 || fields[1] != "s" {
		return cygwinSocketSpec{}, false, errors.New("invalid Cygwin socket descriptor")
	}
	port, err := strconv.ParseUint(fields[0], 10, 16)
	if err != nil || port == 0 {
		return cygwinSocketSpec{}, false, errors.New("invalid Cygwin socket port")
	}
	parts := strings.Split(fields[2], "-")
	if len(parts) != 4 {
		return cygwinSocketSpec{}, false, errors.New("invalid Cygwin socket secret")
	}
	var spec cygwinSocketSpec
	spec.port = uint16(port)
	for i, part := range parts {
		if len(part) == 0 || len(part) > 8 {
			return cygwinSocketSpec{}, false, errors.New("invalid Cygwin socket secret")
		}
		word, err := strconv.ParseUint(part, 16, 32)
		if err != nil {
			return cygwinSocketSpec{}, false, errors.New("invalid Cygwin socket secret")
		}
		binary.LittleEndian.PutUint32(spec.secret[i*4:(i+1)*4], uint32(word))
	}
	return spec, true, nil
}

func dialCygwinSocket(spec cygwinSocketSpec, timeout time.Duration) (net.Conn, error) {
	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(int(spec.port))), timeout)
	if err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(time.Now().Add(timeout))
	if err := writeFullBytes(conn, spec.secret[:]); err != nil {
		_ = conn.Close()
		return nil, err
	}
	var peerSecret [16]byte
	if _, err := io.ReadFull(conn, peerSecret[:]); err != nil {
		_ = conn.Close()
		return nil, err
	}
	if !bytes.Equal(peerSecret[:], spec.secret[:]) {
		_ = conn.Close()
		return nil, errors.New("Cygwin socket secret mismatch")
	}
	var cred [12]byte
	binary.LittleEndian.PutUint32(cred[0:4], uint32(os.Getpid()))
	if err := writeFullBytes(conn, cred[:]); err != nil {
		_ = conn.Close()
		return nil, err
	}
	var peerCred [12]byte
	if _, err := io.ReadFull(conn, peerCred[:]); err != nil {
		_ = conn.Close()
		return nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, nil
}

func writeFullBytes(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}
