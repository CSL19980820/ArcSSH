package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/pkg/sftp"
)

func testTransferSession(ctx context.Context, id, peer string) context.Context {
	return WithTransferSession(ctx, model.SessionInfo{SessionID: id}, peer)
}

func TestTransferSessionIsolatesPartialDownload(t *testing.T) {
	first := sftpFixture(t, func(*sftp.Handlers) {})
	second := sftpFixture(t, func(*sftp.Handlers) {})
	const remote = testCwd + "/report"
	local := filepath.Join(t.TempDir(), "report")
	data := bytes.Repeat([]byte{'x'}, 256<<10)
	data[0] = 'A'
	writeRemoteBytes(t, first, remote, data)
	var service *Service
	var paused string
	service = New(func(event string, payload any) {
		p, ok := payload.(model.TransferProgress)
		if ok && event == "sftp:progress" && p.Status == "running" && p.BytesDone > 0 && paused == "" {
			paused = p.TransferID
			if err := service.Pause(paused); err != nil {
				t.Error(err)
			}
		}
	})
	ctxA := testTransferSession(t.Context(), "a", "peer-a")
	if err := service.DownloadToPath(ctxA, openTestTransfer(first), "a", remote, local); !errors.Is(err, ErrTransferPaused) {
		t.Fatalf("first transfer: %v", err)
	}
	parts, err := filepath.Glob(filepath.Join(filepath.Dir(local), ".arcssh-part-*"))
	require(t, err)
	if len(parts) != 1 {
		t.Fatalf("unexpected partials: %v", parts)
	}
	// Simulate a later pause with 128 KiB written. Both hosts have the same
	// trailing block at that point, but the file headers are different.
	require(t, os.WriteFile(parts[0], data[:128<<10], 0600))
	data[0] = 'B'
	writeRemoteBytes(t, second, remote, data)
	ctxB := testTransferSession(t.Context(), "b", "peer-b")
	require(t, service.DownloadToPath(ctxB, openTestTransfer(second), "b", remote, local))
	got, err := os.ReadFile(local)
	require(t, err)
	if !bytes.Equal(got, data) {
		t.Fatalf("second transfer used a different task's prefix: first byte %q, want B", got[0])
	}
	if part, err := os.ReadFile(parts[0]); err != nil || len(part) != 128<<10 || part[0] != 'A' {
		t.Fatalf("first transfer's partial was changed: %v", err)
	}
	require(t, service.RemoveTransfer(paused))
	if _, err = os.Stat(parts[0]); !os.IsNotExist(err) {
		t.Fatalf("removing paused task left its own partial: %v", err)
	}
}

func TestTransferSessionRechecksPeerAfterPreparation(t *testing.T) {
	service := New(nil)
	const id = "paused"
	service.records[id] = model.TransferRecord{TransferID: id, SessionID: "old", Status: "paused", Direction: "download",
		RemotePath: testCwd + "/report", LocalPath: filepath.Join(t.TempDir(), "report"), Resumable: true}
	service.resumeState[id] = resumeState{Peer: "original peer"}
	if _, _, err := service.ResumeTarget(id); err != nil {
		t.Fatal(err)
	}
	open := func(context.Context) (*sftp.Client, func(), error) {
		t.Fatal("mismatched connection opened a file channel")
		return nil, nil, os.ErrPermission
	}
	err := service.ResumeTransfer(testTransferSession(t.Context(), "replacement", "wrong peer"), open, nil, id)
	if err == nil || service.records[id].SessionID != "old" || service.records[id].Status != "paused" {
		t.Fatalf("wrong owner after reconnect race: %v, %+v", err, service.records[id])
	}
}

func TestTransferSessionKeepsUnownedLegacyPartial(t *testing.T) {
	local := filepath.Join(t.TempDir(), "report")
	const remote = testCwd + "/report"
	part := DeterministicLocalPartPath(remote, local)
	require(t, os.WriteFile(part, []byte("unclaimed"), 0600))
	history := t.TempDir()
	old := New(nil)
	old.SetDataDir(history)
	old.register(model.TransferProgress{TransferID: "legacy", SessionID: "old", Direction: "download",
		LocalPath: local, RemotePath: remote, Resumable: true}, func() {})
	restored := New(nil)
	restored.SetDataDir(history)
	if _, _, err := restored.ResumeTarget("legacy"); err == nil || restored.records["legacy"].Resumable {
		t.Fatal("legacy task without an owner was offered for resume")
	}
	require(t, restored.RemoveTransfer("legacy"))
	if got, err := os.ReadFile(part); err != nil || string(got) != "unclaimed" {
		t.Fatalf("removed an unclaimed legacy partial: %q, %v", got, err)
	}
}

