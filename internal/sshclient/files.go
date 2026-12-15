package sshclient

import (
	fileops "arcssh/internal/sftp"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

const maxConcurrentTransferChannels = 4

type transferLimiter struct {
	sem  chan struct{}
	refs int
}

var (
	transferLimitMu sync.Mutex
	transferLimits  = make(map[*Session]*transferLimiter)
)

func acquireTransferSlot(ctx context.Context, s *Session) (func(), error) {
	transferLimitMu.Lock()
	lim, ok := transferLimits[s]
	if !ok {
		lim = &transferLimiter{sem: make(chan struct{}, maxConcurrentTransferChannels)}
		transferLimits[s] = lim
	}
	lim.refs++
	transferLimitMu.Unlock()

	releaseRef := func() {
		transferLimitMu.Lock()
		lim.refs--
		if lim.refs == 0 && transferLimits[s] == lim {
			delete(transferLimits, s)
		}
		transferLimitMu.Unlock()
	}

	select {
	case lim.sem <- struct{}{}:
		return sync.OnceFunc(func() {
			<-lim.sem
			releaseRef()
		}), nil
	case <-ctx.Done():
		releaseRef()
		return nil, ctx.Err()
	}
}

type fileChannel struct {
	client  *sftp.Client
	remote  ssh.Channel
	workers sync.WaitGroup
}

func (f *fileChannel) join() {
	f.client.Close()
	f.workers.Wait()
}

func (s *Session) openFiles(ctx context.Context) (*fileChannel, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	client, err := s.conn.FileClient(ctx)
	if err != nil {
		return nil, err
	}
	channel, requests, err := client.OpenChannel("session", nil)
	if err != nil && s.conn.InvalidateFileClient(client) && ctx.Err() == nil && s.conn.Client != nil {
		channel, requests, err = s.conn.Client.OpenChannel("session", nil)
	}
	if err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { channel.Close() })
	defer stop()
	f := &fileChannel{remote: channel}
	f.workers.Go(func() { ssh.DiscardRequests(requests) })
	f.workers.Go(func() { io.Copy(io.Discard, channel.Stderr()) })
	fail := func(err error) (*fileChannel, error) {
		channel.Close()
		f.workers.Wait()
		return nil, err
	}
	accepted, err := channel.SendRequest("subsystem", true, ssh.Marshal(struct{ Name string }{"sftp"}))
	if err != nil {
		return fail(err)
	}
	if !accepted {
		return fail(errors.New("server denied the SFTP subsystem"))
	}
	f.client, err = sftp.NewClientPipe(channel, channel, fileops.ClientOptions()...)
	if err != nil {
		return fail(err)
	}
	return f, nil
}

func (s *Session) SFTP() (*sftp.Client, error) {
	if files := s.sftpFast.Load(); files != nil && s.ctx.Err() == nil {
		return files.client, nil
	}
	s.sftpInit.Lock()
	defer s.sftpInit.Unlock()
	s.mu.Lock()
	files := s.sftp
	s.mu.Unlock()
	if files != nil {
		if s.ctx.Err() == nil {
			s.sftpFast.Store(files)
		}
		return files.client, nil
	}
	files, err := s.openFiles(s.ctx)
	if err != nil {
		return nil, fmt.Errorf("open SFTP subsystem: %w", err)
	}
	s.mu.Lock()
	if err := s.ctx.Err(); err != nil {
		s.mu.Unlock()
		files.remote.Close()
		files.join()
		return nil, err
	}
	s.sftp = files
	s.sftpFast.Store(files)
	s.wg.Go(func() {
		files.client.Wait()
		s.mu.Lock()
		if s.sftp == files {
			s.sftp = nil
		}
		s.mu.Unlock()
		s.sftpFast.CompareAndSwap(files, nil)
		files.remote.Close()
		files.workers.Wait()
	})
	s.mu.Unlock()
	return files.client, nil
}

// ResetSFTP detaches a broken cached SFTP subsystem channel so subsequent file
// operations transparently open a fresh subsystem over the surviving SSH session.
func (s *Session) ResetSFTP(failed *sftp.Client) {
	if failed == nil {
		return
	}
	s.mu.Lock()
	var stale *fileChannel
	if s.sftp != nil && s.sftp.client == failed {
		stale = s.sftp
		s.sftp = nil
	}
	s.mu.Unlock()
	if stale != nil {
		s.sftpFast.CompareAndSwap(stale, nil)
		stale.remote.Close()
		_ = stale.client.Close()
	}
}

func (s *Session) openTransferChannel(ctx context.Context, limited bool) (*sftp.Client, func(), error) {
	_, done, err := s.Work()
	if err != nil {
		return nil, nil, err
	}
	releaseSlot := func() {}
	if limited {
		releaseSlot, err = acquireTransferSlot(ctx, s)
		if err != nil {
			done()
			return nil, nil, err
		}
	}
	watch := s.conn.InterruptStalled(ctx)
	f, err := s.openFiles(ctx)
	if err != nil {
		watch()
		releaseSlot()
		done()
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { f.remote.Close() })
	closeFile := func() {
		stop()
		defer done()
		defer releaseSlot()
		defer watch()
		closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		end := s.conn.InterruptStalled(closeCtx)
		defer end()
		f.remote.Close()
		f.join()
	}
	return f.client, closeFile, nil
}

// TransferFiles opens a separate channel (capped to 4 concurrent transfer channels per session)
// so cancellation can interrupt file I/O without closing the shared SFTP channel or the terminal.
func (s *Session) TransferFiles(ctx context.Context) (*sftp.Client, func(), error) {
	return s.openTransferChannel(ctx, true)
}

// RemoveUploadTemp bounds cleanup even if the server stalls on a new SFTP channel.
func (s *Session) RemoveUploadTemp(path string) error {
	return s.CleanupTransfer(500*time.Millisecond, func(c *sftp.Client) error {
		err := c.Remove(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	})
}

func (s *Session) CleanupTransfer(timeout time.Duration, remove func(*sftp.Client) error) error {
	parent, done, err := s.Work()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	defer done()
	client, finish, err := s.openTransferChannel(ctx, false)
	if err != nil {
		return err
	}
	defer finish()
	return remove(client)
}

// ExecCommand executes a single non-interactive command over an isolated SSH exec channel.
func (s *Session) ExecCommand(ctx context.Context, command string) (ExecResult, error) {
	return s.conn.Exec(ctx, command)
}
