package tunnel

import (
	"errors"
	"strings"
	"time"
)

const (
	initialReconnectBackoff = 3 * time.Second
	maxReconnectBackoff     = 60 * time.Second
)

// ErrorClass distinguishes fatal configuration/bind/auth failures from transient drops.
type ErrorClass string

const (
	ErrorFatal     ErrorClass = "fatal"
	ErrorTransient ErrorClass = "transient"
)

// ErrFatal wraps errors that must immediately halt reconnection loops.
type ErrFatal struct {
	Cause error
}

func (e *ErrFatal) Error() string {
	if e == nil || e.Cause == nil {
		return "fatal tunnel error"
	}
	return e.Cause.Error()
}

func (e *ErrFatal) Unwrap() error { return e.Cause }

// ClassifyError inspects an error to decide whether the tunnel should stop
// immediately (port in use, permission denied, auth failure, bad config) or
// retry with exponential backoff.
func ClassifyError(err error) ErrorClass {
	if err == nil {
		return ErrorTransient
	}
	var fatal *ErrFatal
	if errors.As(err, &fatal) {
		return ErrorFatal
	}
	msg := strings.ToLower(err.Error())
	fatalTokens := []string{
		"address already in use",
		"bind: only one usage of each socket address",
		"permission denied",
		"access is denied",
		"unable to authenticate",
		"handshake failed",
		"authentication failed",
		"passphrase",
		"host key mismatch",
		"known_hosts",
		"not found",
		"invalid tunnel",
		"unsupported tunnel type",
		"invalid port",
		"application is locked",
	}
	for _, token := range fatalTokens {
		if strings.Contains(msg, token) {
			return ErrorFatal
		}
	}
	return ErrorTransient
}

// ReconnectBackoff computes 3s -> 6s -> 12s -> 24s -> 48s -> 60s capped backoff.
func ReconnectBackoff(attempt int) time.Duration {
	if attempt <= 1 {
		return initialReconnectBackoff
	}
	shift := attempt - 1
	if shift > 6 {
		shift = 6
	}
	d := initialReconnectBackoff * time.Duration(1<<shift)
	if d > maxReconnectBackoff {
		return maxReconnectBackoff
	}
	return d
}
