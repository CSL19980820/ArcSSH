package sftp

import (
	"arcssh/internal/model"
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/pkg/sftp"
)

const (
	resumeTailVerifyBytes int64 = 64 << 10 // 64 KiB tail SHA-256 verification before resuming
	maxPersistedTransfers       = 256
)

// DeterministicPartName generates a stable partial transfer filename so interrupted or
// paused transfers can safely discover and verify existing partial data on resume.
func DeterministicPartName(direction, srcPath, dstPath string) string {
	sum := sha256.Sum256([]byte(direction + "\x00" + srcPath + "\x00" + dstPath))
	return ".arcssh-part-" + hex.EncodeToString(sum[:8])
}

// DeterministicRemotePartPath returns the deterministic temporary upload path next to dstPath.
func DeterministicRemotePartPath(localPath, remotePath string) string {
	return path.Join(path.Dir(remotePath), DeterministicPartName("upload", localPath, remotePath))
}

// DeterministicLocalPartPath returns the deterministic temporary download path next to localPath.
func DeterministicLocalPartPath(remotePath, localPath string) string {
	return filepath.Join(filepath.Dir(localPath), DeterministicPartName("download", remotePath, localPath))
}

// A session ID can change on reconnect. The peer and task ID survive, so two
// tasks with identical paths cannot consume or delete one another's data.
// Standalone transfers without a peer keep their original path convention.
func partSource(peer, transferID, source string) string {
	if peer == "" {
		return source
	}
	return peer + "\x00" + transferID + "\x00" + source
}

