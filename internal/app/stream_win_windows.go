//go:build windows

package app

import (
	"arcssh/internal/monitor"
	"context"
)

func runWindowsStreamMonitor(ctx context.Context, runner monitor.StreamRunner, intervalSec int, onSample func(monitor.StreamSample)) error {
	return monitor.RunWindowsStream(ctx, runner, intervalSec, onSample)
}
