package zmodem

import "bytes"

// TriggerDirection distinguishes remote sz (sending -> download) vs rz (receiving -> upload).
type TriggerDirection uint8

const (
	TriggerDownload TriggerDirection = iota + 1 // peer runs sz (ZRQINIT)
	TriggerUpload                               // peer runs rz (ZRINIT)
)

// Trigger describes a detected ZMODEM start sequence in the terminal output stream.
type Trigger struct {
	Direction TriggerDirection
	InitFrame []byte
}

// TailSize is the maximum prefix bytes callers should carry across read chunks so
// split ZMODEM initiation sequences across packet boundaries are detected reliably.
const TailSize = 24

var (
	zmodemSyncPrefix = []byte("**\x18B")
	rzSyncPrefix     = []byte("rz\r**\x18B")
)

// MatchTrigger scans buf for a ZMODEM initiation hex header (ZRQINIT from sz, or
// ZRINIT from rz), handling headers split across arbitrary read boundaries.
//
// When a complete initiation header is present, ok is true and [start:end] covers
// the trigger (including optional "rz\r" prefix and hex header bytes).
// When only an incomplete prefix appears near the end of buf, more is true and
// start tells the caller where to slice the retained tail.
func MatchTrigger(buf []byte) (start, end int, trig Trigger, ok, more bool) {
	// Look for "**\x18B" hex-header introducer, optionally preceded by "rz\r".
	idx := bytes.Index(buf, zmodemSyncPrefix)
	if idx < 0 {
		// Check whether buf ends with a partial prefix ("rz\r**...", "*\x18", etc.).
		for _, candidate := range [][]byte{rzSyncPrefix, zmodemSyncPrefix} {
			for n := min(len(buf), len(candidate)-1); n > 0; n-- {
				if bytes.HasSuffix(buf, candidate[:n]) {
					return len(buf) - n, 0, Trigger{}, false, true
				}
			}
		}
		// Check if buf ends with trailing "r" or "rz" or "*" or "**"
		return 0, 0, Trigger{}, false, false
	}

	start = idx
	if idx >= 3 && bytes.Equal(buf[idx-3:idx], []byte("rz\r")) {
		start = idx - 3
	} else if idx >= 4 && bytes.Equal(buf[idx-4:idx], []byte("rz\r\n")) {
		start = idx - 4
	}

	var p parser
	endPos := idx
	var parsed bool
	for i := idx; i < len(buf) && i < idx+24; i++ {
		ev := p.step(buf[i])
		if ev == evHeader {
			endPos = i + 1
			parsed = true
			// Consume optional immediate CR / LF / XON trailer inside buf if already buffered.
			for endPos < len(buf) && (buf[endPos] == '\r' || buf[endPos] == '\n' || buf[endPos] == 0x8d || buf[endPos] == 0x8a || buf[endPos] == xon) {
				endPos++
			}
			break
		}
		if ev == evBadHeader {
			return 0, 0, Trigger{}, false, false
		}
	}
	if !parsed {
		return start, 0, Trigger{}, false, true
	}

	var dir TriggerDirection
	switch p.hdr.kind {
	case zRQINIT:
		dir = TriggerDownload
	case zRINIT:
		dir = TriggerUpload
	default:
		return 0, 0, Trigger{}, false, false
	}
	frameCopy := append([]byte(nil), buf[idx:endPos]...)
	return start, endPos, Trigger{Direction: dir, InitFrame: frameCopy}, true, false
}
