package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/pkg/sftp"
)

func TestUploadFirstPublication(t *testing.T) {
	for _, entry := range []string{"paths", "nested", "stream"} {
		for _, scenario := range []string{"new", "copy", "modified", "approved"} {
			if entry == "stream" && scenario == "copy" {
				continue
			}
			t.Run(entry+"/"+scenario, func(t *testing.T) {
				c := sftpFixture(t, func(*sftp.Handlers) {})
				dir := filepath.Join(t.TempDir(), "bundle")
				dst := testCwd
				if entry == "nested" {
					dir = filepath.Join(dir, "nested")
					dst += "/bundle/nested"
					require(t, c.MkdirAll(dst))
				}
				require(t, os.MkdirAll(dir, 0700))
				local := filepath.Join(dir, "report")
				data := bytes.Repeat([]byte("report"), 32<<10)
				require(t, os.WriteFile(local, data, 0600))
				original := dst + "/report"
				target := original
				if scenario != "new" {
					writeRemoteBytes(t, c, original, []byte("initial"))
				}
				action := ConflictOverwrite
				if scenario == "copy" {
					target = dst + "/report (1)"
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
							writeRemoteBytes(t, c, target, []byte("changed later"))
						}
					}
				})
				ctx := testTransferSession(t.Context(), "s", "peer")
				var err error
				if entry == "nested" {
					_, err = svc.UploadDirectoryWithPolicy(ctx, openTestTransfer(c), c.Remove, "s", testCwd, filepath.Dir(dir), ConflictAsk)
				} else if entry == "stream" {
					err = svc.UploadBytes(ctx, openTestTransfer(c), c.Remove, "s", original, bytes.NewReader(data), int64(len(data)))
				} else {
					_, err = svc.UploadPathsWithPolicy(ctx, openTestTransfer(c), c.Remove, "s", testCwd, []string{local}, ConflictAsk)
				}
				got := readTransferredBytes(t, c, target)
				records := svc.ListTransfers()
				if len(records) != 1 {
					t.Fatalf("expected one parent transfer, got %d", len(records))
				}
				if scenario == "approved" {
					if err != nil || records[0].Status != "done" || !bytes.Equal(got, data) {
						t.Fatalf("approved overwrite failed, status=%s bytes=%d err=%v", records[0].Status, len(got), err)
					}
				} else if !written || err == nil || records[0].Status != "error" || string(got) != "changed later" {
					t.Fatalf("concurrent write lost, status=%s bytes=%d err=%v", records[0].Status, len(got), err)
				}
				if scenario == "copy" {
					if src := readTransferredBytes(t, c, original); string(src) != "initial" {
						t.Fatal("original changed")
					}
				}
				if parts, err := c.Glob(dst + "/.arcssh-part-*"); err != nil || len(parts) != 0 {
					t.Fatalf("staging files left %v: %v", parts, err)
				}
			})
		}
	}
}

func TestUploadFirstDirectoryPublication(t *testing.T) {
	for _, change := range []string{"added", "unchanged"} {
		t.Run(change, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			const root = testCwd + "/bundle"
			nested := root + "/nested"
			require(t, c.MkdirAll(nested))
			writeRemoteBytes(t, c, nested+"/original", []byte("original"))
			dir := filepath.Join(t.TempDir(), "bundle")
			require(t, os.Mkdir(dir, 0700))
			data := bytes.Repeat([]byte("report"), 32<<10)
			require(t, os.WriteFile(filepath.Join(dir, "report"), data, 0600))
			written := false
			svc := New(func(event string, value any) {
				p, ok := value.(model.TransferProgress)
				if ok && p.Status == "running" && p.BytesDone > 0 && !written && change == "added" {
					written = true
					writeRemoteBytes(t, c, nested+"/later", []byte("added"))
				}
			})
			_, err := svc.UploadDirectoryWithPolicy(testTransferSession(t.Context(), "s", "peer"), openTestTransfer(c), c.Remove, "s", testCwd, dir, ConflictOverwrite)
			report := root + "/report"
			rec := svc.ListTransfers()[0]
			if change == "unchanged" {
				require(t, err)
				if got := readTransferredBytes(t, c, report); !bytes.Equal(got, data) || rec.Status != "done" {
					t.Fatalf("failed authorized replacement: status=%s bytes=%d err=%v", rec.Status, len(got), err)
				}
				if _, err := c.Stat(nested); !os.IsNotExist(err) {
					t.Error("original directory was not replaced")
				}
				return
			}
			if !written || err == nil || rec.Status != "error" || rec.BytesDone != 0 {
				t.Errorf("replaced directory after concurrent addition: written=%t err=%v status=%s bytes=%d", written, err, rec.Status, rec.BytesDone)
			}
			for name, want := range map[string]string{"original": "original", "later": "added"} {
				if got := readTransferredBytes(t, c, nested+"/"+name); string(got) != want {
					t.Errorf("lost %s, got %q err=%v", name, got, err)
				}
			}
			if _, err := c.Stat(report); !os.IsNotExist(err) {
				t.Error("published a rejected replacement")
			}
			if children := svc.ListTransferChildren(rec.TransferID); len(children) != 1 || children[0].Status == "done" || children[0].BytesDone != 0 {
				t.Fatalf("incorrect child state after rejected replacement: %+v", children)
			}
		})
	}
}
