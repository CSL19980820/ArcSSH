package sshbridge

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	discoveryFileName = "ssh-bridge.json"
	knownHostsName    = "ssh-bridge-known_hosts"
)

// Discovery describes the active local SSH bridge IPC endpoint and ephemeral auth token.
type Discovery struct {
	Endpoint       string `json:"endpoint"`
	Token          string `json:"token"`
	HostKeyPub     string `json:"hostKeyPub"`
	KnownHostsPath string `json:"knownHostsPath"`
	PID            int    `json:"pid"`
}

type handshakeRequest struct {
	Token  string `json:"token"`
	Target string `json:"target"`
}

type handshakeResponse struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

func discoveryPath(dataDir string) string {
	return filepath.Join(dataDir, discoveryFileName)
}

func writeFileRestricted(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".arcssh-bridge-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if runtime.GOOS != "windows" {
		_ = tmp.Chmod(0600)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(path, 0600)
	}
	return nil
}

// ReadDiscovery loads the active SSH bridge discovery JSON from dataDir.
func ReadDiscovery(dataDir string) (Discovery, error) {
	data, err := os.ReadFile(discoveryPath(dataDir))
	if err != nil {
		return Discovery{}, fmt.Errorf("ArcSSH SSH Bridge 未运行（读取 %s 失败）: %w", discoveryPath(dataDir), err)
	}
	var d Discovery
	if err := json.Unmarshal(data, &d); err != nil {
		return Discovery{}, fmt.Errorf("SSH Bridge 发现文件损坏: %w", err)
	}
	if strings.TrimSpace(d.Endpoint) == "" || strings.TrimSpace(d.Token) == "" {
		return Discovery{}, errors.New("SSH Bridge 发现文件缺少 endpoint 或 token")
	}
	return d, nil
}

// RunProxy implements the ultra-fast (<8ms cold start) `arcssh-mcp proxy <alias>.arcssh`
// command invoked by OpenSSH ProxyCommand. It authenticates against the local ArcSSH IPC
// bridge and then transparently pumps raw SSH frames between stdio and the IPC connection.
func RunProxy(dataDir, targetHost string, stdin io.Reader, stdout io.Writer) error {
	target := strings.TrimSpace(targetHost)
	if target == "" {
		return errors.New("proxy target host is required")
	}
	disc, err := ReadDiscovery(dataDir)
	if err != nil {
		return err
	}
	conn, err := dialLocalIPC(disc.Endpoint, 5*time.Second)
	if err != nil {
		return fmt.Errorf("连接本机 ArcSSH SSH Bridge 失败（请确认 ArcSSH 桌面端已启动）: %w", err)
	}
	defer conn.Close()

	reqBytes, err := json.Marshal(handshakeRequest{Token: disc.Token, Target: target})
	if err != nil {
		return err
	}
	reqBytes = append(reqBytes, '\n')
	if _, err := conn.Write(reqBytes); err != nil {
		return fmt.Errorf("发送 SSH Bridge 握手失败: %w", err)
	}

	br := bufio.NewReader(conn)
	respLine, err := br.ReadBytes('\n')
	if err != nil {
		return fmt.Errorf("读取 SSH Bridge 握手响应失败: %w", err)
	}
	var resp handshakeResponse
	if err := json.Unmarshal(bytes.TrimSpace(respLine), &resp); err != nil {
		return fmt.Errorf("解析 SSH Bridge 握手响应失败: %w", err)
	}
	if !resp.OK {
		if resp.Error == "" {
			resp.Error = "unknown handshake error"
		}
		return fmt.Errorf("ArcSSH SSH Bridge 拒绝连接: %s", resp.Error)
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 2)
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, err := io.Copy(stdout, br)
		errCh <- err
	}()
	go func() {
		defer wg.Done()
		_, err := io.Copy(conn, stdin)
		_ = conn.Close()
		errCh <- err
	}()

	firstErr := <-errCh
	_ = conn.Close()
	wg.Wait()
	if firstErr != nil && !errors.Is(firstErr, io.EOF) {
		return firstErr
	}
	return nil
}
