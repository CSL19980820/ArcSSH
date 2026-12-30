//go:build !windows

package ws

import "time"

func newInputClock() func() time.Duration {
	base := time.Now()
	return func() time.Duration { return time.Since(base) }
}
