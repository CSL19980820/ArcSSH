package sftp

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pkg/sftp"
)

func TestTransferOldPromptCannotApproveNextBatch(t *testing.T) {
	for _, entry := range []string{"upload-file", "upload-directory", "download-file", "download-directory"} {
		t.Run(entry, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			download := strings.HasPrefix(entry, "download")
			directory := strings.HasSuffix(entry, "directory")
			localContent, remoteContent := "next batch", "original"
			if download {
				localContent, remoteContent = remoteContent, localContent
			}
			file := localUploadSource(t, "bundle/report", localContent)
			local := filepath.Dir(file)
			remote := testCwd + "/report"
			if directory {
				require(t, c.Mkdir(testCwd+"/bundle"))
				remote = testCwd + "/bundle/report"
				if download {
					require(t, os.WriteFile(filepath.Join(local, "other"), []byte("retain"), 0600))
				} else {
					writeRemoteBytes(t, c, testCwd+"/bundle/other", []byte("retain"))
				}
			}
			writeRemoteBytes(t, c, remote, []byte(remoteContent))
			ctx := testTransferSession(t.Context(), "session", "peer")
			first, cancel := context.WithCancel(ctx)
			defer cancel()
			var svc *Service
			old := ""
			accepted := false
			svc = New(func(event string, value any) {
				if event != "sftp:conflict" {
					return
				}
				item := value.(model.SftpConflictItem)
				if old == "" {
					old = item.TransferID
					cancel()
					return
				}
				// The first dialog's delayed answer arrives after its transfer
				// was cancelled and the next prompt is already on screen.
				if err := svc.ResolveConflict(old, ConflictOverwrite, true); err == nil {
					accepted = true
					return
				}
				if err := svc.ResolveConflict(item.TransferID, ConflictSkip, false); err != nil {
					t.Error(err)
				}
			})
			run := func(ctx context.Context) error {
				if download {
					source, dest := remote, local
					if directory {
						source, dest = testCwd+"/bundle", filepath.Dir(local)
					}
					return svc.DownloadPathsWithPolicy(ctx, openTestTransfer(c), "session", []string{source}, dest, ConflictAsk)
				}
				if directory {
					_, err := svc.UploadDirectoryWithPolicy(ctx, openTestTransfer(c), c.Remove, "session", testCwd, local, ConflictAsk)
					return err
				}
				_, err := svc.UploadPathsWithPolicy(ctx, openTestTransfer(c), c.Remove, "session", testCwd, []string{file}, ConflictAsk)
				return err
			}
			if err := run(first); !errors.Is(err, context.Canceled) {
				t.Fatalf("first cancellation: %v", err)
			}
			require(t, run(ctx))
			var got []byte
			if download {
				var err error
				got, err = os.ReadFile(file)
				require(t, err)
				if directory {
					_, err = os.Stat(filepath.Join(local, "other"))
					if err != nil {
						t.Errorf("unrelated local file removed: %v", err)
					}
				}
			} else {
				got = readTransferredBytes(t, c, remote)
				if directory {
					if _, err := c.Stat(testCwd + "/bundle/other"); err != nil {
						t.Errorf("unrelated remote file removed: %v", err)
					}
				}
			}
			if accepted || string(got) != "original" {
				t.Errorf("stale answer accepted=%t final=%q", accepted, got)
			}
		})
	}
}
