package app

import (
	"arcssh/internal/localpty"
	"arcssh/internal/model"
	"arcssh/internal/monitor"
	"arcssh/internal/sshclient"
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

func (a *App) sessionClientAndHost(sessionID string) (*ssh.Client, model.HostConfig, func(), error) {
	if err := a.guardAppLock(); err != nil {
		return nil, model.HostConfig{}, nil, err
	}
	sess, err := a.sessions.Session(sessionID)
	if err != nil {
		return nil, model.HostConfig{}, nil, err
	}
	info := sess.Info()
	if info.HostID == "" {
		return nil, model.HostConfig{}, nil, errors.New("当前会话未关联主机配置")
	}
	host, err := a.store.GetHostForEdit(info.HostID)
	if err != nil {
		// Fallback for ephemeral quick-connect hosts
		a.ephemeralMu.Lock()
		eph, ok := a.ephemeralHosts[info.HostID]
		a.ephemeralMu.Unlock()
		if !ok {
			return nil, model.HostConfig{}, nil, err
		}
		host = eph
	}
	client, release, ok := a.sessions.HostClient(info.HostID)
	if !ok {
		return nil, model.HostConfig{}, nil, errors.New("会话 SSH 传输连接不可用")
	}
	return client, host, release, nil
}

func (a *App) ListSessionProcesses(sessionID string, limit int) ([]monitor.SysProcess, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return nil, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.ListProcesses(ctx, client, limit)
}

func (a *App) SignalSessionProcess(sessionID string, pid int, signal string, confirmProduction bool) error {
	client, host, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
	defer cancel()
	return monitor.SignalProcess(ctx, client, host, pid, signal, confirmProduction)
}

func (a *App) ListSessionListeningPorts(sessionID string) ([]monitor.ListeningPort, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return nil, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.ListListeningPorts(ctx, client)
}

func (a *App) ListSessionSystemdUnits(sessionID string) ([]monitor.SystemdUnit, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return nil, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.ListSystemdUnits(ctx, client)
}

func (a *App) ControlSessionSystemdUnit(sessionID, unit, action string, confirmProduction bool) error {
	client, host, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
	defer cancel()
	return monitor.ControlSystemdUnit(ctx, client, host, unit, action, confirmProduction)
}

func (a *App) ListSessionContainers(sessionID string) ([]monitor.ContainerInfo, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return nil, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.ListContainers(ctx, client)
}

func (a *App) ControlSessionContainer(sessionID, runtimeName, containerID, action string, confirmProduction bool) error {
	client, host, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
	defer cancel()
	return monitor.ControlContainer(ctx, client, host, runtimeName, containerID, action, confirmProduction)
}

func (a *App) FetchSessionContainerLogs(sessionID, runtimeName, containerID string, tailLines int) (string, error) {
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return "", err
	}
	defer release()
	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	return monitor.FetchContainerLogs(ctx, client, runtimeName, containerID, tailLines)
}

// OpenContainerShell 在已有 SSH 会话上探测容器内的交互式 shell，并打开一个带初始 exec 命令的新终端标签。
func (a *App) OpenContainerShell(sessionID, runtimeName, containerID, preferredShell string, cols, rows int) (model.ShellInfo, error) {
	if err := a.AppLockGuard(); err != nil {
		return model.ShellInfo{}, err
	}
	sess, err := a.sessions.Session(sessionID)
	if err != nil {
		return model.ShellInfo{}, err
	}
	client, _, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return model.ShellInfo{}, err
	}
	defer release()

	ctx, cancel := context.WithTimeout(a.ctx, 12*time.Second)
	defer cancel()
	cmd, err := monitor.ContainerShellCommand(ctx, client, runtimeName, containerID, preferredShell)
	if err != nil {
		return model.ShellInfo{}, err
	}
	cols, rows = normalizeTermSize(cols, rows)
	shortID := strings.TrimSpace(containerID)
	if len(shortID) > 12 {
		shortID = shortID[:12]
	}
	title := "container"
	if shortID != "" {
		title = fmt.Sprintf("container:%s", shortID)
	}
	return sess.OpenShellWithInit(sshclient.PTYDimensions{Cols: cols, Rows: rows}, title, []string{cmd})
}

type streamMonitorTask struct {
	cancel  context.CancelFunc
	done    chan struct{}
	history *monitor.MetricHistory
}

var (
	streamMonMu   sync.Mutex
	streamMonApps = make(map[*App]map[string]*streamMonitorTask)
)

