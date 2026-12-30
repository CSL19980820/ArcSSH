package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/pkg/sftp"
)

func openTestTransfer(c *sftp.Client) OpenTransfer {
	return func(context.Context) (*sftp.Client, func(), error) { return c, func() {}, nil }
}

func readTransferredBytes(t *testing.T, c *sftp.Client, remote string) []byte {
	t.Helper()
	f, err := c.Open(remote)
	require(t, err)
	data, err := io.ReadAll(f)
	require(t, err)
	require(t, f.Close())
	return data
}

func checkRejectedTransfer(t *testing.T, svc *Service, err error, got, original []byte) {
	t.Helper()
	records := svc.ListTransfers()
	if err == nil || len(records) != 1 || records[0].Status != "error" || !bytes.Equal(got, original) {
		t.Fatalf("err=%v, target=%d bytes (want original %d), records=%+v", err, len(got), len(original), records)
	}
}

func TestTransferUploadSizeMismatchKeepsOriginal(t *testing.T) {
	original := []byte("original")
	data := bytes.Repeat([]byte("01234567"), 32<<10)
	const remote = testCwd + "/data"
	for _, tc := range []struct {
		name string
		size int
	}{
		{"truncated", len(data) - 1},
		{"grown", len(data) + 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			svc := New(nil)
			local := filepath.Join(t.TempDir(), "data")
			require(t, os.WriteFile(local, data, 0600))
			writeRemoteBytes(t, c, remote, original)
			part := DeterministicRemotePartPath(local, remote)
			writeRemoteBytes(t, c, part, data[:96<<10])
			open := func(ctx context.Context) (*sftp.Client, func(), error) {
				// The source changes between collecting its size and opening the transfer.
				require(t, os.Truncate(local, int64(tc.size)))
				return openTestTransfer(c)(ctx)
			}
			_, err := svc.UploadPaths(t.Context(), open, c.Remove, "test", testCwd, []string{local})
			checkRejectedTransfer(t, svc, err, readTransferredBytes(t, c, remote), original)
			if _, err := c.Stat(part); !os.IsNotExist(err) {
				t.Fatalf("upload part remains: %v", err)
			}
		})
	}
	t.Run("stream", func(t *testing.T) {
		c := sftpFixture(t, func(*sftp.Handlers) {})
		svc := New(nil)
		writeRemoteBytes(t, c, remote, original)
		err := svc.UploadBytes(t.Context(), openTestTransfer(c), c.Remove, "test", remote, bytes.NewReader(data[:8]), 9)
		checkRejectedTransfer(t, svc, err, readTransferredBytes(t, c, remote), original)
	})
}

// Report the regular file's original size, then deliver an early EOF during the transfer.
type earlyEOFReads struct {
	sftp.FileReader
	limit int64
}

func (r earlyEOFReads) Fileread(req *sftp.Request) (io.ReaderAt, error) {
	f, err := r.FileReader.Fileread(req)
	if err != nil {
		return nil, err
	}
	return io.NewSectionReader(f, 0, r.limit), nil
}

func TestTransferEarlyEOFKeepsOriginal(t *testing.T) {
	src := sftpFixture(t, func(h *sftp.Handlers) {
		h.FileGet = earlyEOFReads{h.FileGet, 128 << 10}
	})
	const remote = testCwd + "/data"
	data := bytes.Repeat([]byte("01234567"), 32<<10)
	writeRemoteBytes(t, src, remote, data)
	original := []byte("original")
	t.Run("download", func(t *testing.T) {
		svc := New(nil)
		local := filepath.Join(t.TempDir(), "data")
		part := DeterministicLocalPartPath(remote, local)
		require(t, os.WriteFile(local, original, 0600))
		require(t, os.WriteFile(part, data[:96<<10], 0600))
		err := svc.DownloadToPath(t.Context(), openTestTransfer(src), "test", remote, local)
		got, readErr := os.ReadFile(local)
		require(t, readErr)
		checkRejectedTransfer(t, svc, err, got, original)
		if _, err := os.Stat(part); !os.IsNotExist(err) {
			t.Fatalf("download part remains: %v", err)
		}

		// A retry must check this open file's size, not the one recorded before truncation.
		id := svc.ListTransfers()[0].TransferID
		fresh := sftpFixture(t, func(*sftp.Handlers) {})
		writeRemoteBytes(t, fresh, remote, data[:128<<10])
		require(t, svc.ResumeTransfer(t.Context(), openTestTransfer(fresh), fresh.Remove, id))
		got, readErr = os.ReadFile(local)
		require(t, readErr)
		if !bytes.Equal(got, data[:128<<10]) {
			t.Fatalf("retry wrote %d bytes", len(got))
		}
	})
	t.Run("relay", func(t *testing.T) {
		dst := sftpFixture(t, func(*sftp.Handlers) {})
		svc := New(nil)
		_, err := svc.Relay(t.Context(), src, dst, false, remote, remote, func(fn func(*sftp.Client) error) error {
			return fn(dst)
		})
		checkRejectedTransfer(t, svc, err, nil, nil)
		files, listErr := dst.ReadDir(testCwd)
		require(t, listErr)
		if len(files) != 0 {
			t.Fatalf("partial relay files remain: %v", files)
		}
	})
}

