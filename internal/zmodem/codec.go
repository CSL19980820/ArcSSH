// Package zmodem implements the ZMODEM in-band terminal file transfer protocol
// (Receiver and Sender state machines, CRC-16/CRC-32 framing, resume via ZRPOS,
// ZCOMMAND rejection, symlink-safe atomic staging, and Leftover restoration).
package zmodem

import "hash/crc32"

const (
	zpad   = '*'
	zdle   = 0x18
	zbin   = 'A' // 16-bit CRC binary header
	zhex   = 'B' // 16-bit CRC hex header
	zbin32 = 'C' // 32-bit CRC binary header
	xon    = 0x11
	xoff   = 0x13
)

// Frame types defined by the ZMODEM specification.
const (
	zRQINIT    = 0
	zRINIT     = 1
	zSINIT     = 2
	zACK       = 3
	zFILE      = 4
	zSKIP      = 5
	zNAK       = 6
	zABORT     = 7
	zFIN       = 8
	zRPOS      = 9
	zDATA      = 10
	zEOF       = 11
	zFERR      = 12
	zCRC       = 13
	zCHALLENGE = 14
	zCOMPL     = 15
	zCAN       = 16
	zFREECNT   = 17
	zCOMMAND   = 18
)

// Data subpacket endings.
const (
	zcrce = 'h' // end of frame, header follows
	zcrcg = 'i' // frame continues, no ack needed
	zcrcq = 'j' // frame continues, ack needed
	zcrcw = 'k' // end of frame, ack needed
)

// ZRINIT ZF0 capability flags.
const (
	canFDX  = 0x01
	canOVIO = 0x02
	canFC32 = 0x20
	escCtl  = 0x40
)

type header struct {
	kind     byte
	position uint32
	flags    [4]byte
	crc32    bool
	hex      bool
}

func crc16Step(crc uint16, b byte) uint16 {
	crc ^= uint16(b) << 8
	for range 8 {
		if crc&0x8000 != 0 {
			crc = crc<<1 ^ 0x1021
		} else {
			crc <<= 1
		}
	}
	return crc
}

var crc16Table = func() (table [256]uint16) {
	for i := range table {
		table[i] = crc16Step(0, byte(i))
	}
	return
}()

func crc16Fast(crc uint16, data []byte) uint16 {
	for _, b := range data {
		crc = crc<<8 ^ crc16Table[byte(crc>>8)^b]
	}
	return crc
}

func crc32Update(crc uint32, data []byte) uint32 {
	return crc32.Update(crc, crc32.IEEETable, data)
}

func positionBytes(position uint32) [4]byte {
	return [4]byte{byte(position), byte(position >> 8), byte(position >> 16), byte(position >> 24)}
}

func needsEscape(b, prev byte, control bool) bool {
	if control && b&0x60 == 0 {
		return true
	}
	switch b {
	case zdle, 0x10, 0x90, xon, 0x91, xoff, 0x93:
		return true
	case 0x0d, 0x8d:
		// Guard CR after '@' against Telnet escape sequences.
		return prev&0x7f == '@'
	}
	return false
}

func appendEscaped(dst, data []byte, prev byte, control bool) ([]byte, byte) {
	for _, b := range data {
		switch {
		case control && (b == 0x7f || b == 0xff):
			dst = append(dst, zdle, 'l'+(b>>7))
		case needsEscape(b, prev, control):
			dst = append(dst, zdle, b^0x40)
		default:
			dst = append(dst, b)
		}
		prev = b
	}
	return dst, prev
}

func isHeaderEnd(b byte) bool {
	return b == '\r' || b == '\n' || b == 0x8d || b == 0x8a
}

const hexDigits = "0123456789abcdef"

func appendHexHeader(dst []byte, kind byte, args [4]byte) []byte {
	dst = append(dst, zpad, zpad, zdle, zhex)
	body := [5]byte{kind, args[0], args[1], args[2], args[3]}
	crc := crc16Fast(0, body[:])
	for _, b := range body {
		dst = append(dst, hexDigits[b>>4], hexDigits[b&15])
	}
	dst = append(dst,
		hexDigits[byte(crc>>12)&15],
		hexDigits[byte(crc>>8)&15],
		hexDigits[byte(crc>>4)&15],
		hexDigits[byte(crc)&15],
	)
	dst = append(dst, '\r', '\n'|0x80)
	if kind != zACK && kind != zFIN {
		dst = append(dst, xon)
	}
	return dst
}

func appendBinaryHeader(dst []byte, kind byte, args [4]byte, wide, control bool) []byte {
	dst = append(dst, zpad, zdle)
	body := [5]byte{kind, args[0], args[1], args[2], args[3]}
	var prev byte
	if wide {
		dst = append(dst, zbin32)
		dst, prev = appendEscaped(dst, body[:], 0, control)
		crc := crc32Update(0, body[:])
		sum := [4]byte{byte(crc), byte(crc >> 8), byte(crc >> 16), byte(crc >> 24)}
		dst, _ = appendEscaped(dst, sum[:], prev, control)
		return dst
	}
	dst = append(dst, zbin)
	dst, prev = appendEscaped(dst, body[:], 0, control)
	crc := crc16Fast(0, body[:])
	sum := [2]byte{byte(crc >> 8), byte(crc)}
	dst, _ = appendEscaped(dst, sum[:], prev, control)
	return dst
}

func appendSubpacket(dst, data []byte, end byte, wide, control bool) []byte {
	var prev byte
	dst, prev = appendEscaped(dst, data, 0, control)
	dst = append(dst, zdle, end)
	if wide {
		crc := crc32Update(crc32Update(0, data), []byte{end})
		sum := [4]byte{byte(crc), byte(crc >> 8), byte(crc >> 16), byte(crc >> 24)}
		dst, _ = appendEscaped(dst, sum[:], prev, control)
		return dst
	}
	crc := crc16Fast(crc16Fast(0, data), []byte{end})
	sum := [2]byte{byte(crc >> 8), byte(crc)}
	dst, _ = appendEscaped(dst, sum[:], prev, control)
	return dst
}

var cancelSequence = []byte{zdle, zdle, zdle, zdle, zdle, zdle, zdle, zdle, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8}
