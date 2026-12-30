package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/pkg/sftp"
)

func TestDownloadNestedCopyReservesSiblingName(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	const root = testCwd + "/bundle"
	require(t, c.MkdirAll(root+"/nested"))
	writeRemoteBytes(t, c, root+"/nested/report", []byte("copy"))
	writeRemoteBytes(t, c, root+"/nested/report (1)", []byte("sibling"))
	dir := t.TempDir()
	nested := filepath.Join(dir, "bundle", "nested")
	require(t, os.MkdirAll(nested, 0700))
	require(t, os.WriteFile(filepath.Join(nested, "report"), []byte("original"), 0600))
	var svc *Service
	svc = New(func(event string, value any) {
		if event == "sftp:conflict" {
			item := value.(model.SftpConflictItem)
			action := ConflictKeepBoth
			if item.IsDir {
				action = ConflictMerge
			}
			if err := svc.ResolveConflict(item.TransferID, action, false); err != nil {
				t.Error(err)
			}
		}
	})
	svc.latchSerialMode(c)
	require(t, svc.DownloadPathsWithPolicy(testTransferSession(t.Context(), "s", "peer"), openTestTransfer(c), "s", []string{root}, dir, ConflictAsk))
	for name, want := range map[string]string{"report": "original", "report (1)": "sibling", "report (2)": "copy"} {
		got, err := os.ReadFile(filepath.Join(nested, name))
		if err != nil || string(got) != want {
			t.Errorf("downloaded %s=%q want=%q, err=%v", name, got, want, err)
		}
	}
}

func TestDownloadNestedDecisionAfterRestart(t *testing.T) {
	for _, scenario := range []string{"copy", "overwrite", "completed-copy", "skip", "completed", "new-local", "new-sibling", "changed-source", "changed-target"} {
		t.Run(scenario, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			const root = testCwd + "/bundle"
			require(t, c.MkdirAll(root+"/nested"))
			data := bytes.Repeat([]byte("original payload"), 32<<10)
			writeRemoteBytes(t, c, root+"/nested/a", data)
			writeRemoteBytes(t, c, root+"/nested/b", []byte("second"))
			dir, history := t.TempDir(), t.TempDir()
			nested := filepath.Join(dir, "bundle", "nested")
			require(t, os.MkdirAll(nested, 0700))
			original := filepath.Join(nested, "a")
			copyPath := filepath.Join(nested, "a (1)")
			if scenario != "completed" && scenario != "changed-source" {
				require(t, os.WriteFile(original, []byte("original"), 0600))
			}
			action := ConflictKeepBoth
			if scenario == "overwrite" || scenario == "changed-target" {
				action = ConflictOverwrite
			} else if scenario == "skip" {
				action = ConflictSkip
			}
			var svc *Service
			var id string
			svc = New(func(event string, value any) {
				switch event {
				case "sftp:conflict":
					item := value.(model.SftpConflictItem)
					decision := action
					if item.IsDir {
						decision = ConflictMerge
					}
					if err := svc.ResolveConflict(item.TransferID, decision, false); err != nil {
						t.Error(err)
					}
				case "sftp:progress":
					p := value.(model.TransferProgress)
					stop := p.FileName == formatFolderTaskName("bundle", 1, 2)
					switch scenario {
					case "copy", "overwrite", "new-local", "new-sibling", "changed-target":
						stop = p.BytesDone > 0
					}
					if p.Status == "running" && stop && id == "" {
						id = p.TransferID
						if err := svc.Pause(id); err != nil {
							t.Error(err)
						}
					}
				}
			})
			svc.latchSerialMode(c)
			svc.SetDataDir(history)
			err := svc.DownloadPathsWithPolicy(testTransferSession(t.Context(), "old", "peer"), openTestTransfer(c), "old", []string{root}, dir, ConflictAsk)
			if !errors.Is(err, ErrTransferPaused) {
				t.Fatalf("pause: %v", err)
			}
			if scenario == "copy" || scenario == "skip" {
				require(t, os.Rename(original, original+".saved"))
			}
			switch scenario {
			case "new-local":
				require(t, os.WriteFile(copyPath, []byte("local addition"), 0600))
			case "new-sibling":
				writeRemoteBytes(t, c, root+"/nested/a (1)", []byte("new sibling"))
			case "changed-source":
				writeRemoteBytes(t, c, root+"/nested/a", []byte("changed source"))
			case "changed-target":
				require(t, os.WriteFile(original, []byte("changed destination"), 0600))
			}
			prompts := 0
			svc = New(func(event string, value any) {
				if event == "sftp:conflict" {
					prompts++
					item := value.(model.SftpConflictItem)
					expectedPath := original
					if scenario == "new-local" {
						expectedPath = copyPath
					}
					if item.DstPath != expectedPath {
						t.Errorf("prompt target=%q, want=%q", item.DstPath, expectedPath)
					}
					if scenario == "changed-target" || scenario == "changed-source" {
						action = ConflictSkip
					}
					if err := svc.ResolveConflict(item.TransferID, action, false); err != nil {
						t.Error(err)
					}
				}
			})
			svc.latchSerialMode(c)
			svc.SetDataDir(history)
			require(t, svc.ResumeTransfer(testTransferSession(t.Context(), "new", "peer"), openTestTransfer(c), c.Remove, id))
			wantPrompts := 0
			if scenario == "new-local" || scenario == "changed-target" || scenario == "changed-source" {
				wantPrompts = 1
			}
			if prompts != wantPrompts {
				t.Errorf("got %d prompts after restart, want %d", prompts, wantPrompts)
			}
			if _, kept := svc.resumeState[id]; kept {
				t.Error("kept download history after completion")
			}
			if got, err := os.ReadFile(filepath.Join(nested, "b")); err != nil || string(got) != "second" {
				t.Fatalf("second file=%q, err=%v", got, err)
			}
			if scenario == "copy" || scenario == "skip" {
				if _, err := os.Stat(original); !os.IsNotExist(err) {
					t.Error("recreated a path the user did not choose")
				}
			}
			switch scenario {
			case "skip":
				return
			case "new-local":
				if got, err := os.ReadFile(copyPath); err != nil || string(got) != "local addition" {
					t.Fatalf("replaced later local file: %q, %v", got, err)
				}
				if got, err := os.ReadFile(filepath.Join(nested, "a (2)")); err != nil || !bytes.Equal(got, data) {
					t.Fatalf("wrong second copy: %d bytes, %v", len(got), err)
				}
				return
			case "new-sibling":
				if got, err := os.ReadFile(filepath.Join(nested, "a (1) (1)")); err != nil || string(got) != "new sibling" {
					t.Fatalf("lost new sibling: %q, %v", got, err)
				}
			case "changed-target":
				data = []byte("changed destination")
			}
			expected := original
			if scenario == "copy" || scenario == "completed-copy" || scenario == "new-sibling" {
				expected = copyPath
			}
			if got, err := os.ReadFile(expected); err != nil || !bytes.Equal(got, data) {
				t.Errorf("wrong delivery to %s, bytes=%d err=%v", filepath.Base(expected), len(got), err)
			}
			if _, err := os.Stat(filepath.Join(nested, "a (2)")); !os.IsNotExist(err) {
				t.Error("duplicated the completed copy")
			}
		})
	}
}

