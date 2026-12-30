package monitor

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type fakeStreamRunner struct {
	lines   []string
	wantCmd func(string)
	err     error
}

func (f fakeStreamRunner) StreamCommand(_ context.Context, command string, _ int, line func([]byte) bool) error {
	if f.wantCmd != nil {
		f.wantCmd(command)
	}
	for _, l := range f.lines {
		if !line([]byte(l)) {
			return nil
		}
	}
	return f.err
}

func TestLinuxStreamScriptOnFixture(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("POSIX shell unavailable")
	}
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "net"), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("stat", "cpu 12 3 5 60 2 1 1 2 0 0\ncpu0 12 3 5 60 2 1 1 2 0 0\n")
	write("meminfo", "MemTotal: 1000 kB\nMemAvailable: 400 kB\n")
	write("uptime", "101.50 51.2\n")
	write("net/route", "Iface Destination Gateway\neth1 00000000 00000000\n")
	write("net/dev", "  eth0: 9999 1 0 0 0 0 0 0 9999 1\n  eth1: 1500 1 0 0 0 0 0 0 300 1\n")
	// 保留完整采样函数，仅读测试目录，并在首次采样后退出。
	body, _, ok := strings.Cut(linuxStreamBody, "\nsleep 0.25")
	if !ok {
		t.Fatal("first sample boundary missing")
	}
	for _, withLoad := range []bool{false, true} {
		if withLoad {
			write("loadavg", "0.00 0.25 1.25 1/100 99\n")
		}
		cmd := exec.CommandContext(t.Context(), sh, "-c", strings.ReplaceAll(body, "/proc/", "./"))
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		want := "arcssh-core 0 24 86\n"
		if withLoad {
			want += "arcssh-load 0.00 0.25 1.25\n"
		}
		want += "arcssh-net-primary eth1\narcssh-stats-v2 24 86 1500 300 1000 400 101.50\n"
		if err != nil || string(out) != want {
			t.Fatalf("with load %t: %v, output %q, want %q", withLoad, err, out, want)
		}
	}
}

func TestLinuxStreamCommandAndParsing(t *testing.T) {
	cmd := LinuxStreamCommand()
	for _, want := range []string{
		"exec /bin/sh -c",
		"/proc/net/route",
		"00000000",
		"sleep 0.25",
		"sleep 1",
		"arcssh-net-primary",
		"/proc/loadavg",
		"arcssh-core",
		"arcssh-stats-v2",
	} {
		if !strings.Contains(cmd, want) {
			t.Fatalf("LinuxStreamCommand missing %q in %s", want, cmd)
		}
	}

	var samples []StreamSample
	runner := fakeStreamRunner{
		lines: []string{
			"arcssh-core 0 100 1000",
			"arcssh-core 1 200 1000",
			"arcssh-net-primary eth0",
			"arcssh-stats-v2 300 2000 10000 5000 16384000 8192000 100.00",
			// 0.25s warmup sample: +25 busy out of +100 total => 25% CPU; +2500B/0.25s => 10000 B/s RX
			"arcssh-core 0 150 1100",
			"arcssh-core 1 200 1100",
			"arcssh-net-primary eth0",
			"arcssh-load 1.2 0.45 0.75",
			"arcssh-stats-v2 325 2100 12500 6000 16384000 6144000 100.25",
			// 1s tick with rx counter drop simulating counter reset => NetworkUnavailable & NaN rate
			"arcssh-core 0 200 1200",
			"arcssh-net-primary eth0",
			"arcssh-stats-v2 375 2200 100 50 16384000 6144000 101.25",
		},
	}

	if err := RunLinuxStream(t.Context(), runner, func(s StreamSample) {
		samples = append(samples, s)
	}); err != nil {
		t.Fatalf("RunLinuxStream failed: %v", err)
	}
	if len(samples) != 2 {
		t.Fatalf("got %d samples, want 2", len(samples))
	}

	first := samples[0]
	if first.CPUUnavailable || math.Abs(first.CPUPercent-25.0) > 1e-6 {
		t.Fatalf("first CPUPercent = %v (unavail=%v), want 25.0", first.CPUPercent, first.CPUUnavailable)
	}
	if first.NetworkInterface != "eth0" {
		t.Fatalf("primary NIC = %q, want eth0", first.NetworkInterface)
	}
	if first.NetworkUnavailable || math.Abs(first.ReceiveBytesPerSec-10000) > 1e-3 || math.Abs(first.SendBytesPerSec-4000) > 1e-3 {
		t.Fatalf("first net rate got rx=%v tx=%v (unavail=%v)", first.ReceiveBytesPerSec, first.SendBytesPerSec, first.NetworkUnavailable)
	}
	if len(first.Cores) != 2 || math.Abs(first.Cores[0].Percent-50.0) > 1e-6 || math.Abs(first.Cores[1].Percent-0.0) > 1e-6 {
		t.Fatalf("unexpected cores: %+v", first.Cores)
	}
	snap := first.ToSnapshot("s1", "10.0.0.1")
	if snap.CPUTotalPercent != 25 || snap.MemTotalBytes != 16384000<<10 || snap.MemUsedBytes != (16384000-6144000)<<10 || snap.NetRxBytesPerSec != 10000 {
		t.Fatalf("ToSnapshot mismatch: %+v", snap)
	}

	if snap.NetRxTotalBytes != 12500 || snap.NetTxTotalBytes != 6000 ||
		snap.LoadUnavailable || snap.Load1 != 1.2 || snap.Load5 != 0.45 || snap.Load15 != 0.75 || snap.Disks == nil {
		t.Fatalf("missing totals, load or disk list: %+v", snap)
	}
	second := samples[1]
	reset := second.ToSnapshot("s1", "10.0.0.1")
	if reset.NetRxTotalBytes != 100 || reset.NetTxTotalBytes != 50 || !reset.LoadUnavailable || reset.Load1 != 0 {
		t.Fatalf("stale totals after reset: %+v", reset)
	}
	if !second.NetworkUnavailable || !math.IsNaN(second.ReceiveBytesPerSec) || !math.IsNaN(second.SendBytesPerSec) {
		t.Fatalf("expected NaN on counter reset, got rx=%v tx=%v unavail=%v", second.ReceiveBytesPerSec, second.SendBytesPerSec, second.NetworkUnavailable)
	}
}

