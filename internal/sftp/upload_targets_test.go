package sftp

import (
	"arcssh/internal/model"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"

	"github.com/pkg/sftp"
)

func localUploadSource(t *testing.T, name, content string) string {
	t.Helper()
	local := filepath.Join(t.TempDir(), name)
	require(t, os.MkdirAll(filepath.Dir(local), 0700))
	require(t, os.WriteFile(local, []byte(content), 0600))
	return local
}

func checkUploadTargets(t *testing.T, c *sftp.Client, uploaded []string, want []string, contents ...string) {
	t.Helper()
	paths := make([]string, len(want))
	for i, name := range want {
		paths[i] = testCwd + "/" + name
	}
	if !slices.Equal(uploaded, paths) {
		t.Fatalf("uploaded=%q, want %q", uploaded, paths)
	}
	for i, remote := range paths {
		if got := string(readTransferredBytes(t, c, remote)); got != contents[i] {
			t.Fatalf("%s contains %q, want %q", remote, got, contents[i])
		}
	}
}

func TestUploadSelectionReservesExplicitNames(t *testing.T) {
	for _, policy := range []string{"", ConflictOverwrite, ConflictMerge, ConflictKeepBoth} {
		t.Run("files-"+policy, func(t *testing.T) {
			counter := &countingLister{}
			c := sftpFixture(t, func(h *sftp.Handlers) {
				counter.FileLister = h.FileList
				h.FileList = counter
			})
			const taken = testCwd + "/log (2).tar.gz"
			writeRemoteBytes(t, c, taken, []byte("old"))
			paths := []string{
				localUploadSource(t, "log.tar.gz", "one"),
				localUploadSource(t, "log.tar.gz", "two"),
				localUploadSource(t, "log (1).tar.gz", "explicit"),
			}
			got, err := New(nil).UploadPathsWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, paths, policy)
			require(t, err)
			if counter.readDirCalls.Load() != 1 || counter.lstatCalls.Load() != 0 {
				t.Fatalf("readDir=%d lstat=%d", counter.readDirCalls.Load(), counter.lstatCalls.Load())
			}
			checkUploadTargets(t, c, got, []string{"log.tar.gz", "log (3).tar.gz", "log (1).tar.gz"}, "one", "two", "explicit")
			if string(readTransferredBytes(t, c, taken)) != "old" {
				t.Fatal("existing copy was overwritten")
			}
		})
		t.Run("folders-"+policy, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			first := filepath.Dir(localUploadSource(t, "bundle/item", "first"))
			second := filepath.Dir(localUploadSource(t, "bundle/item", "second"))
			require(t, os.MkdirAll(filepath.Join(second, "sub", "empty"), 0700))
			third := localUploadSource(t, "bundle (1)", "explicit")
			got, err := New(nil).UploadPathsWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, []string{first, second, third}, policy)
			require(t, err)
			checkUploadTargets(t, c, got, []string{"bundle/item", "bundle (2)/item", "bundle (1)"}, "first", "second", "explicit")
			info, err := c.Stat(testCwd + "/bundle (2)/sub/empty")
			if err != nil || !info.IsDir() {
				t.Fatalf("empty child not kept in second folder: %v", err)
			}
		})
	}
}

func TestUploadKeepBothAvoidsSelectedCopy(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	writeRemoteBytes(t, c, testCwd+"/a.txt", []byte("old"))
	paths := []string{localUploadSource(t, "a.txt", "one"), localUploadSource(t, "a (1).txt", "two")}
	got, err := New(nil).UploadPathsWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, paths, ConflictKeepBoth)
	require(t, err)
	checkUploadTargets(t, c, got, []string{"a (2).txt", "a (1).txt"}, "one", "two")
	if string(readTransferredBytes(t, c, testCwd+"/a.txt")) != "old" {
		t.Fatal("keep-both overwrote original")
	}
}

func TestUploadMixedRoots(t *testing.T) {
	for _, folderFirst := range []bool{true, false} {
		c := sftpFixture(t, func(*sftp.Handlers) {})
		file := localUploadSource(t, "bundle", "single")
		folder := filepath.Dir(localUploadSource(t, "bundle/nested", "child"))
		paths := []string{file, folder}
		want := []string{"bundle", "bundle (1)/nested"}
		contents := []string{"single", "child"}
		if folderFirst {
			slices.Reverse(paths)
			slices.Reverse(contents)
			want = []string{"bundle/nested", "bundle (1)"}
		}
		got, err := New(nil).UploadPaths(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, paths)
		require(t, err)
		checkUploadTargets(t, c, got, want, contents...)
	}
}