// TailSHA256Local hashes up to the last 64 KiB ending at offset in a local file.
func TailSHA256Local(filePath string, offset int64) (string, error) {
	if offset <= 0 {
		return "", nil
	}
	f, err := os.Open(filePath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	return tailSHA256ReaderAt(f, offset)
}

// TailSHA256Remote hashes up to the last 64 KiB ending at offset in a remote SFTP file.
func TailSHA256Remote(c *sftp.Client, filePath string, offset int64) (string, error) {
	if offset <= 0 {
		return "", nil
	}
	f, err := c.Open(filePath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	start := max(int64(0), offset-resumeTailVerifyBytes)
	length := offset - start
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return "", err
	}
	h := sha256.New()
	n, err := io.CopyN(h, f, length)
	if err != nil {
		return "", err
	}
	if n != length {
		return "", io.ErrUnexpectedEOF
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func tailSHA256ReaderAt(r io.ReaderAt, offset int64) (string, error) {
	start := max(int64(0), offset-resumeTailVerifyBytes)
	length := offset - start
	buf := make([]byte, length)
	n, err := r.ReadAt(buf, start)
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	if int64(n) != length {
		return "", io.ErrUnexpectedEOF
	}
	sum := sha256.Sum256(buf)
	return hex.EncodeToString(sum[:]), nil
}

// VerifyUploadResumeOffset checks whether remotePart already contains a verified prefix of localPath.
// Returns resumeOffset > 0 only when the partial file is smaller than localSize and its trailing
// 64 KiB SHA-256 matches the local source at the same offset.
func VerifyUploadResumeOffset(c *sftp.Client, localPath, remotePart string, localSize int64) int64 {
	if localSize <= 0 {
		return 0
	}
	info, err := c.Stat(remotePart)
	if err != nil || !info.Mode().IsRegular() {
		return 0
	}
	partSize := info.Size()
	if partSize <= 0 || partSize >= localSize {
		return 0
	}
	localHash, err := TailSHA256Local(localPath, partSize)
	if err != nil || localHash == "" {
		return 0
	}
	remoteHash, err := TailSHA256Remote(c, remotePart, partSize)
	if err != nil || remoteHash == "" || remoteHash != localHash {
		return 0
	}
	return partSize
}

// VerifyDownloadResumeOffset checks whether localPart already contains a verified prefix of remotePath.
func VerifyDownloadResumeOffset(c *sftp.Client, remotePath, localPart string, remoteSize int64) int64 {
	if remoteSize <= 0 {
		return 0
	}
	info, err := os.Stat(localPart)
	if err != nil || !info.Mode().IsRegular() {
		return 0
	}
	partSize := info.Size()
	if partSize <= 0 || partSize >= remoteSize {
		return 0
	}
	localHash, err := TailSHA256Local(localPart, partSize)
	if err != nil || localHash == "" {
		return 0
	}
	remoteHash, err := TailSHA256Remote(c, remotePath, partSize)
	if err != nil || remoteHash == "" || remoteHash != localHash {
		return 0
	}
	return partSize
}

// Live progress events have no host fields. Keep the original display name
// even when the connection has been replaced or renamed in the meantime.
func (s *Service) updateTransferLocked(p model.TransferProgress) {
	prev := s.records[p.TransferID]
	rec := progressToRecord(p)
	rec.HostID, rec.HostName = prev.HostID, prev.HostName
	s.progress[p.TransferID] = p
	s.records[p.TransferID] = rec
}

func progressToRecord(p model.TransferProgress) model.TransferRecord {
	return model.TransferRecord{
		TransferID:    p.TransferID,
		SessionID:     p.SessionID,
		Direction:     p.Direction,
		FileName:      p.FileName,
		RemotePath:    p.RemotePath,
		LocalPath:     p.LocalPath,
		SrcSessionID:  p.SrcSessionID,
		DstSessionID:  p.DstSessionID,
		SrcPath:       p.SrcPath,
		BytesDone:     p.BytesDone,
		BytesTotal:    p.BytesTotal,
		BytesPerSec:   p.BytesPerSec,
		Status:        p.Status,
		Error:         p.Error,
		StartedAt:     p.StartedAt,
		UpdatedAt:     p.UpdatedAt,
		Paused:        p.Paused,
		Resumable:     p.Resumable,
		ParentID:      p.ParentID,
		ChildrenCount: p.ChildrenCount,
		EtaSec:        p.EtaSec,
	}
}

func recordToProgress(r model.TransferRecord) model.TransferProgress {
	return model.TransferProgress{
		TransferID:    r.TransferID,
		SessionID:     r.SessionID,
		Direction:     r.Direction,
		FileName:      r.FileName,
		RemotePath:    r.RemotePath,
		LocalPath:     r.LocalPath,
		SrcSessionID:  r.SrcSessionID,
		DstSessionID:  r.DstSessionID,
		SrcPath:       r.SrcPath,
		BytesDone:     r.BytesDone,
		BytesTotal:    r.BytesTotal,
		BytesPerSec:   r.BytesPerSec,
		Status:        r.Status,
		Error:         r.Error,
		StartedAt:     r.StartedAt,
		UpdatedAt:     r.UpdatedAt,
		Paused:        r.Paused,
		Resumable:     r.Resumable,
		ParentID:      r.ParentID,
		ChildrenCount: r.ChildrenCount,
		EtaSec:        r.EtaSec,
	}
}

// SetDataDir binds <dataDir>/transfers.json persistence to Service and restores unfinished tasks.
func (s *Service) SetDataDir(dataDir string) {
	trimmed := strings.TrimSpace(dataDir)
	s.mu.Lock()
	s.dataDir = trimmed
	s.mu.Unlock()
	if trimmed != "" {
		s.loadPersistedTransfers()
	}
}

func (s *Service) transfersFilePath() string {
	if s.dataDir == "" {
		return ""
	}
	return filepath.Join(s.dataDir, "transfers.json")
}

type persistedTransfer struct {
	model.TransferRecord
	resumeState
	BatchRoots []batchRoot `json:"batchRoots,omitempty"`
}

func (s *Service) loadPersistedTransfers() {
	s.mu.Lock()
	filePath := s.transfersFilePath()
	s.mu.Unlock()
	if filePath == "" {
		return
	}
	data, err := os.ReadFile(filePath)
	if err != nil {
		return
	}
	var records []persistedTransfer
	if err := json.Unmarshal(data, &records); err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.records == nil {
		s.records = make(map[string]model.TransferRecord)
	}
	s.history.candidates = nil
	for _, item := range records {
		rec := item.TransferRecord
		if rec.TransferID == "" {
			continue
		}
		// Any transfer still "running" when the app exited becomes paused/resumable.
		if rec.Status == "running" {
			rec.Status = "paused"
			rec.Paused = true
			rec.Resumable = rec.Direction == "upload" || rec.Direction == "download"
			rec.BytesPerSec = 0
			rec.EtaSec = 0
		}
		if rec.Status == "paused" || rec.Status == "error" || rec.Status == "cancelled" {
			if item.Peer != "" {
				s.resumeState[rec.TransferID] = item.resumeState
			} else {
				// A session ID alone cannot identify the original server after restart.
				rec.Resumable = false
			}
			if len(item.BatchRoots) != 0 {
				s.batchRoots[rec.TransferID] = item.BatchRoots
			} else if rec.Direction == "download" && isLegacyBatchDownload(rec) {
				// Earlier versions recorded only the first path of a multi-selection.
				rec.Resumable = false
			}
		}
		s.records[rec.TransferID] = rec
		s.progress[rec.TransferID] = recordToProgress(rec)
	}
}

type transferHistory struct {
	requested uint64
	saved     uint64
	writing   chan struct{}
	// Once older rows fall out of the on-disk history, they cannot advance
	// while new tasks are added. Removals and retries force a full reselect.
	candidates []string
}

// Enter and return with s.mu held. One writer publishes at a time. Waiters
// release s.mu so other workers can join the next snapshot, and only return
// early if a successful rename already covered their change.
func (s *Service) persistTransfersLocked() {
	filePath := s.transfersFilePath()
	if filePath == "" {
		return
	}
	h := &s.history
	h.requested++
	mine := h.requested
	for h.writing != nil {
		done := h.writing
		s.mu.Unlock()
		<-done
		s.mu.Lock()
		if h.saved >= mine {
			return
		}
	}
	through := h.requested
	h.writing = make(chan struct{})
	list := s.transferSnapshotLocked()
	s.mu.Unlock()
	saved := writeTransferHistory(filePath, list)
	s.mu.Lock()
	if saved {
		h.saved = through
	}
	close(h.writing)
	h.writing = nil
}

func (s *Service) transferSnapshotLocked() []persistedTransfer {
	// Sort identifiers, not full records. Only copy the retained history and
	// pending items, even after a session has transferred thousands of files.
	type stamp struct {
		id      string
		updated int64
	}
	var order []stamp
	pending := 0
	add := func(id string, rec model.TransferRecord) {
		if rec.ParentID != "" {
			return
		}
		order = append(order, stamp{id, rec.UpdatedAt})
		if rec.Status == "running" || rec.Status == "paused" {
			pending++
		}
	}
	h := &s.history
	if h.candidates == nil {
		order = make([]stamp, 0, len(s.records))
		for id, rec := range s.records {
			add(id, rec)
		}
	} else {
		order = make([]stamp, 0, len(h.candidates))
		for _, id := range h.candidates {
			add(id, s.records[id])
		}
	}
	slices.SortFunc(order, func(a, b stamp) int {
		if a.updated != b.updated {
			return cmp.Compare(b.updated, a.updated)
		}
		return strings.Compare(a.id, b.id)
	})
	list := make([]persistedTransfer, 0, min(len(order), pending+maxPersistedTransfers))
	trim := len(order) > cap(list)
	if trim {
		h.candidates = h.candidates[:0]
		if cap(h.candidates) < cap(list) {
			h.candidates = make([]string, 0, cap(list)+maxTransferWorkers)
		}
	}
	history := 0
	for _, item := range order {
		if len(list) == cap(list) {
			break
		}
		rec := s.records[item.id]
		if rec.Status != "running" && rec.Status != "paused" {
			if history == maxPersistedTransfers {
				continue
			}
			history++
		}
		state := s.resumeState[item.id]
		// Part versions change while files pause or resume. The root list,
		// approved target and completed-download history are immutable.
		state.Parts = maps.Clone(state.Parts)
		list = append(list, persistedTransfer{TransferRecord: rec, BatchRoots: s.batchRoots[item.id], resumeState: state})
		if trim {
			h.candidates = append(h.candidates, item.id)
		}
	}
	return list
}

func writeTransferHistory(filePath string, list []persistedTransfer) bool {
	encoded, err := json.Marshal(list)
	if err != nil {
		return false
	}
	_ = os.MkdirAll(filepath.Dir(filePath), 0700)
	tmp, err := os.CreateTemp(filepath.Dir(filePath), ".transfers-*")
	if err != nil {
		return false
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return false
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return false
	}
	if err := os.Rename(tmpName, filePath); err != nil {
		_ = os.Remove(tmpName)
		return false
	}
	return true
}

func computeEtaSec(done, total, bps int64) int64 {
	if bps <= 0 || total <= 0 || done >= total {
		return 0
	}
	rem := total - done
	sec := rem / bps
	if sec == 0 && rem > 0 {
		return 1
	}
	return sec
}

// Pause pauses an active transfer while preserving its deterministic .arcssh-part-* temp file for resume.
func (s *Service) Pause(id string) error {
	s.mu.Lock()
	t, ok := s.active[id]
	if ok && t.committing {
		s.mu.Unlock()
		return errors.New("directory replacement in progress")
	}
	if ok && t.paused != nil {
		t.paused.Store(true)
	}
	s.mu.Unlock()
	if !ok {
		return fmt.Errorf("transfer %q not active", id)
	}
	t.cancel()
	return nil
}

// ListTransfers returns all top-level transfer records (active, paused, and recent) newest first.
func (s *Service) ListTransfers() []model.TransferRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]model.TransferRecord, 0, len(s.records))
	for _, rec := range s.records {
		if rec.ParentID != "" {
			continue
		}
		out = append(out, rec)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Status == "running" && out[j].Status != "running" {
			return true
		}
		if out[i].Status != "running" && out[j].Status == "running" {
			return false
		}
		return out[i].UpdatedAt > out[j].UpdatedAt
	})
	return out
}

