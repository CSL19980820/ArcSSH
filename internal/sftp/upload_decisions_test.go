package sftp

import (
	"arcssh/internal/model"
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pkg/sftp"
)

func TestUploadNestedChoiceAfterRestart(t *testing.T) {
	for _, tc := range []struct {
		action, change string
	}{
		{ConflictKeepBoth, ""},
		{ConflictSkip, ""},
		{ConflictOverwrite, ""},
		{ConflictKeepBoth, "remote-copy"},
		{ConflictKeepBoth, "local-copy"},
		{ConflictOverwrite, "target"},
		{ConflictOverwrite, "source"},
	} {
		action := tc.action
		t.Run(strings.TrimSuffix(action+"-"+tc.change, "-"), func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			data := bytes.Repeat([]byte("payload"), 64<<10)
			a := localUploadSource(t, "bundle/nested/a", string(data))
			local := filepath.Dir(filepath.Dir(a))
			require(t, os.WriteFile(filepath.Join(filepath.Dir(a), "b"), []byte("second"), 0600))
			const remote = testCwd + "/bundle/nested"
			require(t, c.MkdirAll(remote))
			writeRemoteBytes(t, c, remote+"/a", []byte("original"))
			history := t.TempDir()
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
					pause := p.BytesDone > 0
					if action == ConflictSkip {
						pause = p.FileName == formatFolderTaskName("bundle", 1, 2)
					}
					if pause && id == "" && p.Status == "running" {
						id = p.TransferID
						if err := svc.Pause(id); err != nil {
							t.Error(err)
						}
					}
				}
			})
			svc.latchSerialMode(c)
			svc.SetDataDir(history)
			_, err := svc.UploadDirectoryWithPolicy(testTransferSession(t.Context(), "old", "peer"), openTestTransfer(c), c.Remove, "old", testCwd, local, ConflictAsk)
			if !errors.Is(err, ErrTransferPaused) {
				t.Fatalf("pause: %v", err)
			}
			if action != ConflictOverwrite {
				require(t, c.Rename(remote+"/a", remote+"/saved"))
			}
			// A new earlier sibling also invalidates the original child index.
			require(t, os.WriteFile(filepath.Join(filepath.Dir(a), "0"), []byte("earlier"), 0600))
			wantPrompt := ""
			switch tc.change {
			case "remote-copy":
				wantPrompt = remote + "/a (1)"
				writeRemoteBytes(t, c, wantPrompt, []byte("new remote copy"))
			case "local-copy":
				require(t, os.WriteFile(a+" (1)", []byte("new local copy"), 0600))
			case "target":
				wantPrompt = remote + "/a"
				writeRemoteBytes(t, c, wantPrompt, []byte("changed target"))
			case "source":
				wantPrompt = remote + "/a"
				require(t, os.WriteFile(a, []byte("changed source"), 0600))
			}
			var prompt string
			svc = New(func(event string, value any) {
				if event == "sftp:conflict" {
					item := value.(model.SftpConflictItem)
					prompt += item.DstPath
					if err := svc.ResolveConflict(item.TransferID, ConflictSkip, false); err != nil {
						t.Error(err)
					}
				}
			})
			svc.latchSerialMode(c)
			svc.SetDataDir(history)
			resume := func() error {
				return svc.ResumeTransfer(testTransferSession(t.Context(), "new", "peer"), openTestTransfer(c), c.Remove, id)
			}
			if tc.change == "local-copy" {
				if err := resume(); err == nil || !strings.Contains(err.Error(), "原副本名") {
					t.Fatalf("new sibling collision: %v", err)
				}
				if _, err := c.Stat(remote + "/a (1)"); !os.IsNotExist(err) {
					t.Fatal("copy published despite new sibling conflict")
				}
				require(t, os.Remove(a+" (1)"))
			}
			require(t, resume())
			if prompt != wantPrompt {
				t.Errorf("prompt = %q, want %q", prompt, wantPrompt)
			}
			if action != ConflictOverwrite {
				if _, err := c.Stat(remote + "/a"); !os.IsNotExist(err) {
					t.Error("recreated original despite previous choice")
				}
			}
			if tc.change == "remote-copy" {
				if got := readTransferredBytes(t, c, remote+"/a (1)"); string(got) != "new remote copy" {
					t.Error("overwrote new remote copy")
				}
			} else if action == ConflictKeepBoth {
				if _, err := c.Stat(remote + "/a (1)"); err != nil {
					t.Error("lost chosen copy name")
				} else if !bytes.Equal(readTransferredBytes(t, c, remote+"/a (1)"), data) {
					t.Error("bad copy")
				}
			}
			if action == ConflictOverwrite {
				want := data
				if tc.change == "source" {
					want = []byte("original")
				} else if tc.change == "target" {
					want = []byte("changed target")
				}
				if !bytes.Equal(readTransferredBytes(t, c, remote+"/a"), want) {
					t.Error("unexpected overwrite result")
				}
			}
			if got := readTransferredBytes(t, c, remote+"/0"); string(got) != "earlier" {
				t.Error("choice leaked to new earlier sibling")
			}
			if got := readTransferredBytes(t, c, remote+"/b"); string(got) != "second" {
				t.Error("lost sibling")
			}
		})
	}
}