func TestTransferPauseStopsCopyAndResumes(t *testing.T) {
	data := make([]byte, 2<<20)
	for i := range data {
		data[i] = byte(i*17 + (i >> 15))
	}
	original := []byte("original")
	for _, direction := range []string{"upload", "download"} {
		t.Run(direction, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			const remote = testCwd + "/data"
			local := filepath.Join(t.TempDir(), "data")
			var svc *Service
			var paused string
			svc = New(func(event string, payload any) {
				p, ok := payload.(model.TransferProgress)
				if ok && event == "sftp:progress" && p.BytesDone > 0 && p.Status == "running" && paused == "" {
					paused = p.TransferID
					if err := svc.Pause(paused); err != nil {
						t.Error(err)
					}
				}
			})
			var part, target []byte
			var err error
			if direction == "upload" {
				require(t, os.WriteFile(local, data, 0600))
				writeRemoteBytes(t, c, remote, original)
				_, err = svc.UploadPaths(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, []string{local})
				part = readTransferredBytes(t, c, DeterministicRemotePartPath(local, remote))
				target = readTransferredBytes(t, c, remote)
			} else {
				writeRemoteBytes(t, c, remote, data)
				require(t, os.WriteFile(local, original, 0600))
				err = svc.DownloadToPath(t.Context(), openTestTransfer(c), "test", remote, local)
				var readErr error
				part, readErr = os.ReadFile(DeterministicLocalPartPath(remote, local))
				require(t, readErr)
				target, readErr = os.ReadFile(local)
				require(t, readErr)
			}
			if !errors.Is(err, ErrTransferPaused) || !bytes.Equal(target, original) || len(part) == 0 ||
				len(part) >= len(data) || !bytes.Equal(part, data[:len(part)]) {
				t.Fatalf("pause err=%v, original preserved=%t, staged=%d/%d", err, bytes.Equal(target, original), len(part), len(data))
			}
			require(t, svc.ResumeTransfer(t.Context(), openTestTransfer(c), c.Remove, paused))
			if direction == "upload" {
				target = readTransferredBytes(t, c, remote)
			} else {
				target, err = os.ReadFile(local)
				require(t, err)
			}
			rec, err := svc.GetTransferRecord(paused)
			require(t, err)
			if !bytes.Equal(target, data) || rec.Status != "done" || rec.BytesDone != int64(len(data)) {
				t.Fatalf("resume: %d bytes, record=%+v", len(target), rec)
			}
		})
	}
}

func TestTransferBatchResumeAfterRestart(t *testing.T) {
	for _, direction := range []string{"download", "upload"} {
		t.Run(direction, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			dataDir, local := t.TempDir(), t.TempDir()
			var svc *Service
			var paused string
			svc = New(func(event string, payload any) {
				p, ok := payload.(model.TransferProgress)
				if ok && event == "sftp:progress" && p.Status == "running" && paused == "" {
					paused = p.TransferID
					if err := svc.Pause(paused); err != nil {
						t.Error(err)
					}
				}
			})
			svc.SetDataDir(dataDir)
			var err error
			if direction == "download" {
				require(t, c.Mkdir(testCwd+"/folder"))
				writeRemoteBytes(t, c, testCwd+"/one", []byte("first"))
				writeRemoteBytes(t, c, testCwd+"/folder/two", []byte("second"))
				err = svc.DownloadPaths(t.Context(), openTestTransfer(c), "test", []string{testCwd + "/one", testCwd + "/folder"}, local)
			} else {
				require(t, os.WriteFile(filepath.Join(local, "one"), []byte("first"), 0600))
				_, err = svc.UploadDirectory(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, local)
			}
			if !errors.Is(err, ErrTransferPaused) {
				t.Fatalf("pause: %v", err)
			}
			restarted := New(nil)
			restarted.SetDataDir(dataDir)
			require(t, restarted.ResumeTransfer(t.Context(), openTestTransfer(c), c.Remove, paused))
			if direction == "download" {
				for name, want := range map[string]string{"one": "first", "folder/two": "second"} {
					got, err := os.ReadFile(filepath.Join(local, name))
					if err != nil || string(got) != want {
						t.Errorf("resumed file %s = %q, err=%v", name, got, err)
					}
				}
			} else if got := readTransferredBytes(t, c, testCwd+"/"+filepath.Base(local)+"/one"); string(got) != "first" {
				t.Fatalf("resumed file = %q", got)
			}
			records := restarted.ListTransfers()
			if len(records) != 1 || records[0].TransferID != paused || records[0].Status != "done" {
				t.Fatalf("resume did not finish original task: %+v", records)
			}
		})
	}
}

