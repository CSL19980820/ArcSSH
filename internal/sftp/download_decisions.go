package sftp

import (
	"arcssh/internal/model"
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
)

type downloadHistory struct {
	Choices map[uint64]transferChoice `json:"choices,omitempty"`
	// Pairs of 64-bit job and version identifiers. JSON encodes the compact
	// byte slice once on interruption, without paths or per-file objects.
	Delivered []byte `json:"delivered,omitempty"`
}

func (j *plannedDownload) version(dst string, info os.FileInfo) uint64 {
	return transferVersion(j.remote, dst, j.size, j.mtime, info)
}

func (j *plannedDownload) target() (string, error) {
	if j.choice == nil || j.choice.Copy == "" {
		return j.local, nil
	}
	return safeLocalChild(filepath.Dir(j.local), j.choice.Copy)
}

func (h *downloadHistory) restore(jobs []plannedDownload, reserved map[string]bool, key func(string) string, copyPath func(string) string) error {
	if h == nil {
		return nil
	}
	delivered := make(map[uint64]uint64, len(h.Delivered)/16)
	for b := h.Delivered; len(b) >= 16; b = b[16:] {
		delivered[binary.LittleEndian.Uint64(b)] = binary.LittleEndian.Uint64(b[8:])
	}
	copies := make(map[string]bool)
	for i := range jobs {
		j := &jobs[i]
		id := transferFileID(j.remote, j.local, nil)
		j.delivered = delivered[id]
		if choice, ok := h.Choices[id]; ok {
			c := choice
			j.choice = &c
			if choice.Copy != "" && !choice.Skip {
				dst, err := j.target()
				if err != nil {
					return err
				}
				name := key(dst)
				if copies[name] {
					return errors.New("多个下载副本指向同一文件，请重新选择下载目录")
				}
				copies[name], reserved[name] = true, true
			}
		}
	}
	// A new source may have appeared under an already chosen copy's name.
	// The interrupted file keeps its name (and partial), as for duplicate roots.
	if len(copies) != 0 {
		for i := range jobs {
			j := &jobs[i]
			if j.choice == nil && copies[key(j.local)] {
				j.choice = &transferChoice{Copy: filepath.Base(copyPath(j.local))}
			}
		}
	}
	return nil
}

// Workers have stopped here. Checkpoint once, not once per progress event.
func (s *Service) rememberDownloads(id string, jobs []plannedDownload) {
	n := 0
	for i := range jobs {
		if jobs[i].delivered != 0 {
			n++
		}
	}
	h := &downloadHistory{Delivered: make([]byte, 0, n*16)}
	for i := range jobs {
		j := &jobs[i]
		if j.choice == nil && j.delivered == 0 {
			continue
		}
		k := transferFileID(j.remote, j.local, nil)
		if j.choice != nil {
			if h.Choices == nil {
				h.Choices = make(map[uint64]transferChoice)
			}
			h.Choices[k] = *j.choice
		}
		if j.delivered != 0 {
			h.Delivered = binary.LittleEndian.AppendUint64(h.Delivered, k)
			h.Delivered = binary.LittleEndian.AppendUint64(h.Delivered, j.delivered)
		}
	}
	s.mu.Lock()
	state := s.resumeState[id]
	if n != 0 || len(h.Choices) != 0 {
		state.Downloads = h
	} else {
		state.Downloads = nil
	}
	s.resumeState[id] = state
	s.mu.Unlock()
}

func (j *plannedDownload) resolve(ctx context.Context, conflicts *batchConflictState, copyPath func(string) string) (dst string, overwrite os.FileInfo, skip bool, err error) {
	dst, err = j.target()
	if err != nil || (j.choice != nil && j.choice.Skip) {
		return dst, nil, true, err
	}
	info, err := os.Lstat(j.swap.writePath(dst))
	if os.IsNotExist(err) {
		j.delivered = 0
		return dst, nil, false, nil
	}
	if err != nil {
		return dst, nil, false, err
	}
	version := j.version(dst, info)
	if version != 0 && version == j.delivered {
		return dst, nil, true, nil
	}
	j.delivered = 0
	if j.choice != nil && version != 0 && version == j.choice.Overwrite {
		return dst, info, false, nil
	}
	action, err := conflicts.resolve(ctx, model.SftpConflictItem{
		Direction: "download", SrcPath: j.remote, DstPath: dst,
		IsDir: info.IsDir(), SrcSize: j.size, DstSize: info.Size(), DstMtime: info.ModTime().UnixMilli(),
	})
	if err != nil {
		return dst, nil, false, err
	}
	switch action {
	case ConflictSkip:
		if j.choice == nil {
			j.choice = &transferChoice{}
		}
		j.choice.Skip = true
		j.choice.Overwrite = 0
		return dst, nil, true, nil
	case ConflictCancel:
		return dst, nil, false, ErrConflictCancelled
	case ConflictKeepBoth:
		dst = copyPath(j.local)
		j.choice = &transferChoice{Copy: filepath.Base(dst)}
		return dst, nil, false, nil
	default:
		if j.choice == nil {
			j.choice = &transferChoice{}
		}
		j.choice.Overwrite = version
		return dst, info, false, nil
	}
}
