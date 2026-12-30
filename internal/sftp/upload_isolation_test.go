package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/pkg/sftp"
)

func TestUploadPathsIndependentInterruption(t *testing.T) {
	for _, action := range []string{"pause", "cancel", "cancel-batch"} {
		t.Run(action, func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			dir := t.TempDir()
			paths := make([]string, maxTransferWorkers+2)
			data := make([][]byte, len(paths))
			for i := range paths {
				paths[i] = filepath.Join(dir, fmt.Sprintf("file-%d", i))
				data[i] = bytes.Repeat([]byte{byte(i), 1, 2, 3}, 32<<10)
				require(t, os.WriteFile(paths[i], data[i], 0600))
			}
			const first = testCwd + "/file-0"
			writeRemoteBytes(t, c, first, []byte("old"))

			// Start another transfer before interrupting file-0. Hold all siblings
			// until its terminal event so there are both active and queued files.
			started, released := make(chan struct{}), make(chan struct{})
			var interrupt sync.Once
			var svc *Service
			svc = New(func(event string, payload any) {
				p, ok := payload.(model.TransferProgress)
				if event != "sftp:progress" || !ok {
					return
				}
				if p.RemotePath != first {
					if p.Status == "running" && p.BytesDone == 0 {
						if p.RemotePath == testCwd+"/file-1" {
							close(started)
						}
						select {
						case <-released:
						case <-ctx.Done():
						}
					}
					return
				}
				if p.Status == "paused" || p.Status == "cancelled" {
					close(released)
				}
				if p.Status == "running" && p.BytesDone > 0 {
					interrupt.Do(func() {
						select {
						case <-started:
						case <-ctx.Done():
							t.Error("sibling did not start")
							return
						}
						var err error
						switch action {
						case "pause":
							err = svc.Pause(p.TransferID)
						case "cancel":
							err = svc.Cancel(p.TransferID)
						default:
							cancel()
						}
						if err != nil {
							t.Error(err)
						}
					})
				}
			})
			got, err := svc.UploadPaths(ctx, openTestTransfer(c), c.Remove, "test", testCwd, paths)
			wantErr, wantStatus := context.Canceled, "cancelled"
			if action == "pause" {
				wantErr, wantStatus = ErrTransferPaused, "paused"
			}
			if !errors.Is(err, wantErr) {
				t.Fatalf("interruption error=%v, want %v", err, wantErr)
			}
			if old := readTransferredBytes(t, c, first); string(old) != "old" {
				t.Fatal("interrupted upload replaced original")
			}
			records := make(map[string]model.TransferRecord)
			for _, rec := range svc.ListTransfers() {
				records[rec.RemotePath] = rec
			}
			if records[first].Status != wantStatus {
				t.Fatalf("interrupted file: %+v", records[first])
			}
			if action == "cancel-batch" {
				if len(got) != 0 || records[testCwd+"/file-1"].Status != "cancelled" {
					t.Fatalf("batch cancellation: uploaded=%v records=%v", got, records)
				}
				return
			}
			var want []string
			for _, local := range paths[1:] {
				want = append(want, testCwd+"/"+filepath.Base(local))
			}
			if !slices.Equal(got, want) {
				t.Fatalf("uploaded=%v, want %v; sibling status=%s", got, want, records[want[0]].Status)
			}
			for i, remote := range want {
				if records[remote].Status != "done" || !bytes.Equal(readTransferredBytes(t, c, remote), data[i+1]) {
					t.Fatalf("sibling upload did not complete correctly: %s", remote)
				}
			}
			if action == "pause" {
				require(t, svc.ResumeTransfer(ctx, openTestTransfer(c), c.Remove, records[first].TransferID))
				if !bytes.Equal(readTransferredBytes(t, c, first), data[0]) {
					t.Fatal("resumed bytes differ")
				}
			} else if _, statErr := c.Stat(DeterministicRemotePartPath(paths[0], first)); !os.IsNotExist(statErr) {
				t.Fatalf("cancelled upload part remains: %v", statErr)
			}
		})
	}
}
