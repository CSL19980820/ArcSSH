package sshclient

import (
	"errors"
	"time"
)

func (s *Session) keepalive() {
	defer s.wg.Done()
	ticker := time.NewTicker(time.Duration(s.prefs.KeepaliveMs) * time.Millisecond)
	defer ticker.Stop()
	var reply chan error
	failures := 0
	send := func() chan error {
		done := make(chan error, 1)
		go func() {
			_, _, err := s.conn.Client.SendRequest("keepalive@openssh.com", true, nil)
			done <- err
		}()
		return done
	}
	// The transport is closed before teardown joins this worker and its in-flight request.
	defer func() {
		if reply != nil {
			<-reply
		}
	}()
	for {
		select {
		case <-s.ctx.Done():
			return
		case err := <-reply:
			reply = nil
			if err == nil {
				failures = 0
			} else {
				failures++
			}
		case <-ticker.C:
			if reply == nil {
				reply = send()
			} else {
				failures++
			}
		}
		if failures >= s.prefs.KeepaliveMaxCount {
			s.cancel(errors.New("SSH keepalive deadline exceeded"))
			return
		}
	}
}
