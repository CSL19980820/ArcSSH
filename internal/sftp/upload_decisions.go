package sftp

import (
	"errors"
	"os"
	"path"
	"strings"
)

// Directory walks can change order between attempts. Use the original
// source and destination, not the child index or the selected copy name.
func (f *plannedUpload) choiceKey() uint64 {
	return transferFileID(f.localPath, f.remotePath, nil)
}

func (f *plannedUpload) recordChoice(target string, skip bool, existing os.FileInfo) {
	choice := &transferChoice{Skip: skip}
	if target != f.remotePath {
		choice.Copy = path.Base(target)
	}
	if existing != nil {
		choice.Overwrite = transferVersion(f.localPath, target, f.size, f.mtime, existing)
	}
	f.choice = choice
}

func (u *uploadTargets) restoreChoices(saved map[uint64]transferChoice) error {
	if len(saved) == 0 {
		return nil
	}
	for i := range u.plan.files {
		file := &u.plan.files[i]
		choice, ok := saved[file.choiceKey()]
		if !ok {
			continue
		}
		if name := choice.Copy; name != "" && !choice.Skip {
			if name == "." || name == ".." || strings.ContainsAny(name, "/\\\x00") {
				return errors.New("原上传副本名无效，请重新选择上传目录")
			}
			u.reserveNames()
			target := path.Join(path.Dir(file.remotePath), name)
			if _, taken := u.reserved[target]; taken {
				return errors.New("原副本名与新增上传项冲突，请重新选择上传目录")
			}
			u.reserved[target] = 0
		}
		c := choice
		file.choice = &c
	}
	return nil
}

// Workers have stopped. Publish one immutable map with the terminal status,
// without rewriting the history on each file or progress callback.
func (s *Service) rememberUploadChoices(id string, files []plannedUpload) {
	var choices map[uint64]transferChoice
	for i := range files {
		file := &files[i]
		if file.choice == nil || *file.choice == (transferChoice{}) {
			continue
		}
		if choices == nil {
			choices = make(map[uint64]transferChoice)
		}
		choices[file.choiceKey()] = *file.choice
	}
	s.mu.Lock()
	state := s.resumeState[id]
	state.Uploads = choices
	s.resumeState[id] = state
	s.mu.Unlock()
}