func TestLinuxStreamUnsupportedAndNaNHistoryGaps(t *testing.T) {
	err := RunLinuxStream(t.Context(), fakeStreamRunner{
		lines: []string{"arcssh-stats-unsupported FreeBSD"},
	}, nil)
	if !errors.Is(err, ErrStreamUnsupported) {
		t.Fatalf("expected ErrStreamUnsupported, got %v", err)
	}

	hist := NewMetricHistory(10, 3*time.Second)
	t0 := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	hist.Record(StreamSample{
		At:                 t0,
		CPUPercent:         42,
		MemoryUsedBytes:    500,
		MemoryTotalBytes:   1000,
		ReceiveBytesPerSec: 128,
		SendBytesPerSec:    64,
	})
	// Missing CPU / Network sample -> NaN in CPU, Rx, Tx while Memory stays valid.
	hist.Record(StreamSample{
		At:                 t0.Add(time.Second),
		CPUUnavailable:     true,
		NetworkUnavailable: true,
		CPUPercent:         math.NaN(),
		MemoryUsedBytes:    600,
		MemoryTotalBytes:   1000,
	})
	// Stall > gapThreshold -> inserts explicit all-NaN discontinuity point before next sample.
	hist.Record(StreamSample{
		At:                 t0.Add(10 * time.Second),
		CPUPercent:         15,
		MemoryUsedBytes:    250,
		MemoryTotalBytes:   1000,
		ReceiveBytesPerSec: 10,
		SendBytesPerSec:    20,
	})

	pts := hist.Snapshot()
	if len(pts) != 4 {
		t.Fatalf("expected 4 points (3 samples + 1 gap), got %d", len(pts))
	}
	if !math.IsNaN(pts[1].CPUPercent) || !math.IsNaN(pts[1].RxBytesPS) || pts[1].MemPercent != 60 {
		t.Fatalf("missing sample should leave NaN CPU/Net and 60%% Mem, got %+v", pts[1])
	}
	if !math.IsNaN(pts[2].CPUPercent) || !math.IsNaN(pts[2].MemPercent) || !math.IsNaN(pts[2].RxBytesPS) {
		t.Fatalf("expected all-NaN gap marker at index 2, got %+v", pts[2])
	}
	if pts[3].CPUPercent != 15 || pts[3].RxBytesPS != 10 {
		t.Fatalf("resumed sample mismatch: %+v", pts[3])
	}
}

