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
	channel, requests, err := s.conn.Client.OpenChannel("session", nil)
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
	s.sftpInit.Lock()
	defer s.sftpInit.Unlock()
	s.mu.Lock()
	files := s.sftp
	s.mu.Unlock()
	if files != nil {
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
	s.wg.Go(func() {
		files.client.Wait()
		s.mu.Lock()
		if s.sftp == files {
			s.sftp = nil
		}
		s.mu.Unlock()
		files.remote.Close()
		files.workers.Wait()
	})
	s.mu.Unlock()
	return files.client, nil
}

// TransferFiles opens a separate channel so cancellation can interrupt file I/O
// without closing the shared SFTP channel or the terminal.
func (s *Session) TransferFiles(ctx context.Context) (*sftp.Client, func(), error) {
	_, done, err := s.Work()
	if err != nil {
		return nil, nil, err
	}
	watch := s.conn.InterruptStalled(ctx)
	f, err := s.openFiles(ctx)
	if err != nil {
		watch()
		done()
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { f.remote.Close() })
	closeFile := func() {
		stop()
		defer done()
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
	client, finish, err := s.TransferFiles(ctx)
	if err != nil {
		return err
	}
	defer finish()
	return remove(client)
}
