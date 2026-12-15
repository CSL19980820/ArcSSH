//go:build !windows

package main

import "context"

// watchParent is a no-op on non-Windows systems where stdin reaches EOF cleanly
// when the parent MCP client exits.
func watchParent(_ context.CancelFunc) (stop func()) {
	return func() {}
}