func TestUploadKeepBothInsideRenamedTree(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	require(t, c.MkdirAll(testCwd+"/bundle"))
	writeRemoteBytes(t, c, testCwd+"/bundle/a", []byte("old"))
	first := filepath.Dir(localUploadSource(t, "bundle/a", "first"))
	second := filepath.Dir(localUploadSource(t, "bundle/a (1)", "second"))
	got, err := New(nil).UploadPathsWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, []string{first, second}, ConflictKeepBoth)
	require(t, err)
	checkUploadTargets(t, c, got, []string{"bundle/a (1)", "bundle (1)/a (1)"}, "first", "second")
}

type failFirstUploadStage struct {
	sftp.FileWriter
	target string
	failed atomic.Bool
}

func (w *failFirstUploadStage) Filewrite(req *sftp.Request) (io.WriterAt, error) {
	if req.Filepath == w.target && w.failed.CompareAndSwap(false, true) {
		return nil, errors.New("server requires serial writes")
	}
	return w.FileWriter.Filewrite(req)
}

func TestUploadRetryKeepsChosenCopy(t *testing.T) {
	for _, folder := range []bool{false, true} {
		name := "files"
		if folder {
			name = "folder"
		}
		t.Run(name, func(t *testing.T) {
			a := localUploadSource(t, "bundle/a.txt", "one")
			b := filepath.Join(filepath.Dir(a), "b.txt")
			require(t, os.WriteFile(b, []byte("two"), 0600))
			base := testCwd
			if folder {
				base += "/bundle"
			}
			copyPath := base + "/a (1).txt"
			fail := &failFirstUploadStage{target: DeterministicRemotePartPath(a, copyPath)}
			c := sftpFixture(t, func(h *sftp.Handlers) {
				fail.FileWriter = h.FilePut
				h.FilePut = fail
			})
			require(t, c.MkdirAll(base))
			writeRemoteBytes(t, c, base+"/a.txt", []byte("old"))
			var prompts atomic.Int32
			var s *Service
			s = New(func(event string, payload any) {
				if event != "sftp:conflict" {
					return
				}
				item := payload.(model.SftpConflictItem)
				action := ConflictMerge
				if !item.IsDir {
					prompts.Add(1)
					action = ConflictKeepBoth
				}
				if err := s.ResolveConflict(item.TransferID, action, false); err != nil {
					t.Error(err)
				}
			})
			var got []string
			var err error
			if folder {
				got, err = s.UploadDirectoryWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, filepath.Dir(a), ConflictAsk)
			} else {
				got, err = s.UploadPathsWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, []string{a, b}, ConflictAsk)
			}
			require(t, err)
			if !fail.failed.Load() || !s.IsSerialMode(c) || prompts.Load() != 1 || !slices.Equal(got, []string{copyPath, path.Join(base, "b.txt")}) {
				t.Fatalf("serial=%v prompts=%d got=%v", s.IsSerialMode(c), prompts.Load(), got)
			}
			if string(readTransferredBytes(t, c, copyPath)) != "one" || string(readTransferredBytes(t, c, base+"/a.txt")) != "old" {
				t.Fatal("retry changed chosen copy or original bytes")
			}
			records := s.ListTransfers()
			if folder && len(records) == 1 {
				records = s.ListTransferChildren(records[0].TransferID)
			}
			if len(records) != 2 || records[0].Status != "done" || records[1].Status != "done" {
				t.Fatalf("retry left duplicate or failed records: %+v", records)
			}
		})
	}
}