func (a *App) stopStreamMonitorByKey(key string) {
	if a == nil || key == "" {
		return
	}
	streamMonMu.Lock()
	var old *streamMonitorTask
	if m := streamMonApps[a]; m != nil {
		old = m[key]
		delete(m, key)
	}
	streamMonMu.Unlock()
	if old != nil {
		old.cancel()
		<-old.done
	}
}

func (a *App) stopAllStreamMonitors() {
	if a == nil {
		return
	}
	streamMonMu.Lock()
	m := streamMonApps[a]
	delete(streamMonApps, a)
	streamMonMu.Unlock()
	for _, task := range m {
		if task != nil {
			task.cancel()
		}
	}
	for _, task := range m {
		if task != nil {
			<-task.done
		}
	}
}

func (a *App) registerStreamMonitorTask(key string, task *streamMonitorTask) {
	a.stopStreamMonitorByKey(key)
	streamMonMu.Lock()
	if streamMonApps[a] == nil {
		streamMonApps[a] = make(map[string]*streamMonitorTask)
	}
	streamMonApps[a][key] = task
	streamMonMu.Unlock()
}

// StartStreamMonitor 启动持久化单会话流式监控（不再每秒新建 SSH channel），持续通过 monitor:update 推送快照。
func (a *App) StartStreamMonitor(sessionID string) error {
	if err := a.AppLockGuard(); err != nil {
		return err
	}
	sess, err := a.sessions.Session(sessionID)
	if err != nil {
		return err
	}
	client, host, release, err := a.sessionClientAndHost(sessionID)
	if err != nil {
		return err
	}
	hostIP := sess.Info().Host
	isWin := monitor.IsWindowsServer(client) || strings.EqualFold(strings.TrimSpace(host.OSHint), "windows")

	rootCtx := a.ctx
	if rootCtx == nil {
		rootCtx = context.Background()
	}
	ctx, cancel := context.WithCancel(rootCtx)
	history := monitor.NewMetricHistory(120, 4*time.Second)
	task := &streamMonitorTask{
		cancel:  cancel,
		done:    make(chan struct{}),
		history: history,
	}
	a.registerStreamMonitorTask(sessionID, task)

	go func() {
		defer close(task.done)
		defer cancel()
		defer release()
		defer func() {
			streamMonMu.Lock()
			if m := streamMonApps[a]; m != nil && m[sessionID] == task {
				delete(m, sessionID)
			}
			streamMonMu.Unlock()
		}()
		runner := monitor.SSHStreamRunner{Client: client}
		emitSample := func(sample monitor.StreamSample) {
			history.Record(sample)
			snap := sample.ToSnapshot(sessionID, hostIP)
			a.emitEvent("monitor:update", snap)
		}
		if isWin {
			_ = runWindowsStreamMonitor(ctx, runner, 1, emitSample)
		} else {
			_ = monitor.RunLinuxStream(ctx, runner, emitSample)
		}
	}()
	return nil
}

// StopStreamMonitor 停止指定 SSH 会话的流式监控任务。
func (a *App) StopStreamMonitor(sessionID string) error {
	a.stopStreamMonitorByKey(sessionID)
	return nil
}

// ListWslDistros 列出本机可用的 WSL 发行版（非 Windows 平台返回 ErrWSLUnsupported）。
func (a *App) ListWslDistros() ([]string, error) {
	if err := a.AppLockGuard(); err != nil {
		return nil, err
	}
	rootCtx := a.ctx
	if rootCtx == nil {
		rootCtx = context.Background()
	}
	ctx, cancel := context.WithTimeout(rootCtx, 5*time.Second)
	defer cancel()
	out, err := runWSLListQuiet(ctx)
	if err != nil {
		return nil, err
	}
	return localpty.ParseWSLDistros(out), nil
}

type wslStreamRunner struct {
	distro string
}

func (r wslStreamRunner) StreamCommand(ctx context.Context, command string, maxLineBytes int, line func([]byte) bool) error {
	if maxLineBytes <= 0 {
		maxLineBytes = 16 << 10
	}
	cmd, err := localpty.WSLStreamMonitorCommand(ctx, r.distro, command)
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	reader := bufio.NewReaderSize(stdout, 8192)
	for {
		frag, readErr := reader.ReadBytes('\n')
		if len(frag) > maxLineBytes {
			frag = frag[:maxLineBytes]
		}
		if len(frag) > 0 && !line(frag) {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			return nil
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				if ctx.Err() != nil {
					_ = cmd.Wait()
					return ctx.Err()
				}
				return cmd.Wait()
			}
			_ = cmd.Wait()
			return readErr
		}
	}
}

