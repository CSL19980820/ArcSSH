package crypto

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
)

// classifyDarwinSecurityErr maps `/usr/bin/security` failures to structured
// keystore errors. Only exit code 44 (errSecItemNotFound) is treated as
// ErrKeystoreNotFound; locks, cancellations, timeouts, auth failures, and
// unexpected statuses map to ErrKeystoreDenied so existing keys are never
// overwritten.
func classifyDarwinSecurityErr(err error, stderr string, timedOut bool) error {
	if timedOut || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return fmt.Errorf("%w: macOS Keychain access timed out or was cancelled", ErrKeystoreDenied)
	}
	if err == nil {
		return nil
	}
	if errors.Is(err, exec.ErrNotFound) {
		return fmt.Errorf("%w: security CLI not found: %v", ErrKeystoreUnavailable, err)
	}
	msg := strings.TrimSpace(stderr)
	lower := strings.ToLower(msg)

	var exitErr *exec.ExitError
	exitCode := -1
	if errors.As(err, &exitErr) {
		exitCode = exitErr.ExitCode()
	}

	if exitCode == 44 || strings.Contains(lower, "errsecitemnotfound") {
		return fmt.Errorf("%w: macOS Keychain item not found", ErrKeystoreNotFound)
	}
	if strings.Contains(lower, "errsecdiskfull") || strings.Contains(lower, "keychain is full") {
		return fmt.Errorf("%w: %s", ErrKeystoreFull, msg)
	}
	if exitCode == 36 || exitCode == 51 || exitCode == 128 ||
		strings.Contains(lower, "interaction is not allowed") ||
		strings.Contains(lower, "user canceled") ||
		strings.Contains(lower, "user cancelled") ||
		strings.Contains(lower, "denied") ||
		strings.Contains(lower, "locked") ||
		strings.Contains(lower, "auth failed") ||
		strings.Contains(lower, "-25293") ||
		strings.Contains(lower, "-25308") ||
		strings.Contains(lower, "-128") {
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("%w (exit=%d): %s", ErrKeystoreDenied, exitCode, msg)
	}
	if exitCode >= 0 {
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("%w (exit=%d): %s", ErrKeystoreDenied, exitCode, msg)
	}
	return fmt.Errorf("%w: %v", ErrKeystoreUnavailable, err)
}

// classifyDarwinSecurityExitCode classifies raw exit status directly for platform
// and unit verification without needing an *exec.ExitError instance.
func classifyDarwinSecurityExitCode(exitCode int, stderr string, timedOut bool) error {
	if timedOut {
		return fmt.Errorf("%w: macOS Keychain access timed out or was cancelled", ErrKeystoreDenied)
	}
	if exitCode == 0 {
		return nil
	}
	msg := strings.TrimSpace(stderr)
	lower := strings.ToLower(msg)
	if exitCode == 44 || strings.Contains(lower, "errsecitemnotfound") {
		return fmt.Errorf("%w: macOS Keychain item not found", ErrKeystoreNotFound)
	}
	if strings.Contains(lower, "errsecdiskfull") || strings.Contains(lower, "keychain is full") {
		return fmt.Errorf("%w: %s", ErrKeystoreFull, msg)
	}
	if msg == "" {
		msg = fmt.Sprintf("security exited with code %d", exitCode)
	}
	return fmt.Errorf("%w (exit=%d): %s", ErrKeystoreDenied, exitCode, msg)
}

// classifyLinuxSecretToolErr distinguishes missing keyring item
// (ErrKeystoreNotFound) from locked/denied/cancelled access (ErrKeystoreDenied)
// and missing Secret Service / D-Bus daemon (ErrKeystoreUnavailable).
func classifyLinuxSecretToolErr(exitCode int, err error, stdout, stderr string, hasDBus, timedOut bool) error {
	if timedOut || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return fmt.Errorf("%w: Linux secret-tool access timed out or was cancelled", ErrKeystoreDenied)
	}
	if errors.Is(err, exec.ErrNotFound) {
		return fmt.Errorf("%w: secret-tool not installed", ErrKeystoreUnavailable)
	}
	trimmedOut := strings.TrimSpace(stdout)
	msg := strings.TrimSpace(stderr)
	lower := strings.ToLower(msg)

	if err == nil && exitCode == 0 {
		if trimmedOut == "" {
			return fmt.Errorf("%w: secret-tool returned empty result", ErrKeystoreNotFound)
		}
		return nil
	}

	// Explicit denial, lock, cancellation, or authentication refusal MUST fail
	// closed with ErrKeystoreDenied (never overwrite or fall back to file key).
	for _, kw := range []string{
		"denied", "rejected", "cancelled", "canceled", "locked", "dismissed",
		"not authorized", "authorization", "authentication", "prompt", "timeout", "timed out",
	} {
		if strings.Contains(lower, kw) {
			return fmt.Errorf("%w: %s", ErrKeystoreDenied, msg)
		}
	}

	// Unavailable Secret Service / D-Bus session (headless servers, no keyring daemon).
	for _, kw := range []string{
		"cannot autolaunch d-bus", "dbus", "d-bus", "org.freedesktop.secrets",
		"no such interface", "serviceunknown", "cannot connect", "failed to connect",
		"no display", "cannot open display", "not running", "no such object path",
	} {
		if strings.Contains(lower, kw) {
			return fmt.Errorf("%w: %s", ErrKeystoreUnavailable, msg)
		}
	}
	if !hasDBus && (exitCode != 0 || err != nil) && msg == "" {
		return fmt.Errorf("%w: no D-Bus session available", ErrKeystoreUnavailable)
	}

	// secret-tool lookup commonly exits 1 with empty stderr (or "not found") when absent.
	if exitCode == 1 && (msg == "" || strings.Contains(lower, "not found") || strings.Contains(lower, "no matching") || strings.Contains(lower, "no item")) {
		return fmt.Errorf("%w: secret-tool item missing", ErrKeystoreNotFound)
	}
	if strings.Contains(lower, "quota") || strings.Contains(lower, "full") || strings.Contains(lower, "too many") {
		return fmt.Errorf("%w: %s", ErrKeystoreFull, msg)
	}

	if msg == "" && err != nil {
		msg = err.Error()
	}
	return fmt.Errorf("%w (exit=%d): %s", ErrKeystoreDenied, exitCode, msg)
}

func looksLikeHistoricalGCM(data []byte) bool {
	return bytes.Contains(data, []byte(prefixGCM))
}
