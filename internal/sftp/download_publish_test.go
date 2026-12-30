package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

func TestDownloadFirstPublication(t *testing.T) {
	for _, entry := range []string{"direct", "paths", "nested"} {
		for _, scenario := range []string{"new", "copy", "modified", "approved"} {
			t.Run(entry+"/"+scenario, func(t *testing.T) {
				c := sftpFixture(t, func(*sftp.Handlers) {})
				const root = testCwd + "/bundle"
				const remote = root + "/nested/report"
				require(t, c.MkdirAll(root+"/nested"))
				data := bytes.Repeat([]byte("report"), 32<<10)
				writeRemoteBytes(t, c, remote, data)
				dir := t.TempDir()
				dst := dir
				if entry == "nested" {
					dst = filepath.Join(dir, "bundle", "nested")
					require(t, os.MkdirAll(dst, 0700))
				}
				original := filepath.Join(dst, "report")
				target := original
				if scenario != "new" {
					require(t, os.WriteFile(original, []byte("initial"), 0600))
					earlier := time.Unix(1700000000, 0)
					require(t, os.Chtimes(original, earlier, earlier))
				}
				action := ConflictOverwrite
				if scenario == "copy" {
					target = filepath.Join(dst, "report (1)")
					action = ConflictKeepBoth
				}
				var svc *Service
				written := false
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
						if p.Status == "running" && p.BytesDone > 0 && !written && scenario != "approved" {
							written = true
							// Same length as the authorized original, but a newer timestamp.
							if err := os.WriteFile(target, []byte("changed"), 0600); err != nil {
								t.Error(err)
							}
						}
					}
				})
				ctx := testTransferSession(t.Context(), "s", "peer")
				var err error
				switch entry {
				case "direct":
					err = svc.DownloadToPathWithPolicy(ctx, openTestTransfer(c), "s", remote, original, ConflictAsk)
				case "paths":
					err = svc.DownloadPathsWithPolicy(ctx, openTestTransfer(c), "s", []string{remote}, dir, ConflictAsk)
				case "nested":
					err = svc.DownloadPathsWithPolicy(ctx, openTestTransfer(c), "s", []string{root}, dir, ConflictAsk)
				}
				got, readErr := os.ReadFile(target)
				require(t, readErr)
				records := svc.ListTransfers()
				if len(records) != 1 {
					t.Fatalf("expected one parent transfer, got %d", len(records))
				}
				if scenario == "approved" {
					if err != nil || records[0].Status != "done" || !bytes.Equal(got, data) {
						t.Fatalf("approved overwrite failed, status=%s bytes=%d err=%v", records[0].Status, len(got), err)
					}
				} else if !written || err == nil || records[0].Status != "error" || string(got) != "changed" {
					t.Fatalf("concurrent write lost, status=%s bytes=%d err=%v", records[0].Status, len(got), err)
				}
				if scenario == "copy" {
					if src, err := os.ReadFile(original); err != nil || string(src) != "initial" {
						t.Fatalf("replaced the original: %q err=%v", src, err)
					}
				}
				if parts, err := filepath.Glob(filepath.Join(dst, ".arcssh-part-*")); err != nil || len(parts) != 0 {
					t.Fatalf("unexpected staging files: %v, %v", parts, err)
				}
			})
		}
	}
}

func TestDownloadFirstDirectoryPublication(t *testing.T) {
	for _, change := range []string{"added", "unchanged"} {
		t.Run(change, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			const root = testCwd + "/bundle"
			require(t, c.Mkdir(root))
			data := bytes.Repeat([]byte("report"), 32<<10)
			writeRemoteBytes(t, c, root+"/report", data)
			dir := t.TempDir()
			nested := filepath.Join(dir, "bundle", "nested")
			require(t, os.MkdirAll(nested, 0700))
			require(t, os.WriteFile(filepath.Join(nested, "original"), []byte("original"), 0600))
			written := false
			svc := New(func(event string, value any) {
				p, ok := value.(model.TransferProgress)
				if ok && p.Status == "running" && p.BytesDone > 0 && !written && change == "added" {
					written = true
					if err := os.WriteFile(filepath.Join(nested, "later"), []byte("added"), 0600); err != nil {
						t.Error(err)
					}
				}
			})
			err := svc.DownloadPathsWithPolicy(testTransferSession(t.Context(), "s", "peer"), openTestTransfer(c), "s", []string{root}, dir, ConflictOverwrite)
			report := filepath.Join(dir, "bundle", "report")
			rec := svc.ListTransfers()[0]
			if change == "unchanged" {
				require(t, err)
				if got, err := os.ReadFile(report); err != nil || !bytes.Equal(got, data) || rec.Status != "done" {
					t.Fatalf("failed authorized replacement: status=%s bytes=%d err=%v", rec.Status, len(got), err)
				}
				if _, err := os.Stat(nested); !os.IsNotExist(err) {
					t.Error("original directory was not replaced")
				}
				return
			}
			if !written || err == nil || rec.Status != "error" || rec.BytesDone != 0 {
				t.Errorf("replaced directory after concurrent addition: written=%t err=%v status=%s bytes=%d", written, err, rec.Status, rec.BytesDone)
			}
			for name, want := range map[string]string{"original": "original", "later": "added"} {
				if got, err := os.ReadFile(filepath.Join(nested, name)); err != nil || string(got) != want {
					t.Errorf("lost %s, got %q err=%v", name, got, err)
				}
			}
			if _, err := os.Stat(report); !os.IsNotExist(err) {
				t.Error("published a rejected replacement")
			}
			if children := svc.ListTransferChildren(rec.TransferID); len(children) != 1 || children[0].Status == "done" || children[0].BytesDone != 0 {
				t.Fatalf("incorrect child state after rejected replacement: %+v", children)
			}
		})
	}
}