func TestUploadExistingTargetPolicy(t *testing.T) {
	for _, policy := range []string{"", ConflictOverwrite, ConflictMerge, ConflictKeepBoth, ConflictSkip, ConflictCancel} {
		t.Run(policy, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			const original = testCwd + "/sample"
			writeRemoteBytes(t, c, original, []byte("old"))
			paths := []string{localUploadSource(t, "sample", "new")}
			got, err := New(nil).UploadPathsWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, paths, policy)
			if policy == ConflictCancel {
				if !errors.Is(err, ErrConflictCancelled) {
					t.Fatalf("want cancelled, got %v", err)
				}
			} else {
				require(t, err)
			}
			switch policy {
			case ConflictSkip, ConflictCancel:
				if len(got) != 0 {
					t.Fatalf("unexpected upload on %s: %v", policy, got)
				}
			case ConflictKeepBoth:
				checkUploadTargets(t, c, got, []string{"sample (1)"}, "new")
			default:
				checkUploadTargets(t, c, got, []string{"sample"}, "new")
				return
			}
			if string(readTransferredBytes(t, c, original)) != "old" {
				t.Fatalf("%s overwrote original", policy)
			}
		})
	}
}

type restrictedUploadList struct {
	sftp.FileLister
	deny string
}

func (l restrictedUploadList) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	if r.Method == "List" || r.Filepath == l.deny {
		return nil, sftp.ErrSSHFxPermissionDenied
	}
	return l.FileLister.Filelist(r)
}

func TestUploadFallbackChecksEachTarget(t *testing.T) {
	for _, deny := range []string{"", testCwd + "/a (1)"} {
		t.Run(path.Base(deny), func(t *testing.T) {
			c := sftpFixture(t, func(h *sftp.Handlers) {
				h.FileList = restrictedUploadList{FileLister: h.FileList, deny: deny}
			})
			paths := []string{localUploadSource(t, "a", "first"), localUploadSource(t, "b", "second")}
			for _, name := range []string{"a", "b"} {
				writeRemoteBytes(t, c, testCwd+"/"+name, []byte("old"))
			}
			s := New(nil)
			s.latchSerialMode(c)
			got, err := s.UploadPathsWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, paths, ConflictKeepBoth)
			if deny != "" {
				if !errors.Is(err, os.ErrPermission) || len(got) != 0 {
					t.Fatalf("unverified copy used: files=%v err=%v", got, err)
				}
			} else {
				require(t, err)
				checkUploadTargets(t, c, got, []string{"a (1)", "b (1)"}, "first", "second")
			}
			for _, name := range []string{"a", "b"} {
				if string(readTransferredBytes(t, c, testCwd+"/"+name)) != "old" {
					t.Fatalf("overwrote %s when listing was unavailable", name)
				}
			}
		})
	}
}

func TestUploadDirectoryRejectsUnverifiedCopy(t *testing.T) {
	for _, deny := range []string{testCwd + "/bundle", testCwd + "/bundle (1)"} {
		c := sftpFixture(t, func(h *sftp.Handlers) {
			h.FileList = restrictedUploadList{FileLister: h.FileList, deny: deny}
		})
		require(t, c.MkdirAll(testCwd+"/bundle"))
		dir := filepath.Dir(localUploadSource(t, "bundle/file", "first"))
		got, err := New(nil).UploadDirectoryWithPolicy(t.Context(), openTestTransfer(c), c.Remove, "test", testCwd, dir, ConflictKeepBoth)
		if !errors.Is(err, os.ErrPermission) || len(got) != 0 {
			t.Fatalf("unverified folder used: files=%v err=%v", got, err)
		}
	}
}

func BenchmarkUploadDuplicateRoots(b *testing.B) {
	for _, count := range []int{1000, 10000} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			const original = testCwd + "/log.tar.gz"
			cache := newRemoteDirCache(nil)
			cache.entries[testCwd] = map[string]os.FileInfo{}
			plan := uploadPlan{files: make([]plannedUpload, count)}
			for i := 1; i < count; i++ {
				plan.duplicates = append(plan.duplicates, duplicateUploadRoot{path: original, firstFile: i, endFile: i + 1})
			}
			want := fmt.Sprintf("%s/log (%d).tar.gz", testCwd, count-1)
			b.ReportAllocs()
			for b.Loop() {
				plan.rootNames = make(map[string]int, count)
				plan.rootNames[original] = 0
				for i := range plan.files {
					plan.files[i].remotePath = original
				}
				targets := uploadTargets{plan: &plan, cache: cache}
				if err := targets.separateRoots(b.Context(), nil); err != nil {
					b.Fatal(err)
				}
				if got := plan.files[count-1].remotePath; got != want {
					b.Fatalf("last target=%q, want %q", got, want)
				}
			}
		})
	}
}