func TestTransferLegacyBatchDoesNotResumeOnlyFirstPath(t *testing.T) {
	dir := t.TempDir()
	legacy := []model.TransferRecord{{
		TransferID: "legacy", SessionID: "test", Direction: "download", Status: "running",
		RemotePath: testCwd + "/one", LocalPath: dir, ChildrenCount: 2, Resumable: true,
	}}
	data, err := json.Marshal(legacy)
	require(t, err)
	require(t, os.WriteFile(filepath.Join(dir, "transfers.json"), data, 0600))
	svc := New(nil)
	svc.SetDataDir(dir)
	rec, err := svc.GetTransferRecord("legacy")
	require(t, err)
	if rec.Resumable || rec.Status != "paused" {
		t.Fatalf("incomplete legacy batch advertised as resumable: %+v", rec)
	}
	err = svc.ResumeTransfer(t.Context(), func(context.Context) (*sftp.Client, func(), error) {
		t.Fatal("legacy multi-selection resumed only its first path")
		return nil, nil, nil
	}, nil, "legacy")
	if err == nil {
		t.Fatal("expected missing source list error")
	}
}

type shortScpWriter struct {
	calls, shortAt int
}

func (w *shortScpWriter) Write(p []byte) (int, error) {
	w.calls++
	if w.calls == w.shortAt {
		return len(p) - 1, nil
	}
	return len(p), nil
}

func TestScpStreamRejectsShortWrites(t *testing.T) {
	for _, shortAt := range []int{1, 2, 3} {
		w := &shortScpWriter{shortAt: shortAt}
		err := ScpSendStream(t.Context(), w, bytes.NewReader([]byte{0, 0, 0}), "data", 0600, 3, bytes.NewBufferString("abc"), nil)
		if !errors.Is(err, io.ErrShortWrite) {
			t.Errorf("send short write %d: %v", shortAt, err)
		}
		_, _, err = ScpReceiveStream(t.Context(), &shortScpWriter{shortAt: shortAt}, bytes.NewBufferString("C0600 3 data\nabc\x00"), io.Discard, nil)
		if !errors.Is(err, io.ErrShortWrite) {
			t.Errorf("receive short ack %d: %v", shortAt, err)
		}
	}
	_, count, err := ScpReceiveStream(t.Context(), io.Discard, bytes.NewBufferString("C0600 3 data\nabc\x00"), &shortScpWriter{shortAt: 1}, nil)
	if !errors.Is(err, io.ErrShortWrite) || count != 2 {
		t.Errorf("short local write: received %d bytes, err=%v", count, err)
	}
}

func TestScpStreamCancellationAtLastChunk(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	_, _, err := ScpReceiveStream(ctx, io.Discard, bytes.NewBufferString("C0600 3 data\nabc\x00"), io.Discard, func(int64) { cancel() })
	if !errors.Is(err, context.Canceled) {
		t.Errorf("receive cancelled at last chunk: %v", err)
	}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	err = ScpSendStream(ctx, io.Discard, bytes.NewReader([]byte{0, 0, 0}), "data", 0600, 3, bytes.NewBufferString("abc"), func(int64) { stop() })
	if !errors.Is(err, context.Canceled) {
		t.Errorf("send cancelled at last chunk: %v", err)
	}
}

func TestTransferResumeDuringPreparation(t *testing.T) {
	s := New(nil)
	const id = "batch"
	s.records[id] = model.TransferRecord{TransferID: id, Status: "error", Direction: "download",
		RemotePath: testCwd + "/photos", LocalPath: t.TempDir(), ChildrenCount: 3}
	s.batchRoots[id] = []batchRoot{{Remote: testCwd + "/photos"}}
	var attempts int
	fail := func(context.Context) (*sftp.Client, func(), error) {
		attempts++
		return nil, nil, os.ErrPermission
	}
	open := func(ctx context.Context) (*sftp.Client, func(), error) {
		if err := s.ResumeTransfer(ctx, fail, nil, id); err == nil || attempts != 0 {
			t.Error("second resume opened a channel before the first registered")
		}
		s.ClearCompletedTransfers()
		if err := s.RemoveTransfer(id); err == nil {
			t.Error("preparing transfer could be removed")
		}
		return fail(ctx)
	}
	if err := s.ResumeTransfer(t.Context(), open, nil, id); !errors.Is(err, os.ErrPermission) {
		t.Fatal(err)
	}
	if err := s.ResumeTransfer(t.Context(), fail, nil, id); !errors.Is(err, os.ErrPermission) || attempts != 2 {
		t.Fatalf("retry after a failed connection: %v, attempts %d", err, attempts)
	}
	require(t, s.RemoveTransfer(id))
}
