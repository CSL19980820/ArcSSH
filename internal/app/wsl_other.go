//go:build !windows

package app

import (
	"arcssh/internal/localpty"
	"context"
)

func runWSLListQuiet(context.Context) ([]byte, error) {
	return nil, localpty.ErrWSLUnsupported
}