func TestWindowsCompressedPowerShellStreamAndMissingNaN(t *testing.T) {
	cmd := WindowsStreamCommand(1)
	if len(cmd) >= 8191 {
		t.Fatalf("compressed PowerShell stream command exceeds cmd.exe 8191 limit: len=%d", len(cmd))
	}
	if !strings.HasPrefix(cmd, windowsStreamPrefix) || !strings.HasSuffix(cmd, windowsStreamSuffix) {
		t.Fatalf("unexpected WindowsStreamCommand wrapper: %s", cmd)
	}

	b64 := strings.TrimSuffix(strings.TrimPrefix(cmd, windowsStreamPrefix), windowsStreamSuffix)
	rawGz, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		t.Fatalf("base64 decode failed: %v", err)
	}
	gzReader, err := gzip.NewReader(bytes.NewReader(rawGz))
	if err != nil {
		t.Fatalf("gzip header decode failed: %v", err)
	}
	scriptBytes, err := io.ReadAll(gzReader)
	_ = gzReader.Close()
	if err != nil {
		t.Fatalf("gzip read failed: %v", err)
	}
	script := string(scriptBytes)
	if !strings.Contains(script, "Start-Sleep -Milliseconds 250") || !strings.Contains(script, "arcssh-stats-win-v1") {
		t.Fatalf("unexpected decompressed script content")
	}

	// Missing CPU (null) and networkAvailable=false -> NaN fields preserved.
	line := `arcssh-stats-win-v1 {"cpu":null,"total":17179869184,"free":8589934592,"uptime":3600.5,"cores":[{"id":"0,1","percent":20},{"id":"0,0","percent":10}],"net":[],"networkAvailable":false,"meta":{"primaryDisk":"C:\\","count":2,"physical":2,"kernel":"Windows 10.0.22631","disks":[{"path":"C:\\","total":107374182400,"free":53687091200,"read":1024,"write":2048,"io":true}]}}`
	sample, err := ParseWindowsStreamLine([]byte(line))
	if err != nil {
		t.Fatalf("ParseWindowsStreamLine failed: %v", err)
	}
	if !sample.CPUUnavailable || !math.IsNaN(sample.CPUPercent) {
		t.Fatalf("expected CPUUnavailable and NaN CPUPercent, got %v %v", sample.CPUUnavailable, sample.CPUPercent)
	}
	if !sample.NetworkUnavailable || !math.IsNaN(sample.ReceiveBytesPerSec) || !math.IsNaN(sample.SendBytesPerSec) {
		t.Fatalf("expected NetworkUnavailable and NaN network rates")
	}
	if len(sample.Cores) != 2 || sample.Cores[0].ID != "0,0" || sample.Cores[1].ID != "0,1" {
		t.Fatalf("cores not sorted properly: %+v", sample.Cores)
	}
	if len(sample.Disks) != 1 || sample.Disks[0].MountPoint != `C:\` || sample.DiskReadBps != 1024 || sample.DiskWriteBps != 2048 {
		t.Fatalf("disk mount mismatch: %+v read=%v write=%v", sample.Disks, sample.DiskReadBps, sample.DiskWriteBps)
	}
}

type mockOpsRunner struct {
	fn func(cmd string) ([]byte, error)
}

func (m mockOpsRunner) RunCommand(_ context.Context, cmd string) ([]byte, error) {
	return m.fn(cmd)
}

func TestParseProcessesFiltersOwnPipeline(t *testing.T) {
	raw := `
  101 root      1.2  0.5 Ss   /usr/sbin/sshd -D
 9999 ops      99.0  0.1 R+   arcssh_probe=arcssh-ps-probe; LC_ALL=C ps -eo pid=,user=,pcpu=,pmem=,stat=,args= --sort=-%cpu
 9998 ops      50.0  0.1 S+   head -n 100
 9997 ops      20.0  0.1 S+   sort -k3 -nr
  202 nginx     0.3  1.1 S    nginx: worker process
