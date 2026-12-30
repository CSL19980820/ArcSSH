package sftp

import (
	"arcssh/internal/model"
	"context"
	"errors"
	"fmt"
	"os"
)

type transferSessionKey struct{}

type transferSession struct {
	id               string
	peer             string
	hostID, hostName string
	resume           *resumeState
	restart          bool
}

type resumeState struct {
	Peer      string                    `json:"resumePeer,omitempty"`
	Overwrite *resumeFile               `json:"replaceFile,omitempty"`
	Parts     map[string]partVersion    `json:"partSources,omitempty"`
	Downloads *downloadHistory          `json:"downloads,omitempty"`
	Uploads   map[uint64]transferChoice `json:"uploads,omitempty"`
}

type partVersion struct {
	Size  int64 `json:"size"`
	Mtime int64 `json:"mtime"`
}

// The tail check alone cannot detect an edit far before the interruption.
// Consume a saved version when its file is opened. A second interruption
// records the new version, without accumulating every completed child.
func (s *Service) canResumePart(session transferSession, id, name string, current partVersion) bool {
	if session.peer == "" {
		return true
	}
	if session.restart || session.resume == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	parts := s.resumeState[id].Parts
	previous, ok := parts[name]
	if !ok {
		return false
	}
	delete(parts, name)
	if previous != current || current.Mtime == 0 {
		// Registration persisted the old version. Invalidate it before
		// truncation in case this attempt is interrupted by a process exit.
		s.persistTransfersLocked()
		return false
	}
	return true
}

// Persist only actual interrupted files, keyed by the same opaque temporary
// name as the bytes. No full directory manifest or extra source read is needed.
func (s *Service) rememberPart(id, name string, version partVersion) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.resumeState[id]
	if state.Peer == "" || version.Mtime == 0 || version.Size <= 0 {
		return
	}
	if state.Parts == nil {
		state.Parts = make(map[string]partVersion)
		s.resumeState[id] = state
	}
	state.Parts[name] = version
}

type resumeFile struct {
	Size int64       `json:"size"`
	Time int64       `json:"mtime"`
	Mode os.FileMode `json:"mode"`
}

func resumeFileInfo(info os.FileInfo) resumeFile {
	return resumeFile{Size: info.Size(), Time: info.ModTime().UnixNano(), Mode: info.Mode()}
}

// A previous decision to overwrite applies to the original destination only.
// Record the metadata already read for conflict handling, never file contents.
func (s *Service) rememberDestination(p model.TransferProgress, info os.FileInfo) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.resumeState[p.TransferID]
	if state.Peer == "" {
		return
	}
	if info != nil {
		original := resumeFileInfo(info)
		state.Overwrite = &original
		s.resumeState[p.TransferID] = state
	}
	// A crash before complete must preserve the selected copy name too.
	s.updateTransferLocked(p)
	s.persistTransfersLocked()
}

func (r resumeState) checkDestination(info os.FileInfo, err error) error {
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if r.Peer != "" && (r.Overwrite == nil || *r.Overwrite != resumeFileInfo(info)) {
		return errors.New("目标文件已变化，请重新发起传输并确认是否覆盖")
	}
	return nil
}

// WithTransferSession carries the identity of the same live connection that
// owns OpenTransfer. Looking it up later by session ID can race a reconnect.
func WithTransferSession(ctx context.Context, info model.SessionInfo, peer string) context.Context {
	return context.WithValue(ctx, transferSessionKey{}, transferSession{
		id: info.SessionID, peer: peer, hostID: info.HostID, hostName: info.HostName,
	})
}

func transferSessionFrom(ctx context.Context) transferSession {
	session, _ := ctx.Value(transferSessionKey{}).(transferSession)
	return session
}

// ResumeTarget does not change ownership. A replacement only takes over once
// its transfer is registered, after the caller has acquired the connection.
func (s *Service) ResumeTarget(id string) (sessionID, peer string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.records[id]
	if !ok {
		return "", "", fmt.Errorf("transfer %q not found", id)
	}
	if !rec.Resumable || (rec.Status != "paused" && rec.Status != "error" && rec.Status != "cancelled") {
		return "", "", errors.New("当前任务不能续传")
	}
	return rec.SessionID, s.resumeState[id].Peer, nil
}

// Closing a task explicitly uses context.Canceled. A lost or replaced SSH
// transport supplies its own cause, so preserve resumable work in that case.
func sessionInterrupted(ctx context.Context) bool {
	return ctx.Err() != nil && context.Cause(ctx) != context.Canceled && transferSessionFrom(ctx).peer != ""
}
