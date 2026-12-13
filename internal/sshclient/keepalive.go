package sshclient

import (
	"context"
	"errors"
	"time"
)

const maxKeepaliveRequestTimeout = 8 * time.Second

func keepaliveRequestTimeout(interval time.Duration) time.Duration {
	if interval > maxKeepaliveRequestTimeout {
		return maxKeepaliveRequestTimeout
	}
	return interval
}

func (s *Session) keepalive() {
	defer s.wg.Done()
	s.runKeepaliveLoop(
		s.ctx,
		time.Duration(s.prefs.KeepaliveMs)*time.Millisecond,
		s.prefs.KeepaliveMaxCount,
		func() error {
			_, _, err := s.conn.Client.SendRequest("keepalive@openssh.com", true, nil)
			return err
		},
		func(err error) { s.cancel(err) },
	)
}

func (s *Session) runKeepaliveLoop(
	ctx context.Context,
	interval time.Duration,
	maxCount int,
	probe func() error,
	onDead func(error),
) {
	if interval <= 0 {
		return
	}
	if maxCount <= 0 {
		maxCount = 5
	}
	reqTimeout := keepaliveRequestTimeout(interval)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	var (
		reply        chan error
		reqTimer     *time.Timer
		reqTimeoutCh <-chan time.Time
		timedOut     bool
		failures     int
	)
	armTimeout := func() {
		if reqTimer == nil {
			reqTimer = time.NewTimer(reqTimeout)
		} else {
			reqTimer.Reset(reqTimeout)
		}
		reqTimeoutCh = reqTimer.C
	}
	disarmTimeout := func() {
		if reqTimer != nil {
			reqTimer.Stop()
		}
		reqTimeoutCh = nil
	}
	defer disarmTimeout()

	send := func() chan error {
		done := make(chan error, 1)
		go func() {
			done <- probe()
		}()
		return done
	}

	for {
		select {
		case <-ctx.Done():
			return
		case err := <-reply:
			reply = nil
			disarmTimeout()
			if err == nil {
				failures = 0
			} else if !timedOut {
				failures++
			}
			timedOut = false
		case <-reqTimeoutCh:
			reqTimeoutCh = nil
			if !timedOut {
				failures++
				timedOut = true
			}
		case <-ticker.C:
			if reply == nil {
				reply = send()
				timedOut = false
				armTimeout()
			} else {
				if !timedOut {
					failures++
				}
				timedOut = false
				armTimeout()
			}
		}
		if failures >= maxCount {
			onDead(errors.New("SSH keepalive deadline exceeded"))
			return
		}
	}
}
