//go:build !windows && !unix

package fidoaskpass

import "errors"

func listen(string) (ListenCloser, string, error) {
	return nil, "", errors.New("fidoaskpass is not supported on this platform")
}

func dial(string) (Conn, error) {
	return nil, errors.New("fidoaskpass is not supported on this platform")
}