func TestTransferSessionConcurrentNewDestination(t *testing.T) {
	for _, direction := range []string{"upload", "download"} {
		t.Run(direction, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			local := filepath.Join(t.TempDir(), "report")
			const remote = testCwd + "/report"
			payload := bytes.Repeat([]byte("report"), 64<<10)
			if direction == "upload" {
				require(t, os.WriteFile(local, payload, 0600))
			} else {
				writeRemoteBytes(t, c, remote, payload)
			}
			written := false
			service := New(func(event string, value any) {
				if p, ok := value.(model.TransferProgress); ok && p.Status == "running" && p.BytesDone > 0 && !written {
					written = true
					if direction == "download" {
						if err := os.WriteFile(local, []byte("later"), 0600); err != nil {
							t.Error(err)
						}
					} else {
						writeRemoteBytes(t, c, remote, []byte("later"))
					}
				}
			})
			const id = "paused"
			service.records[id] = model.TransferRecord{TransferID: id, SessionID: "old", Status: "paused", Direction: direction,
				LocalPath: local, RemotePath: remote, Resumable: true}
			service.resumeState[id] = resumeState{Peer: "original"}
			err := service.ResumeTransfer(testTransferSession(t.Context(), "new", "original"), openTestTransfer(c), c.Remove, id)
			if err == nil || !written || service.records[id].Status == "done" {
				t.Fatalf("resume did not reject a concurrent file: written=%t err=%v", written, err)
			}
			if direction == "download" {
				if got, err := os.ReadFile(local); err != nil || string(got) != "later" {
					t.Fatalf("lost concurrent download destination: %q, %v", got, err)
				}
			} else if got := readTransferredBytes(t, c, remote); string(got) != "later" {
				t.Fatalf("lost concurrent upload destination: %q", got)
			}
		})
	}
}

func TestTransferSessionRestartKeepsOverwriteDecision(t *testing.T) {
	for _, direction := range []string{"upload", "download"} {
		t.Run(direction, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			dir := t.TempDir()
			const remote = testCwd + "/report"
			local := filepath.Join(t.TempDir(), "report")
			payload := bytes.Repeat([]byte("report data\n"), 32<<10)
			src, dst := payload, []byte("approved original")
			if direction == "download" {
				src, dst = dst, src
			}
			require(t, os.WriteFile(local, src, 0600))
			writeRemoteBytes(t, c, remote, dst)
			var svc *Service
			var id string
			svc = New(func(event string, value any) {
				p, ok := value.(model.TransferProgress)
				if ok && event == "sftp:progress" && p.Status == "running" && p.BytesDone > 0 && id == "" {
					id = p.TransferID
					saved := New(nil)
					saved.SetDataDir(dir)
					if saved.resumeState[id].Overwrite == nil {
						t.Error("running transfer lost overwrite decision on restart")
					}
					if err := svc.Pause(id); err != nil {
						t.Error(err)
					}
				}
			})
			svc.SetDataDir(dir)
			old := testTransferSession(t.Context(), "old", "same peer")
			var err error
			if direction == "download" {
				err = svc.DownloadToPathWithPolicy(old, openTestTransfer(c), "old", remote, local, ConflictOverwrite)
			} else {
				_, err = svc.UploadPathsWithPolicy(old, openTestTransfer(c), c.Remove, "old", testCwd, []string{local}, ConflictOverwrite)
			}
			if !errors.Is(err, ErrTransferPaused) {
				t.Fatalf("pause before restart: %v", err)
			}
			restored := New(nil)
			restored.SetDataDir(dir)
			owner, peer, err := restored.ResumeTarget(id)
			require(t, err)
			if owner != "old" || peer != "same peer" {
				t.Fatalf("unexpected restored owner=%q peer=%q", owner, peer)
			}
			require(t, restored.ResumeTransfer(testTransferSession(t.Context(), "new", peer), openTestTransfer(c), c.Remove, id))
			var got []byte
			if direction == "download" {
				got, err = os.ReadFile(local)
				require(t, err)
			} else {
				got = readTransferredBytes(t, c, remote)
			}
			if !bytes.Equal(got, payload) || len(restored.resumeState) != 0 || restored.records[id].SessionID != "new" {
				t.Fatal("resume lost approved overwrite, bytes or new ownership")
			}
		})
	}
}