`
	procs := ParseProcessesOutput(raw)
	if len(procs) != 2 {
		t.Fatalf("expected 2 real processes after filtering own ps pipeline, got %d: %+v", len(procs), procs)
	}
	if procs[0].PID != 101 || procs[1].PID != 202 {
		t.Fatalf("unexpected filtered process list: %+v", procs)
	}
}

func TestContainerListingNerdctlAndLegacyTemplateFallback(t *testing.T) {
	t.Run("nerdctl full labels with JSON networks and status->state", func(t *testing.T) {
		runner := mockOpsRunner{fn: func(cmd string) ([]byte, error) {
			if strings.Contains(cmd, "for rt in docker podman nerdctl") {
				return []byte("nerdctl\n"), nil
			}
			if strings.Contains(cmd, "nerdctl/networks") {
				return []byte("aaa111|web|nginx:alpine|Up 3 minutes|0.0.0.0:8080->80/tcp|myapp|frontend|[\"bridge\",\"appnet\"]\nbbb222|job|busybox|Exited (0) 2 hours ago||||"), nil
			}
			return nil, errors.New("unexpected command: " + cmd)
		}}
		list, err := ListContainersWithRunner(t.Context(), runner)
		if err != nil {
			t.Fatalf("ListContainersWithRunner nerdctl failed: %v", err)
		}
		if len(list) != 2 {
			t.Fatalf("expected 2 containers, got %d", len(list))
		}
		if list[0].Runtime != "nerdctl" || list[0].State != "running" || list[0].Networks != "bridge, appnet" || list[0].ComposeProject != "myapp" {
			t.Fatalf("unexpected nerdctl running container: %+v", list[0])
		}
		if list[1].State != "exited" {
			t.Fatalf("expected exited state from status, got %q", list[1].State)
		}
	})

	t.Run("old nerdctl falls back to 4-column legacy format", func(t *testing.T) {
		runner := mockOpsRunner{fn: func(cmd string) ([]byte, error) {
			if strings.Contains(cmd, "nerdctl/networks") {
				return []byte(`Template parsing error: template: :1: function "Label" not defined`), errors.New("exit 1")
			}
			return []byte("ccc333|redis|redis:7|Up 5 hours (Paused)"), nil
		}}
		list, err := ListContainersForRuntime(t.Context(), runner, "nerdctl")
		if err != nil {
			t.Fatalf("old nerdctl fallback failed: %v", err)
		}
		if len(list) != 1 || list[0].State != "paused" || list[0].Runtime != "nerdctl" {
			t.Fatalf("unexpected old nerdctl container: %+v", list)
		}
	})

	t.Run("legacy docker progressive template fallback from Networks -> Ports/Labels -> State", func(t *testing.T) {
		var attempts []string
		runner := mockOpsRunner{fn: func(cmd string) ([]byte, error) {
			attempts = append(attempts, cmd)
			switch {
			case strings.Contains(cmd, "{{.Networks}}"):
				return []byte(`Template parsing error: template: :1: can't evaluate field Networks in type formatter.ContainerContext`), errors.New("exit 1")
			case strings.Contains(cmd, "{{.Labels}}"):
				return []byte(`Template parsing error: template: :1: can't evaluate field Labels in type formatter.ContainerContext`), errors.New("exit 1")
			case strings.Contains(cmd, "{{.State}}"):
				return []byte(`Template parsing error: template: :1: can't evaluate field State in type formatter.ContainerContext`), errors.New("exit 1")
			default:
				return []byte("ddd444|legacy-db|postgres:11|Up 4 days\neee555|old-cron|alpine|Exited (1) 1 hour ago"), nil
			}
		}}
		list, err := ListContainersForRuntime(t.Context(), runner, "docker")
		if err != nil {
			t.Fatalf("progressive docker fallback failed: %v", err)
		}
		if len(attempts) != 4 {
			t.Fatalf("expected 4 fallback steps, got %d", len(attempts))
		}
		if len(list) != 2 || list[0].State != "running" || list[1].State != "exited" {
			t.Fatalf("unexpected legacy fallback result: %+v", list)
		}
	})
}

func TestContainerShellCommandResolutionAndCustomExec(t *testing.T) {
	fullID := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	runner := mockOpsRunner{fn: func(cmd string) ([]byte, error) {
		switch {
		case strings.Contains(cmd, "inspect --format '{{.Id}}'"):
			return []byte(fullID + "\n"), nil
		case strings.Contains(cmd, "exec "+fullID+" 'sh' -c :"):
			return []byte(`OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH`), errors.New("exit 126")
		case strings.Contains(cmd, "exec "+fullID+" 'bash' -c :"):
			return nil, nil
		default:
			return nil, errors.New("unexpected probe command: " + cmd)
		}
	}}

	shellCmd, err := BuildContainerShellCommand(t.Context(), runner, "podman", "0123456789ab", "")
	if err != nil {
		t.Fatalf("BuildContainerShellCommand failed: %v", err)
	}
	want := "podman exec -it " + fullID + " bash"
	if shellCmd != want {
		t.Fatalf("got %q, want %q", shellCmd, want)
	}

	// Custom exec quoting & control char rejection
	if _, ok := ParseCustomShellCommand("echo 'unterminated"); ok {
		t.Fatal("expected unterminated single quote rejection")
	}
	if _, ok := ParseCustomShellCommand("echo hi\x00"); ok {
		t.Fatal("expected NUL byte rejection")
	}
	execCmd, err := BuildContainerExecCommand(t.Context(), runner, "nerdctl", fullID, `tail -n 20 "/var/log/app name.log"`)
	if err != nil {
		t.Fatalf("BuildContainerExecCommand failed: %v", err)
	}
	wantExec := "nerdctl exec -it " + fullID + " tail -n 20 '/var/log/app name.log'"
	if execCmd != wantExec {
		t.Fatalf("got %q, want %q", execCmd, wantExec)
	}
}

func TestLinuxStreamRejectsInvalidLoad(t *testing.T) {
	for _, line := range []string{"arcssh-load 0 1", "arcssh-load NaN 0 1", "arcssh-load 1 -2 3", "arcssh-load 4 1 +Inf"} {
		err := RunLinuxStream(t.Context(), fakeStreamRunner{lines: []string{line}}, nil)
		if !errors.Is(err, ErrStreamMalformed) {
			t.Errorf("invalid load %q returned %v", line, err)
		}
	}
}
