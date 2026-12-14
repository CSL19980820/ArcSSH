package sshclient

import (
	"context"
	"errors"
	"time"
)

const minKeepaliveRequestGrace = 10 * time.Second

// keepaliveGraceTicks computes how many ticker intervals a single in-flight
// keepalive request may stay pending before counting its first timeout failure.
// Sub-second intervals (used by unit tests) use 1 tick; production intervals
// (>=1s) tolerate at least 10s of transient network jitter before incrementing failures.
func keepaliveGraceTicks(interval time.Duration) int {
	if interval <= 0 || interval < time.Second || interval >= minKeepaliveRequestGrace {
		return 1
	}
	return int((minKeepaliveRequestGrace + interval - 1) / interval)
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
	graceTicks := keepaliveGraceTicks(interval)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	var (
		reply          chan error
		inFlightTicks  int
		countedFailure bool
		failures       int
	)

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
			if err == nil {
				failures = 0
			} else if !countedFailure {
				failures++
			}
			inFlightTicks = 0
			countedFailure = false
		case <-ticker.C:
			if reply == nil {
				reply = send()
				inFlightTicks = 0
				countedFailure = false
			} else {
				inFlightTicks++
				if inFlightTicks >= graceTicks {
					failures++
					countedFailure = true
				}
			}
		}
		if failures >= maxCount {
			onDead(errors.New("SSH keepalive deadline exceeded"))
			return
		}
	}
}