// StartWslStreamMonitor 启动本地 WSL 发行版流式资源采集，通过 monitor:update 推送指标并返回 monitorID。
func (a *App) StartWslStreamMonitor(distro string) (string, error) {
	if err := a.AppLockGuard(); err != nil {
		return "", err
	}
	d := strings.TrimSpace(distro)
	if d == "" {
		distros, err := a.ListWslDistros()
		if err != nil {
			return "", err
		}
		if len(distros) == 0 {
			return "", errors.New("未找到可用的 WSL 发行版")
		}
		d = distros[0]
	}
	// 预检当前环境是否支持 WSL（非 Windows 或未安装 wsl.exe 时立即快速报错）。
	if _, err := localpty.WSLStreamMonitorCommand(context.Background(), d, "true"); err != nil {
		return "", err
	}
	monitorID := "wsl:" + d
	rootCtx := a.ctx
	if rootCtx == nil {
		rootCtx = context.Background()
	}
	ctx, cancel := context.WithCancel(rootCtx)
	history := monitor.NewMetricHistory(120, 4*time.Second)
	task := &streamMonitorTask{
		cancel:  cancel,
		done:    make(chan struct{}),
		history: history,
	}
	a.registerStreamMonitorTask(monitorID, task)

	go func() {
		defer close(task.done)
		defer cancel()
		defer func() {
			streamMonMu.Lock()
			if m := streamMonApps[a]; m != nil && m[monitorID] == task {
				delete(m, monitorID)
			}
			streamMonMu.Unlock()
		}()
		runner := wslStreamRunner{distro: d}
		_ = monitor.RunLinuxStream(ctx, runner, func(sample monitor.StreamSample) {
			history.Record(sample)
			snap := sample.ToSnapshot(monitorID, "127.0.0.1")
			a.emitEvent("monitor:update", snap)
		})
	}()
	return monitorID, nil
}

// StopWslStreamMonitor 停止指定的本地 WSL 流式监控任务。
func (a *App) StopWslStreamMonitor(monitorID string) error {
	id := strings.TrimSpace(monitorID)
	if id == "" {
		return nil
	}
	if !strings.HasPrefix(id, "wsl:") {
		id = "wsl:" + id
	}
	a.stopStreamMonitorByKey(id)
	return nil
}

// ResolveWslLocalRoot 返回指定 WSL 发行版的本地非阻塞 UNC 根路径（\\wsl.localhost\<distro>\）。
func (a *App) ResolveWslLocalRoot(distro string) (string, error) {
	if err := a.AppLockGuard(); err != nil {
		return "", err
	}
	if localpty.WSLExecutable() == "" {
		return "", localpty.ErrWSLUnsupported
	}
	d := strings.TrimSpace(distro)
	if d == "" {
		distros, err := a.ListWslDistros()
		if err != nil {
			return "", err
		}
		if len(distros) == 0 {
			return "", errors.New("未找到可用的 WSL 发行版")
		}
		d = distros[0]
	}
	root, ok := localpty.WSLToWindowsPath("/", d)
	if !ok {
		return "", fmt.Errorf("无效的 WSL 发行版名称 %q", d)
	}
	return root, nil
}

// ConvertWslDropPath 在 Windows 路径（盘符或 \\wsl.localhost\...）与 WSL Linux 路径间做双向无阻塞转换。
func (a *App) ConvertWslDropPath(rawPath string, distro string) (string, error) {
	if err := a.AppLockGuard(); err != nil {
		return "", err
	}
	p := strings.TrimSpace(rawPath)
	if p == "" {
		return "", errors.New("路径不能为空")
	}
	d := strings.TrimSpace(distro)
	if strings.HasPrefix(p, "/") {
		if d == "" {
			if distros, err := a.ListWslDistros(); err == nil && len(distros) > 0 {
				d = distros[0]
			}
		}
		winPath, ok := localpty.WSLToWindowsPath(p, d)
		if !ok {
			return "", fmt.Errorf("无法将 WSL 路径 %q 转换为 Windows 路径", p)
		}
		return winPath, nil
	}
	linuxPath, ok := localpty.WindowsToWSLPath(p, d)
	if !ok {
		return "", fmt.Errorf("无法将路径 %q 转换为 WSL 路径", p)
	}
	return linuxPath, nil
}