func TestDownloadNestedSeparateDirectories(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	const root = testCwd + "/bundle"
	dir, history := t.TempDir(), t.TempDir()
	for _, sub := range []string{"left", "right"} {
		require(t, c.MkdirAll(root+"/"+sub))
		writeRemoteBytes(t, c, root+"/"+sub+"/report", []byte(sub))
		local := filepath.Join(dir, "bundle", sub)
		require(t, os.MkdirAll(local, 0700))
		require(t, os.WriteFile(filepath.Join(local, "report"), []byte("original"), 0600))
	}
	var svc *Service
	var id string
	svc = New(func(event string, value any) {
		switch event {
		case "sftp:conflict":
			item := value.(model.SftpConflictItem)
			action := ConflictSkip
			if item.IsDir {
				action = ConflictMerge
			} else if item.SrcPath == root+"/left/report" {
				action = ConflictKeepBoth
			}
			if err := svc.ResolveConflict(item.TransferID, action, false); err != nil {
				t.Error(err)
			}
		case "sftp:progress":
			p := value.(model.TransferProgress)
			if p.Status == "running" && p.FileName == formatFolderTaskName("bundle", 2, 2) && id == "" {
				id = p.TransferID
				if err := svc.Pause(id); err != nil {
					t.Error(err)
				}
			}
		}
	})
	svc.SetDataDir(history)
	if err := svc.DownloadPathsWithPolicy(testTransferSession(t.Context(), "old", "peer"), openTestTransfer(c), "old", []string{root}, dir, ConflictAsk); !errors.Is(err, ErrTransferPaused) {
		t.Fatalf("pause: %v", err)
	}
	svc.ClearCompletedTransfers()
	writeRemoteBytes(t, c, root+"/earlier", []byte("new"))
	svc = New(func(event string, value any) {
		if event == "sftp:conflict" {
			t.Error("redelivered a completed or skipped file")
			if err := svc.ResolveConflict(value.(model.SftpConflictItem).TransferID, ConflictSkip, false); err != nil {
				t.Error(err)
			}
		}
	})
	svc.SetDataDir(history)
	require(t, svc.ResumeTransfer(testTransferSession(t.Context(), "new", "peer"), openTestTransfer(c), c.Remove, id))
	for name, want := range map[string]string{"left/report": "original", "left/report (1)": "left", "right/report": "original", "earlier": "new"} {
		got, err := os.ReadFile(filepath.Join(dir, "bundle", name))
		if err != nil || string(got) != want {
			t.Fatalf("%s got=%q want=%q err=%v", name, got, want, err)
		}
	}
	rec := svc.records[id]
	if rec.BytesDone != int64(len("left")+len("new")) || rec.BytesDone != rec.BytesTotal || rec.Status != "done" || rec.ChildrenCount != 3 {
		t.Fatalf("wrong totals: %+v", rec)
	}
	children := svc.ListTransferChildren(id)
	wantDone := map[string]int64{"left/report (1)": 4, "right/report": 0, "earlier": 3}
	for _, child := range children {
		name, err := filepath.Rel(filepath.Join(dir, "bundle"), child.LocalPath)
		require(t, err)
		key := filepath.ToSlash(name)
		if expected, ok := wantDone[key]; !ok || child.Status != "done" || child.BytesDone != expected {
			t.Fatalf("unexpected child %q: %+v", key, child)
		}
		delete(wantDone, key)
	}
	if len(wantDone) != 0 {
		t.Fatalf("missing children %v", wantDone)
	}
	svc.ClearCompletedTransfers()
	again := New(nil)
	again.SetDataDir(history)
	if len(svc.ListTransferChildren(id)) != 0 || len(again.ListTransfers()) != 0 || len(again.resumeState) != 0 {
		t.Fatal("clearing completed items retained child rows or download decisions")
	}
}

