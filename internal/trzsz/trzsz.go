// Package trzsz implements the terminal-stream side of the trzsz (trz / tsz)
// in-band file transfer protocol using a pure Go state machine.
package trzsz

import (
	"bytes"
	"compress/zlib"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

var (
	ErrCancelled = errors.New("trzsz: transfer cancelled")
	ErrDeclined  = errors.New("trzsz: transfer declined")
)

// Trigger represents a trzsz initiation banner printed by remote trz/tsz.
type Trigger struct {
	// Mode: 'S' (tsz send -> download), 'R' (trz receive -> upload), 'D'/'F' (directory/files upload).
	Mode    byte
	Version [3]int
}

// Sending reports whether the terminal should send files (upload to remote trz).
func (t Trigger) Sending() bool { return t.Mode != 'S' }

// Directory reports whether the remote program expects a directory tree.
func (t Trigger) Directory() bool { return t.Mode == 'D' || t.Mode == 'F' }

const triggerMarker = "::TRZSZ:TRANSFER:"

var triggerIntroducers = [...]string{"\x1b7\x07", "\x1b[s", "\x1b7"}

const triggerLimit = 256

// TailSize is the number of trailing bytes a terminal stream reader should keep
// between reads so split trigger announcements across packet boundaries are caught.
const TailSize = 3 + len(triggerMarker) - 1

// MatchTrigger scans buf for a trzsz trigger announcement, supporting banners
// split across packet boundaries.
//
// When a complete trigger is found, ok is true and [start:end] covers the entire
// trigger sequence including its trailing newline. When a trigger prefix began
// but has not finished yet, more is true and start gives its slice offset.
func MatchTrigger(buf []byte) (start, end int, trigger Trigger, ok, more bool) {
	marker := bytes.LastIndex(buf, []byte(triggerMarker))
	if marker < 0 {
		// Also guard against partial introducer+marker prefixes near the end of buf
		// by letting callers retain up to TailSize bytes when needed.
		return 0, 0, Trigger{}, false, false
	}
	index := -1
	for _, introducer := range triggerIntroducers {
		if bytes.HasSuffix(buf[:marker], []byte(introducer)) {
			index = marker - len(introducer)
			break
		}
	}
	if index < 0 {
		return 0, 0, Trigger{}, false, false
	}
	rest := buf[marker+len(triggerMarker):]
	if len(rest) > triggerLimit {
		return 0, 0, Trigger{}, false, false
	}
	newline := bytes.IndexByte(rest, '\n')
	if newline < 0 {
		return index, 0, Trigger{}, false, true
	}
	line := strings.TrimRight(string(rest[:newline]), "\r")
	trigger, ok = parseTriggerLine(line)
	if !ok {
		return 0, 0, Trigger{}, false, false
	}
	return index, marker + len(triggerMarker) + newline + 1, trigger, true, false
}

// parseTriggerLine parses "M:VERSION[:UNIQUEID[:PORT]]".
func parseTriggerLine(line string) (Trigger, bool) {
	fields := strings.Split(line, ":")
	if len(fields) < 2 || len(fields[0]) != 1 {
		return Trigger{}, false
	}
	trigger := Trigger{Mode: fields[0][0]}
	switch trigger.Mode {
	case 'S', 'R', 'D', 'F':
	default:
		return Trigger{}, false
	}
	parts := strings.Split(fields[1], ".")
	if len(parts) != 3 {
		return Trigger{}, false
	}
	for i, part := range parts {
		value, err := strconv.Atoi(part)
		if err != nil || value < 0 || value > 1<<20 {
			return Trigger{}, false
		}
		trigger.Version[i] = value
	}
	for _, field := range fields[2:] {
		if field == "" {
			return Trigger{}, false
		}
		if _, err := strconv.ParseUint(field, 10, 64); err != nil {
			return Trigger{}, false
		}
	}
	if len(fields) > 4 {
		return Trigger{}, false
	}
	return trigger, true
}

// EncodeText zlib-compresses and base64-encodes a trzsz payload.
func EncodeText(data []byte) string {
	var buf bytes.Buffer
	w := zlib.NewWriter(&buf)
	_, _ = w.Write(data)
	_ = w.Close()
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

// DecodeText base64-decodes and zlib-decompresses a trzsz payload bounded by limit bytes.
func DecodeText(text string, limit int64) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(text)
	if err != nil {
		return nil, fmt.Errorf("trzsz: %w", err)
	}
	r, err := zlib.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("trzsz: %w", err)
	}
	defer r.Close()
	decoded, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, fmt.Errorf("trzsz: %w", err)
	}
	if int64(len(decoded)) > limit {
		return nil, errors.New("trzsz: payload exceeds maximum allowed size")
	}
	return decoded, nil
}

type declaration struct {
	Lang         string `json:"lang"`
	Version      string `json:"version"`
	Confirm      bool   `json:"confirm"`
	Newline      string `json:"newline"`
	Protocol     int    `json:"protocol"`
	Binary       bool   `json:"binary"`
	SupportDir   bool   `json:"support_dir"`
	Tunnel       bool   `json:"tunnel"`
	SupportFork  bool   `json:"fork"`
	TmuxInteract bool   `json:"tmuxcc"`
}

func declarationFor(confirm bool) declaration {
	return declaration{
		Lang:       "go",
		Version:    "1.0.0",
		Confirm:    confirm,
		Newline:    "\n",
		Protocol:   1,
		Binary:     false,
		SupportDir: true,
	}
}

type config struct {
	Binary   bool `json:"binary"`
	Dir      bool `json:"directory"`
	Protocol int  `json:"protocol"`
}

func parseConfig(payload string) (config, error) {
	var cfg config
	if err := json.Unmarshal([]byte(payload), &cfg); err != nil {
		return config{}, fmt.Errorf("trzsz: bad configuration: %w", err)
	}
	if cfg.Protocol > 1 {
		return config{}, fmt.Errorf("trzsz: unsupported protocol version %d", cfg.Protocol)
	}
	return cfg, nil
}
