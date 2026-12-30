package app_test

import (
	"arcssh/internal/demo"
	"arcssh/internal/model"
	fileops "arcssh/internal/sftp"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

const reconnectTarget = demo.Home + "/handoff.txt"

func trustTransferFixture(t *testing.T, h *harness, cfg model.HostConfig) {
	t.Helper()
	pending := must(h.app.TestConnection(cfg))(t).HostKeyPending
	if pending == nil {
		t.Fatal("local fixture did not request initial trust")
	}
	check(t, h.app.RespondHostKey(pending.ChallengeID, true))
}

func pauseTransferFixture(t *testing.T, download bool) (*harness, model.SessionInfo, string) {
	t.Helper()
	var h *harness
	var paused atomic.Bool
	h = setupWithProgress(t, func(p model.TransferProgress) {
		if p.Status == "running" && paused.CompareAndSwap(false, true) {
			if err := h.app.SftpPauseTransfer(p.TransferID); err != nil {
				t.Error(err)
			}
		}
	})
	cfg := h.demo.Host("original", "")
	trustTransferFixture(t, h, cfg)
	host := must(h.app.SaveHost(cfg))(t)
	session := must(h.app.ConnectHost(host.ID))(t)
	var err error
	if download {
		check(t, h.app.SftpWriteText(session.SessionID, reconnectTarget, "original bytes"))
		_, err = h.app.SftpDownloadDialog(session.SessionID, reconnectTarget)
	} else {
		item := filepath.Join(t.TempDir(), "handoff.txt")
		check(t, os.WriteFile(item, []byte("original bytes"), 0600))
		_, err = h.app.SftpUploadPaths(session.SessionID, demo.Home, []string{item})
	}
	if !errors.Is(err, fileops.ErrTransferPaused) {
		t.Fatalf("expected pause, got %v", err)
	}
	records := must(h.app.SftpListTransfers())(t)
	if len(records) != 1 || records[0].Status != "paused" || records[0].HostID != host.ID || records[0].HostName != cfg.Name || records[0].HostName == cfg.Host {
		t.Fatalf("unexpected records: %+v", records)
	}
	return h, session, records[0].TransferID
}

func TestTransferResumeAfterReopen(t *testing.T) {
	for _, direction := range []string{"upload", "download"} {
		t.Run(direction, func(t *testing.T) {
			h, old, id := pauseTransferFixture(t, direction == "download")
			check(t, h.app.CloseSession(old.SessionID))
			alias := must(h.app.SaveHost(h.demo.Host("another profile", "")))(t)
			must(h.app.ConnectHost(alias.ID))(t)
			if err := h.app.SftpResumeTransfer(id); err == nil {
				t.Fatal("another saved profile was substituted")
			}
			next := must(h.app.ConnectHost(old.HostID))(t)
			check(t, h.app.SftpResumeTransfer(id))
			rec := must(h.app.SftpListTransfers())(t)[0]
			if rec.TransferID != id || rec.Status != "done" || rec.SessionID != next.SessionID || rec.HostID != old.HostID || rec.HostName != old.HostName {
				t.Fatalf("wrong ownership after resume: %+v", rec)
			}
			var got string
			if direction == "download" {
				got = string(must(os.ReadFile(rec.LocalPath))(t))
			} else {
				got = must(h.app.SftpReadText(next.SessionID, reconnectTarget))(t)
			}
			if got != "original bytes" {
				t.Fatalf("unexpected final bytes: %q", got)
			}
		})
	}
}

func TestTransferResumeRejectsChangedTarget(t *testing.T) {
	h, old, id := pauseTransferFixture(t, false)
	other := must(demo.Start(t.TempDir()))(t)
	t.Cleanup(func() { check(t, other.Close()) })
	cfg := other.Host("replacement", "")
	trustTransferFixture(t, h, cfg)
	cfg.ID = old.HostID
	must(h.app.SaveHost(cfg))(t)
	reused := must(h.app.ReconnectSession(old.SessionID, 80, 24))(t)
	if reused.SessionID != old.SessionID || reused.Port == old.Port {
		t.Fatal("fixture did not reuse the session ID for the replacement")
	}
	check(t, h.app.SftpWriteText(reused.SessionID, reconnectTarget, "do not replace"))
	err := h.app.SftpResumeTransfer(id)
	got := must(h.app.SftpReadText(reused.SessionID, reconnectTarget))(t)
	rec := must(h.app.GetTransfer(id))(t)
	if err == nil || got != "do not replace" || rec.Status != "paused" {
		t.Fatalf("resume on replaced endpoint: err=%v status=%s bytes=%q", err, rec.Status, got)
	}
}

func TestTransferResumeAfterSessionReplacement(t *testing.T) {
	var h *harness
	var replaced atomic.Bool
	h = setupWithProgress(t, func(p model.TransferProgress) {
		if p.Status == "running" && replaced.CompareAndSwap(false, true) {
			if _, err := h.app.ReconnectSession(p.SessionID, 80, 24); err != nil {
				t.Error(err)
			}
		}
	})
	cfg := h.demo.Host("original", "")
	trustTransferFixture(t, h, cfg)
	host := must(h.app.SaveHost(cfg))(t)
	session := must(h.app.ConnectHost(host.ID))(t)
	check(t, h.app.SftpWriteText(session.SessionID, reconnectTarget, "download after reconnect"))
	if _, err := h.app.SftpDownloadDialog(session.SessionID, reconnectTarget); err == nil {
		t.Fatal("a disconnected transfer reported success")
	}
	records := must(h.app.SftpListTransfers())(t)
	if len(records) != 1 || records[0].Status != "paused" || !records[0].Resumable {
		t.Fatalf("lost interrupted transfer: %+v", records)
	}
	check(t, h.app.SftpResumeTransfer(records[0].TransferID))
	if got := string(must(os.ReadFile(records[0].LocalPath))(t)); got != "download after reconnect" {
		t.Fatalf("resumed bytes=%q", got)
	}
}

func TestTransferResumePreservesLaterDestination(t *testing.T) {
	for _, direction := range []string{"upload", "download"} {
		t.Run(direction, func(t *testing.T) {
			h, original, id := pauseTransferFixture(t, direction == "download")
			check(t, h.app.CloseSession(original.SessionID))
			next := must(h.app.ConnectHost(original.HostID))(t)
			local := must(h.app.GetTransfer(id))(t).LocalPath
			if direction == "download" {
				check(t, os.WriteFile(local, []byte("later"), 0600))
			} else {
				check(t, h.app.SftpWriteText(next.SessionID, reconnectTarget, "later"))
			}
			err := h.app.SftpResumeTransfer(id)
			var got string
			if direction == "download" {
				got = string(must(os.ReadFile(local))(t))
			} else {
				got = must(h.app.SftpReadText(next.SessionID, reconnectTarget))(t)
			}
			if err == nil || got != "later" {
				t.Fatalf("overwrote later file: err=%v contents=%q", err, got)
			}
		})
	}
}

func TestTransferResumeSelectsOnlyOriginalOrUniqueSession(t *testing.T) {
	for _, keepOriginal := range []bool{true, false} {
		h, old, id := pauseTransferFixture(t, true)
		first := must(h.app.ConnectHost(old.HostID))(t)
		second := must(h.app.ConnectHost(old.HostID))(t)
		want := old.SessionID
		if !keepOriginal {
			check(t, h.app.CloseSession(old.SessionID))
			if err := h.app.SftpResumeTransfer(id); err == nil {
				t.Fatal("ambiguous connection was used")
			}
			if rec := must(h.app.GetTransfer(id))(t); rec.Status != "paused" || rec.SessionID != old.SessionID {
				t.Fatalf("ambiguous replacement changed original task: %+v", rec)
			}
			check(t, h.app.CloseSession(second.SessionID))
			want = first.SessionID
		}
		check(t, h.app.SftpResumeTransfer(id))
		if rec := must(h.app.GetTransfer(id))(t); rec.SessionID != want || rec.Status != "done" {
			t.Fatalf("unexpected session: %+v", rec)
		}
	}
}
