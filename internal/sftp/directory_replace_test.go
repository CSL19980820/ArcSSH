package sftp

import (
	"arcssh/internal/model"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pkg/sftp"
)

type failedFolderReads struct{ sftp.FileReader }

func (r failedFolderReads) Fileread(*sftp.Request) (io.ReaderAt, error) {
	return nil, os.ErrPermission
}

func TestDirectoryOverwriteFailureKeepsOriginal(t *testing.T) {
	for _, policy := range []string{"", ConflictOverwrite, ConflictMerge} {
		t.Run("download-"+policy, func(t *testing.T) {
			c := sftpFixture(t, func(h *sftp.Handlers) { h.FileGet = failedFolderReads{h.FileGet} })
			s := New(nil)
			require(t, c.MkdirAll(testCwd+"/copy"))
			writeRemoteBytes(t, c, testCwd+"/copy/new", []byte("new"))
			local := t.TempDir()
			require(t, os.Mkdir(filepath.Join(local, "copy"), 0700))
			original := filepath.Join(local, "copy", "original")
			require(t, os.WriteFile(original, []byte("original"), 0600))
			err := s.DownloadPathsWithPolicy(t.Context(), openTestTransfer(c), "test", []string{testCwd + "/copy"}, local, policy)
			if err == nil {
				t.Fatal("expected read failure")
			}
			if got, readErr := os.ReadFile(original); readErr != nil || string(got) != "original" {
				t.Errorf("failed download (%v) lost existing sibling file: %v", err, readErr)
			}
		})
		t.Run("upload-"+policy, func(t *testing.T) {
			c := sftpFixture(t, func(h *sftp.Handlers) { h.FilePut = denyStage{h.FilePut} })
			s := New(nil)
			local := filepath.Join(t.TempDir(), "copy")
			require(t, os.Mkdir(local, 0700))
			require(t, os.WriteFile(filepath.Join(local, "new"), []byte("new"), 0600))
			require(t, c.MkdirAll(testCwd+"/copy"))
			original := testCwd + "/copy/original"
			writeRemoteBytes(t, c, original, []byte("original"))
			_, err := s.UploadDirectoryWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, local, policy)
			if err == nil {
				t.Fatal("expected write failure")
			}
			if got := readTransferredBytes(t, c, original); string(got) != "original" {
				t.Errorf("failed upload (%v) changed existing sibling file: %q", err, got)
			}
		})
	}
}

func TestDirectoryOverwriteRestart(t *testing.T) {
	for _, direction := range []string{"download", "upload"} {
		t.Run(direction, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			dataDir, parent := t.TempDir(), t.TempDir()
			root := filepath.Join(parent, "copy")
			remote := testCwd + "/copy"
			require(t, os.MkdirAll(root, 0700))
			require(t, c.MkdirAll(remote))
			var svc *Service
			var paused string
			svc = New(func(event string, payload any) {
				p, ok := payload.(model.TransferProgress)
				if ok && event == "sftp:progress" && p.Status == "running" && paused == "" {
					paused = p.TransferID
					require(t, svc.Pause(paused))
				}
			})
			svc.SetDataDir(dataDir)
			old := []byte("original")
			var err error
			if direction == "download" {
				require(t, os.WriteFile(filepath.Join(root, "old"), old, 0600))
				require(t, c.MkdirAll(remote+"/sub"))
				writeRemoteBytes(t, c, remote+"/sub/new", []byte("new"))
				err = svc.DownloadPathsWithPolicy(t.Context(), openTestTransfer(c), "test", []string{remote}, parent, ConflictOverwrite)
				got, readErr := os.ReadFile(filepath.Join(root, "old"))
				require(t, readErr)
				if string(got) != string(old) {
					t.Fatal("changed original")
				}
			} else {
				writeRemoteBytes(t, c, remote+"/old", old)
				require(t, os.MkdirAll(filepath.Join(root, "sub"), 0700))
				require(t, os.WriteFile(filepath.Join(root, "sub", "new"), []byte("new"), 0600))
				_, err = svc.UploadDirectoryWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, root, ConflictOverwrite)
				if string(readTransferredBytes(t, c, remote+"/old")) != string(old) {
					t.Fatal("changed original")
				}
			}
			if !errors.Is(err, ErrTransferPaused) {
				t.Fatalf("pause: %v", err)
			}

			restarted := New(nil)
			restarted.SetDataDir(dataDir)
			require(t, restarted.ResumeTransfer(t.Context(), openTestTransfer(c), c.Remove, paused))
			record, err := restarted.GetTransferRecord(paused)
			require(t, err)
			if record.Status != "done" || record.Error != "" {
				t.Fatalf("record: %+v", record)
			}
			if direction == "download" {
				got, readErr := os.ReadFile(filepath.Join(root, "sub", "new"))
				require(t, readErr)
				if string(got) != "new" {
					t.Fatalf("downloaded %q", got)
				}
				if _, err := os.Stat(filepath.Join(root, "old")); !os.IsNotExist(err) {
					t.Fatalf("old file survived overwrite: %v", err)
				}
				all, err := os.ReadDir(parent)
				require(t, err)
				if len(all) != 1 || all[0].Name() != "copy" {
					t.Fatalf("temporary directories remain: %v", all)
				}
			} else {
				if string(readTransferredBytes(t, c, remote+"/sub/new")) != "new" {
					t.Fatal("wrong content")
				}
				if _, err := c.Stat(remote + "/old"); !os.IsNotExist(err) {
					t.Fatalf("old file survived overwrite: %v", err)
				}
				all, err := c.ReadDir(testCwd)
				require(t, err)
				for _, item := range all {
					if strings.HasPrefix(item.Name(), ".arcssh-dir-") {
						t.Fatalf("temporary directory remains %s", item.Name())
					}
				}
			}
		})
	}
}