func TestTransferSessionBatchNewDestination(t *testing.T) {
	for _, direction := range []string{"upload", "download"} {
		t.Run(direction, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			dir := filepath.Join(t.TempDir(), "bundle")
			require(t, os.Mkdir(dir, 0700))
			const remote = testCwd + "/bundle"
			require(t, c.Mkdir(remote))
			var id string
			var svc *Service
			var prompts int
			svc = New(func(event string, value any) {
				switch event {
				case "sftp:progress":
					p := value.(model.TransferProgress)
					if p.Status == "running" && id == "" {
						id = p.TransferID
						if err := svc.Pause(id); err != nil {
							t.Error(err)
						}
					}
				case "sftp:conflict":
					prompts++
					if err := svc.ResolveConflict(value.(model.SftpConflictItem).TransferID, ConflictSkip, false); err != nil {
						t.Error(err)
					}
				}
			})
			old := testTransferSession(t.Context(), "first", "peer")
			next := testTransferSession(t.Context(), "second", "peer")
			var err error
			if direction == "upload" {
				require(t, os.WriteFile(filepath.Join(dir, "a"), []byte("first"), 0600))
				require(t, os.WriteFile(filepath.Join(dir, "b"), []byte("second"), 0600))
				_, err = svc.UploadDirectoryWithPolicy(old, openTestTransfer(c), c.Remove, "first", testCwd, dir, ConflictMerge)
				writeRemoteBytes(t, c, remote+"/a", []byte("later"))
			} else {
				writeRemoteBytes(t, c, remote+"/a", []byte("first"))
				writeRemoteBytes(t, c, remote+"/b", []byte("second"))
				err = svc.DownloadPathsWithPolicy(old, openTestTransfer(c), "first", []string{remote + "/a", remote + "/b"}, dir, ConflictAsk)
				require(t, os.WriteFile(filepath.Join(dir, "a"), []byte("later"), 0600))
			}
			if !errors.Is(err, ErrTransferPaused) {
				t.Fatalf("pause: %v", err)
			}
			require(t, svc.ResumeTransfer(next, openTestTransfer(c), c.Remove, id))
			for name, want := range map[string]string{"a": "later", "b": "second"} {
				var got []byte
				if direction == "upload" {
					got = readTransferredBytes(t, c, remote+"/"+name)
				} else {
					got, err = os.ReadFile(filepath.Join(dir, name))
					require(t, err)
				}
				if string(got) != want || prompts != 1 {
					t.Fatalf("name=%s got=%q want=%q prompts=%d", name, got, want, prompts)
				}
			}
		})
	}
}

func TestTransferSessionDirectoryOverwriteChecksNestedChanges(t *testing.T) {
	for _, direction := range []string{"upload", "download"} {
		for _, scenario := range []string{"changed", "unchanged"} {
			t.Run(direction+"/"+scenario, func(t *testing.T) {
				c := sftpFixture(t, func(*sftp.Handlers) {})
				parent, history := t.TempDir(), t.TempDir()
				root := filepath.Join(parent, "bundle")
				const remote = testCwd + "/bundle"
				require(t, os.MkdirAll(filepath.Join(root, "nested"), 0700))
				require(t, c.MkdirAll(remote+"/nested"))
				var id string
				var svc *Service
				svc = New(func(event string, value any) {
					if p, ok := value.(model.TransferProgress); ok && p.Status == "running" && id == "" {
						id = p.TransferID
						if err := svc.Pause(id); err != nil {
							t.Error(err)
						}
					}
				})
				svc.SetDataDir(history)
				old := testTransferSession(t.Context(), "first", "peer")
				next := testTransferSession(t.Context(), "second", "peer")
				var err error
				later := filepath.Join(root, "nested", "later")
				if direction == "upload" {
					require(t, os.WriteFile(filepath.Join(root, "new"), []byte("from local"), 0600))
					_, err = svc.UploadDirectoryWithPolicy(old, openTestTransfer(c), c.Remove, "first", testCwd, root, ConflictOverwrite)
					if scenario == "changed" {
						writeRemoteBytes(t, c, remote+"/nested/later", []byte("added"))
					}
				} else {
					writeRemoteBytes(t, c, remote+"/new", []byte("from remote"))
					err = svc.DownloadPathsWithPolicy(old, openTestTransfer(c), "first", []string{remote}, parent, ConflictOverwrite)
					if scenario == "changed" {
						require(t, os.WriteFile(later, []byte("added"), 0600))
					}
				}
				if !errors.Is(err, ErrTransferPaused) {
					t.Fatalf("pause: %v", err)
				}
				restored := New(nil)
				restored.SetDataDir(history)
				err = restored.ResumeTransfer(next, openTestTransfer(c), c.Remove, id)
				if scenario == "unchanged" {
					require(t, err)
					if direction == "upload" {
						if got := readTransferredBytes(t, c, remote+"/new"); string(got) != "from local" {
							t.Fatalf("unexpected remote: %q", got)
						}
					} else if got, err := os.ReadFile(filepath.Join(root, "new")); err != nil || string(got) != "from remote" {
						t.Fatalf("unexpected local: %q, %v", got, err)
					}
					return
				}
				if err == nil {
					t.Fatal("replayed overwrite despite a new nested file")
				}
				if direction == "upload" {
					if got := readTransferredBytes(t, c, remote+"/nested/later"); string(got) != "added" {
						t.Fatalf("changed nested remote file: %q", got)
					}
				} else if got, err := os.ReadFile(later); err != nil || string(got) != "added" {
					t.Fatalf("changed nested local file: %q, %v", got, err)
				}
			})
		}
	}
}

