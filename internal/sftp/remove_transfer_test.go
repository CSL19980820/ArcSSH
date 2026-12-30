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

func TestRemoveTransferPreservesLaterPausedDownload(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	open := func(context.Context) (*sftp.Client, func(), error) { return c, func() {}, nil }
	const remote = testCwd + "/report"
	local := filepath.Join(t.TempDir(), "report")
	var service *Service
	var paused string
	service = New(func(event string, payload any) {
		p, ok := payload.(model.TransferProgress)
		if ok && event == "sftp:progress" && p.SessionID == "later" && p.Status == "running" && p.BytesDone > 0 && paused == "" {
			paused = p.TransferID
			if err := service.Pause(paused); err != nil {
				t.Error(err)
			}
		}
	})
	writeRemoteBytes(t, c, remote, []byte("original"))
	require(t, service.DownloadToPath(t.Context(), open, "first", remote, local))
	first := service.ListTransfers()[0]
	data := bytes.Repeat([]byte("new content\n"), 128<<10)
	writeRemoteBytes(t, c, remote, data)
	err := service.DownloadToPathWithPolicy(t.Context(), open, "later", remote, local, ConflictOverwrite)
	if !errors.Is(err, ErrTransferPaused) {
		t.Fatalf("second download: %v", err)
	}
	part := DeterministicLocalPartPath(remote, local)
	before, err := os.ReadFile(part)
	require(t, err)
	if len(before) == 0 || len(before) >= len(data) {
		t.Fatalf("expected a partial download, got %d bytes", len(before))
	}
	require(t, service.RemoveTransfer(first.TransferID))
	after, err := os.ReadFile(part)
	require(t, err)
	if !bytes.Equal(before, after) {
		t.Fatal("removing completed history changed the paused download")
	}
	require(t, service.ResumeTransfer(t.Context(), open, nil, paused))
	got, err := os.ReadFile(local)
	require(t, err)
	if !bytes.Equal(data, got) {
		t.Fatal("resumed file differs from remote source")
	}
}

func TestRemoveTransferKeepsSharedPartUntilLastOwner(t *testing.T) {
	for _, status := range []string{"running", "paused", "error"} {
		t.Run(status, func(t *testing.T) {
			s := New(nil)
			local := filepath.Join(t.TempDir(), "report")
			const remote = "/reports/report"
			part := DeterministicLocalPartPath(remote, local)
			require(t, os.WriteFile(part, []byte("later"), 0600))
			s.records["old"] = model.TransferRecord{TransferID: "old", SessionID: "a", Direction: "download",
				Status: "paused", RemotePath: remote, LocalPath: local}
			next := s.register(model.TransferProgress{TransferID: "next", SessionID: "b", Direction: "download",
				RemotePath: remote, LocalPath: local, Resumable: true}, func() {})
			if status == "paused" {
				require(t, s.Pause("next"))
				if err := s.complete(t.Context(), next, nil); !errors.Is(err, ErrTransferPaused) {
					t.Fatalf("pause: %v", err)
				}
			} else if status == "error" {
				_ = s.complete(t.Context(), next, errors.New("source unavailable"))
			}
			require(t, s.RemoveTransfer("old"))
			got, err := os.ReadFile(part)
			require(t, err)
			if string(got) != "later" {
				t.Fatalf("shared part changed: %q", got)
			}
			if status == "running" {
				if s.RemoveTransfer("next") == nil {
					t.Fatal("active download was removable")
				}
				return
			}
			s.records["different"] = model.TransferRecord{Direction: "download", Status: "paused",
				RemotePath: "/other/report", LocalPath: local}
			require(t, s.RemoveTransfer("next"))
			if _, err := os.Stat(part); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("last owner should clean up its staging file: %v", err)
			}
			require(t, s.RemoveTransfer("next"))
		})
	}
}

func TestRemoveTransferKeepsPausedBatchPartAfterRestart(t *testing.T) {
	dataDir, dest := t.TempDir(), t.TempDir()
	s := New(nil)
	s.SetDataDir(dataDir)
	local := filepath.Join(dest, "renamed", "report")
	require(t, os.MkdirAll(filepath.Dir(local), 0700))
	const remote = "/reports/report"
	part := DeterministicLocalPartPath(remote, local)
	require(t, os.WriteFile(part, []byte("batch"), 0600))
	s.records["old"] = model.TransferRecord{TransferID: "old", Direction: "download", Status: "error",
		RemotePath: remote, LocalPath: local}
	s.register(model.TransferProgress{TransferID: "batch", Direction: "download", RemotePath: "/reports",
		LocalPath: dest, ChildrenCount: 2}, func() {}, batchRoot{Remote: "/reports", LocalName: "renamed"})
	restored := New(nil)
	restored.SetDataDir(dataDir)
	require(t, restored.RemoveTransfer("old"))
	got, err := os.ReadFile(part)
	require(t, err)
	if string(got) != "batch" {
		t.Fatalf("batch part changed: %q", got)
	}
	again := New(nil)
	again.SetDataDir(dataDir)
	if records := again.ListTransfers(); len(records) != 1 || records[0].TransferID != "batch" || records[0].Status != "paused" {
		t.Fatalf("unexpected history: %+v", records)
	}
}

func TestRemoveTransferKeepsRunningBatchChildWithRenamedTarget(t *testing.T) {
	s := New(nil)
	dest := t.TempDir()
	local := filepath.Join(dest, "report (2)")
	const remote = "/reports/report"
	part := DeterministicLocalPartPath(remote, local)
	require(t, os.WriteFile(part, []byte("running"), 0600))
	s.records["old"] = model.TransferRecord{TransferID: "old", Direction: "download", Status: "paused",
		RemotePath: remote, LocalPath: local}
	s.register(model.TransferProgress{TransferID: "batch", Direction: "download", RemotePath: remote,
		LocalPath: dest, ChildrenCount: 2}, func() {}, batchRoot{Remote: remote})
	var slot int
	s.upsertChildRecord("batch", &slot, model.TransferRecord{TransferID: "batch#0", Direction: "download",
		Status: "running", RemotePath: remote, LocalPath: local})
	require(t, s.RemoveTransfer("old"))
	got, err := os.ReadFile(part)
	require(t, err)
	if string(got) != "running" {
		t.Fatalf("running child part changed: %q", got)
	}
}

func TestRemoveTransferRetainsRecordWhenCleanupFails(t *testing.T) {
	s := New(nil)
	local := filepath.Join(t.TempDir(), "report")
	const remote = "/reports/report"
	s.records["paused"] = model.TransferRecord{TransferID: "paused", Direction: "download", Status: "paused",
		RemotePath: remote, LocalPath: local}
	part := DeterministicLocalPartPath(remote, local)
	require(t, os.Mkdir(part, 0700))
	require(t, os.WriteFile(filepath.Join(part, "keep"), []byte("occupied"), 0600))
	if s.RemoveTransfer("paused") == nil {
		t.Fatal("failed cleanup reported success")
	}
	_, err := s.GetTransferRecord("paused")
	require(t, err)
}