func TestDirectoryPublishRollback(t *testing.T) {
	for _, rollbackFails := range []bool{false, true} {
		root := filepath.Join(t.TempDir(), "target")
		require(t, os.Mkdir(root, 0700))
		require(t, os.WriteFile(filepath.Join(root, "old"), []byte("old"), 0600))
		swap, err := stageLocalDirectory(root)
		require(t, err)
		backup := swap.stage + ".old"
		swap.rename = func(from, to string) error {
			if from == swap.stage || (from == backup && rollbackFails) {
				return os.ErrPermission
			}
			return os.Rename(from, to)
		}
		err = swap.publish(&model.TransferProgress{})
		swap.discard()
		if !errors.Is(err, os.ErrPermission) {
			t.Fatalf("expected rename failure: %v", err)
		}
		original := root
		if rollbackFails {
			if !strings.Contains(err.Error(), filepath.Base(backup)) {
				t.Fatal("missing backup location")
			}
			original = backup
		}
		got, readErr := os.ReadFile(filepath.Join(original, "old"))
		require(t, readErr)
		if string(got) != "old" {
			t.Fatal("lost original")
		}
	}
}

func TestLegacyEmptyDirectoryIsNotASingleFile(t *testing.T) {
	legacy := model.TransferRecord{
		RemotePath: "/home/files", LocalPath: t.TempDir(), FileName: formatFolderTaskName("files", 0, 0),
	}
	if !isLegacyBatchDownload(legacy) {
		t.Error("legacy directory should require re-selection")
	}
	legacy.RemotePath += " (空目录)"
	if isLegacyBatchDownload(legacy) {
		t.Error("regular file with a similar name must remain resumable")
	}
}

func TestDirectorySameNameSelection(t *testing.T) {
	for _, folder := range []bool{false, true} {
		c := sftpFixture(t, func(*sftp.Handlers) {})
		dir := t.TempDir()
		s := New(nil)
		paths := []string{testCwd + "/a/data", testCwd + "/b/data"}
		suffix := ""
		if folder {
			suffix = "/item"
			require(t, os.Mkdir(filepath.Join(dir, "data"), 0700))
		}
		for _, remote := range paths {
			target := remote + suffix
			require(t, c.MkdirAll(path.Dir(target)))
			writeRemoteBytes(t, c, target, []byte(remote))
		}
		require(t, s.DownloadPathsWithPolicy(t.Context(), openTestTransfer(c), "test", paths, dir, ConflictOverwrite))
		for i, name := range []string{"data", "data (1)"} {
			got, err := os.ReadFile(filepath.Join(dir, name+suffix))
			if err != nil || string(got) != paths[i] {
				t.Errorf("folder=%v %s got %q, %v", folder, name, got, err)
			}
		}
	}
}

func TestDirectoryFailedPublishDoesNotReportChildrenDone(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	dir := t.TempDir()
	old := filepath.Join(dir, "folder")
	require(t, os.Mkdir(old, 0700))
	require(t, c.MkdirAll(testCwd+"/folder"))
	writeRemoteBytes(t, c, testCwd+"/folder/item", []byte("new"))
	var id string
	s := New(func(event string, payload any) {
		p, ok := payload.(model.TransferProgress)
		if ok && p.Status == "running" && p.FileName == formatFolderTaskName("folder", 1, 1) && id == "" {
			id = p.TransferID
			if err := os.Rename(old, old+".moved"); err != nil {
				t.Error(err)
			}
		}
	})
	err := s.DownloadPathsWithPolicy(t.Context(), openTestTransfer(c), "test", []string{testCwd + "/folder"}, dir, ConflictOverwrite)
	if err == nil || id == "" {
		t.Fatalf("expected failure after staging %q: %v", id, err)
	}
	items := s.ListTransferChildren(id)
	if len(items) != 1 || items[0].Status != "error" || items[0].BytesDone != 0 || items[0].Error == "" {
		t.Fatalf("child after failed publish: %+v", items)
	}
}