func TestTransferSessionCancelledRetryUsesOriginalCopy(t *testing.T) {
	for _, direction := range []string{"upload", "download"} {
		t.Run(direction, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			local := filepath.Join(t.TempDir(), "report")
			const remote = testCwd + "/report"
			data := bytes.Repeat([]byte{'x'}, 256<<10)
			src, dst := data, []byte("original")
			if direction == "download" {
				src, dst = dst, src
			}
			require(t, os.WriteFile(local, src, 0600))
			writeRemoteBytes(t, c, remote, dst)
			dir := t.TempDir()
			var svc *Service
			var id string
			svc = New(func(event string, value any) {
				if p, ok := value.(model.TransferProgress); ok && p.Status == "running" && p.BytesDone > 0 && id == "" {
					id = p.TransferID
					saved := New(nil)
					saved.SetDataDir(dir)
					if r := saved.records[id]; r.LocalPath != p.LocalPath || r.RemotePath != p.RemotePath {
						t.Errorf("different target after app exit: %q %q, want %q %q", r.LocalPath, r.RemotePath, p.LocalPath, p.RemotePath)
					}
					if err := svc.Cancel(id); err != nil {
						t.Error(err)
					}
				}
			})
			svc.SetDataDir(dir)
			ctx := testTransferSession(t.Context(), "first", "peer")
			var err error
			if direction == "upload" {
				_, err = svc.UploadPathsWithPolicy(ctx, openTestTransfer(c), c.Remove, "first", testCwd, []string{local}, ConflictKeepBoth)
			} else {
				err = svc.DownloadToPathWithPolicy(ctx, openTestTransfer(c), "first", remote, local, ConflictKeepBoth)
			}
			before := svc.records[id]
			if !errors.Is(err, context.Canceled) || before.Status != "cancelled" || !before.Resumable || (before.LocalPath == local && before.RemotePath == remote) {
				t.Fatalf("expected cancelled copy, got %+v, %v", before, err)
			}
			// Even if cleanup failed, an explicit retry starts from byte zero.
			stale := bytes.Clone(data[:128<<10])
			stale[0] = '!'
			if direction == "upload" {
				writeRemoteBytes(t, c, DeterministicRemotePartPath(partSource("peer", id, local), before.RemotePath), stale)
			} else {
				require(t, os.WriteFile(DeterministicLocalPartPath(partSource("peer", id, remote), before.LocalPath), stale, 0600))
			}
			restored := New(nil)
			restored.SetDataDir(dir)
			_, peer, err := restored.ResumeTarget(id)
			require(t, err)
			if err := restored.ResumeTransfer(testTransferSession(t.Context(), "first", "other"), openTestTransfer(c), c.Remove, id); err == nil {
				t.Fatal("retried on different server")
			}
			require(t, restored.ResumeTransfer(testTransferSession(t.Context(), "second", peer), openTestTransfer(c), c.Remove, id))
			after := restored.records[id]
			if after.Status != "done" || after.SessionID != "second" || after.StartedAt <= before.UpdatedAt {
				t.Fatalf("incorrect retry: %+v", after)
			}
			var original, copyBytes []byte
			if direction == "upload" {
				original = readTransferredBytes(t, c, remote)
				copyBytes = readTransferredBytes(t, c, before.RemotePath)
			} else {
				original, err = os.ReadFile(local)
				require(t, err)
				copyBytes, err = os.ReadFile(before.LocalPath)
				require(t, err)
			}
			if string(original) != "original" || !bytes.Equal(copyBytes, data) {
				t.Fatal("retry overwrote original or reused a cancelled prefix")
			}
		})
	}
}