// ListTransferChildren returns child file transfer items belonging to an aggregated directory task.
func (s *Service) ListTransferChildren(parentID string) []model.TransferRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	children := s.children[parentID]
	if len(children) == 0 {
		return []model.TransferRecord{}
	}
	out := make([]model.TransferRecord, len(children))
	copy(out, children)
	return out
}

// ClearCompletedTransfers removes finished/cancelled/errored transfer records from history.
func (s *Service) ClearCompletedTransfers() {
	s.mu.Lock()
	s.history.candidates = nil
	for id, rec := range s.records {
		if !s.resuming[id] && (rec.Status == "done" || rec.Status == "cancelled" || rec.Status == "error") {
			delete(s.records, id)
			delete(s.progress, id)
			delete(s.children, id)
			delete(s.batchRoots, id)
			delete(s.resumeState, id)
		}
	}
	s.persistTransfersLocked()
	s.mu.Unlock()
}

// RemoveTransfer removes a non-active transfer record and cleans any leftover local partial file.
func (s *Service) RemoveTransfer(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, running := s.active[id]; running || s.resuming[id] {
		return fmt.Errorf("cannot remove running transfer %q; pause or cancel first", id)
	}
	rec, ok := s.records[id]
	if !ok {
		return nil
	}

	// Legacy parts depend only on the path pair, even across sessions. Hold the
	// registration lock through removal so a new download cannot claim the path.
	shared := func() bool {
		for otherID, other := range s.records {
			if otherID == id || other.Direction != "download" || other.Status == "done" || other.Status == "cancelled" {
				continue
			}
			if other.RemotePath == rec.RemotePath && other.LocalPath == rec.LocalPath {
				return true
			}
			for _, child := range s.children[otherID] {
				if child.RemotePath == rec.RemotePath && child.LocalPath == rec.LocalPath {
					return true
				}
			}
			// On restart only the batch roots survive, not individual child rows.
			for _, root := range s.batchRoots[otherID] {
				remote := normalizeRemoteSftpPath(root.Remote)
				if rec.RemotePath != remote && !strings.HasPrefix(rec.RemotePath, remote+"/") {
					continue
				}
				name := root.LocalName
				if name == "" {
					name = path.Base(remote)
				}
				rel := strings.TrimPrefix(rec.RemotePath[len(remote):], "/")
				if filepath.Join(other.LocalPath, name, filepath.FromSlash(rel)) == rec.LocalPath {
					return true
				}
			}
		}
		return false
	}
	peer := s.resumeState[id].Peer
	// A persisted record without a verified owner cannot claim the old
	// path-only temporary file, even if no other history row remains.
	unowned := peer == "" && s.dataDir != "" && !rec.Resumable
	if !unowned && rec.Direction == "download" && (rec.Status == "paused" || rec.Status == "error") &&
		rec.RemotePath != "" && rec.LocalPath != "" && len(s.batchRoots[id]) == 0 && !isLegacyBatchDownload(rec) && (peer != "" || !shared()) {
		part := DeterministicLocalPartPath(partSource(peer, id, rec.RemotePath), rec.LocalPath)
		if err := os.Remove(part); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("remove partial download: %w", err)
		}
	}
	delete(s.records, id)
	s.history.candidates = nil
	delete(s.progress, id)
	delete(s.children, id)
	delete(s.batchRoots, id)
	delete(s.resumeState, id)
	s.persistTransfersLocked()
	return nil
}