func TestDownloadNestedProtectCopyWhileWriting(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	const root = testCwd + "/bundle"
	require(t, c.MkdirAll(root+"/nested"))
	writeRemoteBytes(t, c, root+"/nested/report", bytes.Repeat([]byte("report"), 32<<10))
	dir := t.TempDir()
	nested := filepath.Join(dir, "bundle", "nested")
	require(t, os.MkdirAll(nested, 0700))
	require(t, os.WriteFile(filepath.Join(nested, "report"), []byte("original"), 0600))
	copyPath := filepath.Join(nested, "report (1)")
	var svc *Service
	written := false
	svc = New(func(event string, value any) {
		switch event {
		case "sftp:conflict":
			item := value.(model.SftpConflictItem)
			action := ConflictKeepBoth
			if item.IsDir {
				action = ConflictMerge
			}
			if err := svc.ResolveConflict(item.TransferID, action, false); err != nil {
				t.Error(err)
			}
		case "sftp:progress":
			p := value.(model.TransferProgress)
			if p.Status == "running" && p.BytesDone > 0 && !written {
				written = true
				if err := os.WriteFile(copyPath, []byte("concurrent"), 0600); err != nil {
					t.Error(err)
				}
			}
		}
	})
	err := svc.DownloadPathsWithPolicy(testTransferSession(t.Context(), "old", "peer"), openTestTransfer(c), "old", []string{root}, dir, ConflictAsk)
	got, readErr := os.ReadFile(copyPath)
	if !written || err == nil || string(got) != "concurrent" || readErr != nil {
		t.Fatalf("overwrote a concurrently created copy: bytes=%d err=%v readErr=%v", len(got), err, readErr)
	}
}

func BenchmarkDownloadHistory10000(b *testing.B) {
	const n = 10000
	dir := b.TempDir()
	target := filepath.Join(dir, "metadata")
	if err := os.WriteFile(target, []byte("data"), 0600); err != nil {
		b.Fatal(err)
	}
	info, err := os.Lstat(target)
	if err != nil {
		b.Fatal(err)
	}
	jobs := make([]plannedDownload, n)
	for i := range jobs {
		name := fmt.Sprintf("entry-%d.sql", i)
		jobs[i] = plannedDownload{remote: "/remote/project/files/" + name, local: filepath.Join(dir, name), size: 4, mtime: 1700000000}
	}
	svc := New(nil)
	file, err := os.Open(target)
	if err != nil {
		b.Fatal(err)
	}
	defer file.Close()
	b.Run("handle-attributes", func(b *testing.B) {
		for b.Loop() {
			for range jobs {
				if _, err := file.Stat(); err != nil {
					b.Fatal(err)
				}
			}
		}
	})
	b.Run("local-attributes", func(b *testing.B) {
		for b.Loop() {
			for range jobs {
				if _, err := os.Lstat(target); err != nil {
					b.Fatal(err)
				}
			}
		}
	})
	b.Run("receipts", func(b *testing.B) {
		for b.Loop() {
			for i := range jobs {
				jobs[i].delivered = jobs[i].version(jobs[i].local, info)
			}
		}
	})
	for i := range jobs {
		jobs[i].delivered = jobs[i].version(jobs[i].local, info)
	}
	svc.rememberDownloads("test", jobs)
	h := svc.resumeState["test"].Downloads
	encoded, err := json.Marshal(h)
	if err != nil {
		b.Fatal(err)
	}
	b.Run("snapshot", func(b *testing.B) {
		for b.Loop() {
			svc.rememberDownloads("test", jobs)
		}
		b.ReportMetric(float64(len(encoded)), "json-bytes")
	})
	b.Run("restore", func(b *testing.B) {
		for b.Loop() {
			if err := h.restore(jobs, nil, nil, nil); err != nil {
				b.Fatal(err)
			}
		}
	})
}
