package monitor

import (
	"arcssh/internal/model"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"

	"golang.org/x/crypto/ssh"
)

func decodePowerShellEncodedCmd(t *testing.T, cmd string) string {
	t.Helper()
	const prefix = "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand "
	if !strings.HasPrefix(cmd, prefix) {
		t.Fatalf("unexpected encoded command prefix: %q", cmd)
	}
	b64 := strings.TrimPrefix(cmd, prefix)
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		t.Fatalf("invalid base64: %v", err)
	}
	if len(raw)%2 != 0 {
		t.Fatalf("UTF-16LE byte length must be even, got %d", len(raw))
	}
	u16 := make([]uint16, len(raw)/2)
	for i := range u16 {
		u16[i] = binary.LittleEndian.Uint16(raw[i*2:])
	}
	return string(utf16.Decode(u16))
}

func TestEncodePowerShellCommandAndNormalizeRemotePath(t *testing.T) {
	script := `Write-Output "中文路径 C:\Users\Admin's Test"`
	cmd := encodePowerShellCommand(script)
	decoded := decodePowerShellEncodedCmd(t, cmd)
	if decoded != script {
		t.Fatalf("decoded script mismatch:\ngot:  %q\nwant: %q", decoded, script)
	}

	cases := []struct {
		raw  string
		want string
	}{
		{"", ""},
		{"C:", "/C:/"},
		{`C:\`, "/C:/"},
		{"C:/", "/C:/"},
		{"/C:", "/C:/"},
		{"/C:/", "/C:/"},
		{`c:\users\Admin\`, "/C:/users/Admin"},
		{`C:\Users\Admin\Desktop\..`, "/C:/Users/Admin"},
		{"/C:/Users/..", "/C:/"},
		{"/C:/../../Windows", "/C:/Windows"},
		{`  d:\work//logs\  `, "/D:/work/logs"},
		{"/", "/"},
		{"/var/log/", "/var/log"},
		{"/etc/../etc/nginx/", "/etc/nginx"},
		{"~/backups/", "~/backups"},
	}
	for _, tc := range cases {
		if got := NormalizeRemotePath(tc.raw); got != tc.want {
			t.Errorf("NormalizeRemotePath(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestParseWindowsIdentityAndCmdFallback(t *testing.T) {
	psOut := "@@os\r\nMicrosoft Windows 11 Pro\r\n@@ver\r\n10.0.22631\r\n@@cwd\r\nC:\\Users\\Admin\\\r\n"
	name, ver, cwd := parseWindowsIdentity(psOut)
	if name != "Microsoft Windows 11 Pro" || ver != "10.0.22631" || cwd != "/C:/Users/Admin" {
		t.Fatalf("unexpected PS identity: name=%q ver=%q cwd=%q", name, ver, cwd)
	}

	cmdEn := "\r\nMicrosoft Windows [Version 10.0.20348.2402]\r\nC:\\\r\n"
	name, ver, cwd = parseCmdVerAndCd(cmdEn)
	if name != "Microsoft Windows" || ver != "10.0.20348.2402" || cwd != "/C:/" {
		t.Fatalf("unexpected cmd en identity: name=%q ver=%q cwd=%q", name, ver, cwd)
	}

	cmdZh := "Microsoft Windows [版本 10.0.26300.1]\r\nD:\\Projects\\ArcSSH\r\n"
	name, ver, cwd = parseCmdVerAndCd(cmdZh)
	if name != "Microsoft Windows" || ver != "10.0.26300.1" || cwd != "/D:/Projects/ArcSSH" {
		t.Fatalf("unexpected cmd zh identity: name=%q ver=%q cwd=%q", name, ver, cwd)
	}
}

const winSnap1 = `@@os
Microsoft Windows Server 2022 Standard
@@ver
10.0.20348
@@tz
+0800 China Standard Time
@@ncpu
4
@@uptime
3600.5
@@mem
16777216|8388608|33554432|20971520
@@cpu
0|1000|2000
1|1500|2000
2|1800|2000
3|1700|2000
_Total|1500|2000
@@net
Intel(R) PRO/1000 MT|10000|5000
Software Loopback Interface 1|999999|999999
@@disk
C:|107374182400|53687091200
D:|214748364800|107374182400
@@gpu
NVIDIA RTX 4090, 42, 4096, 24576, 55
@@procs
1234|NT AUTHORITY\SYSTEM|18.5|4.2|sqlservr
5678|WIN\Admin|2.1|1.0|pwsh
`

func TestParseWindowsSnapshotAndProbePair(t *testing.T) {
	t0 := time.Unix(1000, 0)
	first, prev, hasStatic, hasDisk, err := parseWindowsSnapshot(winSnap1, t0, sample{})
	if err != nil {
		t.Fatalf("first snapshot failed: %v", err)
	}
	if !hasStatic || !hasDisk {
		t.Fatalf("expected hasStatic && hasDisk, got %v %v", hasStatic, hasDisk)
	}
	if first.OSName != "Microsoft Windows Server 2022 Standard" || first.OSVersion != "10.0.20348" || first.Timezone != "+0800 China Standard Time" {
		t.Fatalf("unexpected static fields: %+v", first)
	}
	if first.UptimeSeconds != 3600.5 {
		t.Fatalf("uptime = %v, want 3600.5", first.UptimeSeconds)
	}
	if len(first.CPUCores) != 4 {
		t.Fatalf("expected 4 CPU cores on first sample, got %d", len(first.CPUCores))
	}
	if sum := Summary(first); sum.CPUCores != 4 {
		t.Fatalf("Summary().CPUCores = %d, want 4", sum.CPUCores)
	}
	if first.MemTotalBytes != 16777216*1024 || first.MemFreeBytes != 8388608*1024 || first.MemUsedBytes != 8388608*1024 {
		t.Fatalf("unexpected memory: %+v", first)
	}
	// TotalVirtual = 33554432 KB (phys 16777216 + page 16777216); FreeVirtual = 20971520 -> commitUsed = 12582912 -> swapUsed = 12582912 - 8388608 = 4194304 KB
	if first.SwapTotalBytes != 16777216*1024 || first.SwapUsedBytes != 4194304*1024 {
		t.Fatalf("unexpected swap: total=%d used=%d", first.SwapTotalBytes, first.SwapUsedBytes)
	}
	if len(first.Disks) != 2 || first.Disks[0].MountPoint != "/C:/" || first.Disks[1].MountPoint != "/D:/" {
		t.Fatalf("unexpected disks: %+v", first.Disks)
	}
	if first.NetRxTotalBytes != 10000 || first.NetTxTotalBytes != 5000 {
		t.Fatalf("loopback leaked or wrong net total: rx=%d tx=%d", first.NetRxTotalBytes, first.NetTxTotalBytes)
	}
	if len(first.Gpus) != 1 || first.Gpus[0].Vendor != "nvidia" || first.Gpus[0].UtilPct != 42 {
		t.Fatalf("unexpected GPU: %+v", first.Gpus)
	}
	if len(first.TopProcs) != 2 || first.TopProcs[0].PID != 1234 || first.TopProcs[0].Command != "sqlservr" {
		t.Fatalf("unexpected top procs: %+v", first.TopProcs)
	}

	// Second sample 2s later:
	// _Total: ts 2000 -> 3000 (dt=1000), idle 1500 -> 1900 (dp=400) => 60%
	// core 0: idle 1000 -> 1200 => 80%; core 1: 1500 -> 2000 => 50%
	// net: rx 10000 -> 14000 (+4000 / 2s = 2000 B/s), tx 5000 -> 7000 (+2000 / 2s = 1000 B/s)
	winSnap2 := strings.NewReplacer(
		"0|1000|2000", "0|1200|3000",
		"1|1500|2000", "1|2000|3000",
		"2|1800|2000", "2|2600|3000",
		"3|1700|2000", "3|2200|3000",
		"_Total|1500|2000", "_Total|1900|3000",
		"Intel(R) PRO/1000 MT|10000|5000", "Intel(R) PRO/1000 MT|14000|7000",
	).Replace(winSnap1)
	second, _, _, _, err := parseWindowsSnapshot(winSnap2, t0.Add(2*time.Second), prev)
	if err != nil {
		t.Fatalf("second snapshot failed: %v", err)
	}
	if second.CPUTotalPercent != 60 || second.CPUCores[0] != 80 || second.CPUCores[1] != 50 || second.CPUCores[2] != 20 || second.CPUCores[3] != 50 {
		t.Fatalf("unexpected CPU deltas: total=%v cores=%v", second.CPUTotalPercent, second.CPUCores)
	}
	if second.NetRxBytesPerSec != 2000 || second.NetTxBytesPerSec != 1000 {
		t.Fatalf("unexpected net rates: rx=%v tx=%v", second.NetRxBytesPerSec, second.NetTxBytesPerSec)
	}

	probeRaw := `@@cpu1
0|1000|2000
1|1000|2000
_Total|1000|2000
@@net1
Ethernet0|1000|500
@@delta_ms
200
@@ncpu
2
@@os
Microsoft Windows 11 Pro
@@mem
8388608|4194304|16777216|10485760
@@cpu
0|1500|3000
1|1250|3000
_Total|1375|3000
@@net
Ethernet0|3000|900
@@disk
C:|100000|40000
`
	probeSnap, err := parseWindowsProbePair(probeRaw, time.Unix(2000, 0))
	if err != nil {
		t.Fatalf("parseWindowsProbePair failed: %v", err)
	}
	if probeSnap.CPUTotalPercent != 62.5 || len(probeSnap.CPUCores) != 2 || probeSnap.CPUCores[0] != 50 || probeSnap.CPUCores[1] != 75 {
		t.Fatalf("unexpected probe CPU: total=%v cores=%v", probeSnap.CPUTotalPercent, probeSnap.CPUCores)
	}
	if probeSnap.NetRxBytesPerSec != 10000 || probeSnap.NetTxBytesPerSec != 2000 {
		t.Fatalf("unexpected probe net rates: rx=%v tx=%v", probeSnap.NetRxBytesPerSec, probeSnap.NetTxBytesPerSec)
	}
}

func TestParseWindowsSysOpsOutputsAndGuards(t *testing.T) {
	procs := ParseWindowsProcessesOutput("1024|SYSTEM|12.5|3.4|running|C:\\Program Files\\App\\app.exe --flag\n0|bad|0|0|running|idle\n")
	if len(procs) != 1 || procs[0].PID != 1024 || procs[0].User != "SYSTEM" || procs[0].Command != `C:\Program Files\App\app.exe --flag` {
		t.Fatalf("unexpected windows processes: %+v", procs)
	}

	portsPS := ParseWindowsListeningPortsOutput("tcp|0.0.0.0|22|1004|sshd\ntcp|::|3389|400|svchost\nudp|*|5353|888|dnscache\n")
	if len(portsPS) != 3 || portsPS[0].Port != 22 || portsPS[0].Process != "sshd" || portsPS[2].Address != "0.0.0.0" {
		t.Fatalf("unexpected PS listening ports: %+v", portsPS)
	}

	netstatFallback := `
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       736
  TCP    [::]:445               [::]:0                 LISTENING       4
  TCP    127.0.0.1:5000         127.0.0.1:5001         ESTABLISHED     999
  UDP    0.0.0.0:5353           *:*                                    4567
`
	portsNS := ParseWindowsListeningPortsOutput(netstatFallback)
	if len(portsNS) != 3 || portsNS[0].Port != 135 || portsNS[0].PID != 736 || portsNS[1].Address != "::" || portsNS[2].Proto != "udp" {
		t.Fatalf("unexpected netstat fallback ports: %+v", portsNS)
	}

	svcs := ParseWindowsServicesOutput("sshd|automatic|active|running|OpenSSH SSH Server\nSpooler|manual|inactive|stopped|Print Spooler\n")
	if len(svcs) != 2 || svcs[0].Unit != "sshd" || svcs[0].Active != "active" || svcs[1].Active != "inactive" {
		t.Fatalf("unexpected windows services: %+v", svcs)
	}

	// Guards must block read-only, unconfirmed production, injection, and Windows reload before touching client.
	if err := SignalProcess(context.Background(), nil, model.HostConfig{ReadOnly: true, OSHint: "windows"}, 1234, "TERM", true); !errors.Is(err, ErrReadOnlyHost) {
		t.Fatalf("expected ErrReadOnlyHost, got %v", err)
	}
	if err := SignalProcess(context.Background(), nil, model.HostConfig{IsProduction: true, OSHint: "windows"}, 1234, "TERM", false); !errors.Is(err, ErrProductionConfirmReq) {
		t.Fatalf("expected ErrProductionConfirmReq, got %v", err)
	}
	if err := ControlSystemdUnit(context.Background(), nil, model.HostConfig{OSHint: "windows"}, "sshd;calc", "restart", true); !errors.Is(err, ErrInvalidUnitName) {
		t.Fatalf("expected ErrInvalidUnitName, got %v", err)
	}
	if err := ControlSystemdUnit(context.Background(), nil, model.HostConfig{OSHint: "windows"}, "sshd", "reload", true); !errors.Is(err, ErrInvalidOpsAction) {
		t.Fatalf("expected ErrInvalidOpsAction on Windows reload, got %v", err)
	}
	if err := ControlContainer(context.Background(), nil, model.HostConfig{OSHint: "windows"}, "docker", "c1|whoami", "restart", true); !errors.Is(err, ErrInvalidContainerID) {
		t.Fatalf("expected ErrInvalidContainerID, got %v", err)
	}
}

func startFakeWindowsSSHServer(t *testing.T, serverVersion string, onExec func(cmd string) (string, uint32)) *ssh.Client {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	cfg := &ssh.ServerConfig{
		NoClientAuth:  true,
		ServerVersion: serverVersion,
	}
	cfg.AddHostKey(signer)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				sConn, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				defer sConn.Close()
				go ssh.DiscardRequests(reqs)
				for newChan := range chans {
					if newChan.ChannelType() != "session" {
						_ = newChan.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					ch, chReqs, err := newChan.Accept()
					if err != nil {
						continue
					}
					go func(channel ssh.Channel, requests <-chan *ssh.Request) {
						defer channel.Close()
						for req := range requests {
							if req.Type != "exec" {
								if req.WantReply {
									_ = req.Reply(false, nil)
								}
								continue
							}
							var payload struct{ Command string }
							_ = ssh.Unmarshal(req.Payload, &payload)
							if req.WantReply {
								_ = req.Reply(true, nil)
							}
							out, code := onExec(payload.Command)
							_, _ = io.WriteString(channel, out)
							_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Code uint32 }{code}))
							return
						}
					}(ch, chReqs)
				}
			}(conn)
		}
	}()

	client, err := ssh.Dial("tcp", ln.Addr().String(), &ssh.ClientConfig{
		User:            "Admin",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         3 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

func TestWindowsServerDetectionFallbackAndCollectorCaching(t *testing.T) {
	if IsWindowsServer(nil) {
		t.Fatal("IsWindowsServer(nil) should be false")
	}

	// 1. Standard Windows OpenSSH banner: zero-RTT detection, never sends POSIX IdentityCommand.
	var posixCalls atomic.Int32
	winClient := startFakeWindowsSSHServer(t, "SSH-2.0-OpenSSH_for_Windows_9.5", func(cmd string) (string, uint32) {
		if cmd == IdentityCommand || cmd == ProbeMetricsCommand {
			posixCalls.Add(1)
			return "", 1
		}
		if strings.Contains(cmd, "-EncodedCommand ") {
			script := decodePowerShellEncodedCmd(t, cmd)
			switch {
			case strings.Contains(script, "Get-Location"):
				return "@@os\r\nMicrosoft Windows 11 Pro\r\n@@ver\r\n10.0.22631\r\n@@cwd\r\nC:\\Users\\Admin\r\n", 0
			case strings.Contains(script, "@@cpu1"):
				return "@@cpu1\n0|100|200\n_Total|100|200\n@@net1\neth|100|50\n@@ncpu\n1\n@@os\nMicrosoft Windows 11 Pro\n@@mem\n2000|1000|4000|2000\n@@cpu\n0|150|300\n_Total|150|300\n@@net\neth|300|150\n@@disk\nC:|1000|400\n", 0
			case strings.Contains(script, "Win32_PerfRawData_PerfOS_Processor"):
				return winSnap1, 0
			case strings.Contains(script, "Get-Service"):
				return "sshd|automatic|active|running|OpenSSH SSH Server\n", 0
			case strings.Contains(script, "Stop-Process"):
				return "", 0
			}
		}
		return "", 1
	})
	if !IsWindowsServer(winClient) {
		t.Fatal("expected IsWindowsServer true for OpenSSH_for_Windows banner")
	}
	name, ver, cwd, err := Identity(context.Background(), winClient)
	if err != nil || name != "Microsoft Windows 11 Pro" || ver != "10.0.22631" || cwd != "/C:/Users/Admin" {
		t.Fatalf("Identity got (%q, %q, %q, %v)", name, ver, cwd, err)
	}
	if posixCalls.Load() != 0 {
		t.Fatalf("expected zero POSIX roundtrips for Windows banner, got %d", posixCalls.Load())
	}

	probe, err := CollectProbeMetrics(context.Background(), winClient, "10.0.0.5")
	if err != nil || probe.OSName != "Microsoft Windows 11 Pro" || probe.CPUTotalPercent != 50 {
		t.Fatalf("CollectProbeMetrics failed: %+v err=%v", probe, err)
	}

	svcs, err := ListSystemdUnits(context.Background(), winClient)
	if err != nil || len(svcs) != 1 || svcs[0].Unit != "sshd" {
		t.Fatalf("ListSystemdUnits failed: %+v err=%v", svcs, err)
	}
	if err := SignalProcess(context.Background(), winClient, model.HostConfig{}, 1234, "TERM", true); err != nil {
		t.Fatalf("SignalProcess TERM failed: %v", err)
	}
	if err := SignalProcess(context.Background(), winClient, model.HostConfig{}, 1234, "STOP", true); !errors.Is(err, ErrInvalidSignal) {
		t.Fatalf("expected ErrInvalidSignal for Windows STOP, got %v", err)
	}

	// 2. Non-Windows banner with POSIX failure -> falls back to Windows and caches Collector.isWindows.
	var posixCollectCalls atomic.Int32
	customClient := startFakeWindowsSSHServer(t, "SSH-2.0-CustomGateway_1.0", func(cmd string) (string, uint32) {
		if cmd == IdentityCommand || strings.Contains(cmd, "cat /proc/stat") {
			posixCollectCalls.Add(1)
			return fmt.Sprintf("'printf' is not recognized"), 1
		}
		if cmd == "cmd /c ver & cd" {
			return "Microsoft Windows [Version 10.0.19045.3803]\r\nC:\\Users\\Ops\r\n", 0
		}
		if strings.Contains(cmd, "-EncodedCommand ") {
			script := decodePowerShellEncodedCmd(t, cmd)
			if strings.Contains(script, "Get-Location") {
				return "", 1 // force cmd /c ver & cd downgrade inside windowsIdentity
			}
			if strings.Contains(script, "Win32_PerfRawData_PerfOS_Processor") {
				return winSnap1, 0
			}
		}
		return "", 1
	})
	if IsWindowsServer(customClient) {
		t.Fatal("expected IsWindowsServer false for custom banner")
	}
	name, ver, cwd, err = Identity(context.Background(), customClient)
	if err != nil || !strings.Contains(name, "Windows") || ver != "10.0.19045.3803" || cwd != "/C:/Users/Ops" {
		t.Fatalf("fallback Identity failed: (%q, %q, %q, %v)", name, ver, cwd, err)
	}

	var col Collector
	posixCollectCalls.Store(0)
	s1, err := col.CollectWithOptions(context.Background(), customClient, "s1", "10.0.0.9", CollectOptions{})
	if err != nil || s1.OSName != "Microsoft Windows Server 2022 Standard" {
		t.Fatalf("first fallback CollectWithOptions failed: %+v err=%v", s1, err)
	}
	if !col.osChecked || !col.isWindows {
		t.Fatalf("expected collector to cache osChecked=true isWindows=true, got osChecked=%v isWindows=%v", col.osChecked, col.isWindows)
	}
	beforeSecond := posixCollectCalls.Load()
	if _, err := col.CollectWithOptions(context.Background(), customClient, "s1", "10.0.0.9", CollectOptions{}); err != nil {
		t.Fatalf("second CollectWithOptions failed: %v", err)
	}
	if posixCollectCalls.Load() != beforeSecond {
		t.Fatal("expected cached isWindows to skip POSIX command on subsequent CollectWithOptions calls")
	}
}
