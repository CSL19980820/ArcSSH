package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"errors"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

type sourceTree struct {
	*localBenchFS
	dir os.FileInfo
}

func (s sourceTree) Filelist(req *sftp.Request) (sftp.ListerAt, error) {
	if req.Filepath == path.Dir(s.name) {
		if req.Method == "List" {
			return infoLister{s.info}, nil
		}
		return infoLister{s.dir}, nil
	}
	return s.localBenchFS.Filelist(req)
}

// The two versions have an identical final 64 KiB before the interruption.
// Changing only the header must not produce a hybrid file on resume.
func TestTransferSourceVersion(t *testing.T) {
	for _, direction := range []string{"upload", "upload-directory", "download", "download-paths", "download-directory"} {
		for _, change := range []string{"mtime", "size", "missing-version", "unchanged"} {
			t.Run(direction+"/"+change, func(t *testing.T) {
				isDownload := strings.HasPrefix(direction, "download")
				const offset = 128 << 10
				data := bytes.Repeat([]byte{'x'}, 256<<10)
				data[0] = 'A'
				localDir := filepath.Join(t.TempDir(), "bundle")
				require(t, os.Mkdir(localDir, 0700))
				local, remote := filepath.Join(localDir, "report"), testCwd+"/report"
				if strings.HasSuffix(direction, "-directory") {
					remote = testCwd + "/bundle/report"
				}
				source := local
				var fetched atomic.Int64
				var fs localBenchFS
				if isDownload {
					source = filepath.Join(t.TempDir(), "report")
					fs.name = remote
				}
				modified := time.Unix(1700000000, 0)
				writeSource := func() {
					t.Helper()
					require(t, os.WriteFile(source, data, 0600))
					require(t, os.Chtimes(source, modified, modified))
					if isDownload {
						var err error
						fs.file, err = os.Open(source)
						require(t, err)
						fs.info, err = fs.file.Stat()
						require(t, err)
					}
				}
				writeSource()
				c := sftpFixture(t, func(h *sftp.Handlers) {
					if isDownload {
						dir, err := os.Stat(filepath.Dir(source))
						require(t, err)
						h.FileGet, h.FileList = &fs, sourceTree{&fs, dir}
					}
					h.FileGet = countedReads{h.FileGet, &fetched}
				})
				var svc *Service
				var id string
				svc = New(func(event string, v any) {
					if p, ok := v.(model.TransferProgress); ok && p.Status == "running" && p.BytesDone > 0 && id == "" {
						id = p.TransferID
						if err := svc.Pause(id); err != nil {
							t.Error(err)
						}
					}
				})
				history := t.TempDir()
				svc.SetDataDir(history)
				ctx := testTransferSession(t.Context(), "first", "peer")
				var err error
				switch direction {
				case "upload":
					_, err = svc.UploadPaths(ctx, openTestTransfer(c), c.Remove, "first", testCwd, []string{local})
				case "upload-directory":
					_, err = svc.UploadDirectory(ctx, openTestTransfer(c), c.Remove, "first", testCwd, localDir)
				case "download":
					err = svc.DownloadToPath(ctx, openTestTransfer(c), "first", remote, local)
				case "download-paths":
					err = svc.DownloadPaths(ctx, openTestTransfer(c), "first", []string{remote}, localDir)
				case "download-directory":
					err = svc.DownloadPathsWithPolicy(ctx, openTestTransfer(c), "first", []string{path.Dir(remote)}, filepath.Dir(localDir), ConflictMerge)
				}
				if !errors.Is(err, ErrTransferPaused) {
					t.Fatalf("pause: %v", err)
				}
				// Move the interruption beyond the checked tail, independently
				// of the transfer client's chosen packet size.
				if isDownload {
					require(t, fs.file.Close())
					require(t, os.WriteFile(DeterministicLocalPartPath(partSource("peer", id, remote), local), data[:offset], 0600))
				} else {
					writeRemoteBytes(t, c, DeterministicRemotePartPath(partSource("peer", id, local), remote), data[:offset])
				}
				if change == "missing-version" {
					// An older history or an abrupt exit may lack a trustworthy stamp.
					svc.mu.Lock()
					state := svc.resumeState[id]
					state.Parts = nil
					svc.resumeState[id] = state
					svc.persistTransfersLocked()
					svc.mu.Unlock()
				}
				if change != "unchanged" {
					data[0] = 'B'
					switch change {
					case "mtime":
						modified = modified.Add(time.Minute)
					case "size":
						data = append(data, '!')
					}
				}
				writeSource()
				if isDownload {
					defer fs.file.Close()
				}
				fetched.Store(0)
				restored := New(nil)
				restored.SetDataDir(history)
				require(t, restored.ResumeTransfer(testTransferSession(t.Context(), "next", "peer"), openTestTransfer(c), c.Remove, id))
				if change == "unchanged" {
					want := resumeTailVerifyBytes
					if isDownload {
						want += int64(len(data)) - offset
					}
					if fetched.Load() != want {
						t.Fatalf("unexpected bytes read for unchanged source: got %d, want %d", fetched.Load(), want)
					}
				}
				var got []byte
				if isDownload {
					got, err = os.ReadFile(local)
					require(t, err)
				} else {
					got = readTransferredBytes(t, c, remote)
				}
				if !bytes.Equal(got, data) {
					t.Fatalf("resumed prefix=%q want=%q, status=%q", got[:min(1, len(got))], data[:1], restored.records[id].Status)
				}
			})
		}
	}
}