// GetTransferRecord returns a single transfer record with extended metadata.
func (s *Service) GetTransferRecord(id string) (model.TransferRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.records[id]
	if !ok {
		if p, pOk := s.progress[id]; pOk {
			return progressToRecord(p), nil
		}
		return model.TransferRecord{}, fmt.Errorf("transfer %q not found", id)
	}
	return rec, nil
}

// Each batch keeps one slot per planned file, including across runAdaptive retries.
// Zero means unseen. First reports append in arrival order, even with concurrent workers.
func (s *Service) upsertChildRecord(parentID string, slot *int, child model.TransferRecord) {
	child.ParentID = parentID
	s.mu.Lock()
	defer s.mu.Unlock()
	child.UpdatedAt = time.Now().UnixMilli()
	if s.children == nil {
		s.children = make(map[string][]model.TransferRecord)
	}
	list := s.children[parentID]
	if *slot != 0 {
		i := *slot - 1
		if i < len(list) && list[i].TransferID == child.TransferID {
			list[i] = child
		}
		return
	}
	if list == nil {
		list = make([]model.TransferRecord, 0, s.records[parentID].ChildrenCount)
	}
	*slot = len(list) + 1
	s.children[parentID] = append(list, child)
}

func (s *Service) isPaused(id string) bool {
	s.mu.Lock()
	t, ok := s.active[id]
	s.mu.Unlock()
	return ok && t.paused != nil && t.paused.Load()
}
