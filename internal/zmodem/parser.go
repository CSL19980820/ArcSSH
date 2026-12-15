package zmodem

type parser struct {
	state parserState
	esc   bool
	cans  int

	format byte
	raw    [9]byte
	count  int
	want   int

	hex     [14]byte
	hexSeen int

	wide    bool
	data    []byte
	end     byte
	checked int
	check   [4]byte

	hexTrailer bool
	trailCR    bool

	hdr header
}

type parserState uint8

const (
	stSeek parserState = iota
	stPad
	stFormat
	stBinaryHeader
	stHexHeader
	stHexTrailer
	stData
	stDataCheck
)

const maxSubpacket = 16 << 10

type event uint8

const (
	evNone event = iota
	evHeader
	evBadHeader
	evData
	evBadData
	evCancel
)

func (p *parser) wantData(wide bool) {
	p.wide, p.data, p.esc = wide, p.data[:0], false
	if p.hexTrailer {
		p.hexTrailer, p.trailCR, p.state = false, false, stHexTrailer
		return
	}
	p.state = stData
}

func (p *parser) resyncData(wide bool) {
	p.hexTrailer = false
	p.wantData(wide)
}

func (p *parser) step(b byte) event {
	p.hexTrailer = false
	if b == zdle {
		p.cans++
		if p.cans >= 5 {
			p.cans = 0
			p.state, p.esc = stSeek, false
			return evCancel
		}
	} else {
		p.cans = 0
	}
	switch p.state {
	case stSeek:
		if b == zpad {
			p.state = stPad
		}
	case stPad:
		switch b {
		case zpad:
		case zdle:
			p.state = stFormat
		default:
			p.state = stSeek
		}
	case stFormat:
		p.format = b
		p.count = 0
		switch b {
		case zbin:
			p.state, p.want, p.esc = stBinaryHeader, 7, false
		case zbin32:
			p.state, p.want, p.esc = stBinaryHeader, 9, false
		case zhex:
			p.state, p.hexSeen = stHexHeader, 0
		default:
			p.state = stSeek
		}
	case stBinaryHeader:
		val, status := p.unescape(b)
		switch status {
		case escMore:
		case escByte:
			p.raw[p.count] = val
			p.count++
			if p.count == p.want {
				p.state = stSeek
				return p.finishBinaryHeader()
			}
		default:
			p.state = stSeek
			return evBadHeader
		}
	case stHexHeader:
		if b == xon || b == xoff {
			return evNone
		}
		d := hexValue(b)
		if d < 0 {
			p.state = stSeek
			return evBadHeader
		}
		p.hex[p.hexSeen] = byte(d)
		p.hexSeen++
		if p.hexSeen == len(p.hex) {
			p.state = stSeek
			return p.finishHexHeader()
		}
	case stHexTrailer:
		switch b {
		case xon, xoff, 0x91, 0x93:
			return evNone
		case '\r', 0x8d:
			if !p.trailCR {
				p.trailCR = true
				return evNone
			}
		case '\n', 0x8a:
			p.state = stData
			return evNone
		}
		p.state = stData
		return p.stepData(b)
	case stData:
		return p.stepData(b)
	case stDataCheck:
		val, status := p.unescape(b)
		switch status {
		case escMore:
		case escByte:
			p.check[p.checked] = val
			p.checked++
			if p.checked == p.checkSize() {
				return p.finishData()
			}
		default:
			p.state = stSeek
			return evBadData
		}
	}
	return evNone
}

func (p *parser) stepData(b byte) event {
	val, status := p.unescape(b)
	switch status {
	case escMore:
	case escByte:
		if len(p.data) >= maxSubpacket {
			p.state = stSeek
			return evBadData
		}
		p.data = append(p.data, val)
	case escEnd:
		p.end, p.state, p.checked = val, stDataCheck, 0
	default:
		p.state = stSeek
		return evBadData
	}
	return evNone
}

func (p *parser) checkSize() int {
	if p.wide {
		return 4
	}
	return 2
}

func hexValue(b byte) int {
	switch {
	case b >= '0' && b <= '9':
		return int(b - '0')
	case b >= 'a' && b <= 'f':
		return int(b-'a') + 10
	case b >= 'A' && b <= 'F':
		return int(b-'A') + 10
	}
	return -1
}

type escStatus uint8

const (
	escMore escStatus = iota
	escByte
	escEnd
	escBad
)

func (p *parser) unescape(b byte) (byte, escStatus) {
	if p.esc {
		p.esc = false
		switch {
		case b >= zcrce && b <= zcrcw:
			return b, escEnd
		case b == 'l':
			return 0x7f, escByte
		case b == 'm':
			return 0xff, escByte
		case b&0x60 == 0x40:
			return b ^ 0x40, escByte
		}
		return 0, escBad
	}
	switch b {
	case zdle:
		p.esc = true
		return 0, escMore
	case xon, xoff, 0x91, 0x93:
		return 0, escMore
	}
	return b, escByte
}

func (p *parser) finishBinaryHeader() event {
	body := p.raw[:5]
	if p.format == zbin {
		got := uint16(p.raw[5])<<8 | uint16(p.raw[6])
		if crc16Fast(0, body) != got {
			return evBadHeader
		}
	} else {
		got := uint32(p.raw[5]) | uint32(p.raw[6])<<8 | uint32(p.raw[7])<<16 | uint32(p.raw[8])<<24
		if crc32Update(0, body) != got {
			return evBadHeader
		}
	}
	p.setHeader(body, p.format == zbin32, false)
	return evHeader
}

func (p *parser) finishHexHeader() event {
	var raw [7]byte
	for i := range raw {
		raw[i] = p.hex[2*i]<<4 | p.hex[2*i+1]
	}
	if crc16Fast(0, raw[:5]) != uint16(raw[5])<<8|uint16(raw[6]) {
		return evBadHeader
	}
	p.setHeader(raw[:5], false, true)
	p.hexTrailer = true
	return evHeader
}

func (p *parser) setHeader(body []byte, wide, hex bool) {
	p.hdr = header{
		kind:     body[0],
		position: uint32(body[1]) | uint32(body[2])<<8 | uint32(body[3])<<16 | uint32(body[4])<<24,
		flags:    [4]byte{body[1], body[2], body[3], body[4]},
		crc32:    wide,
		hex:      hex,
	}
}

func (p *parser) finishData() event {
	ok := false
	if p.wide {
		got := uint32(p.check[0]) | uint32(p.check[1])<<8 | uint32(p.check[2])<<16 | uint32(p.check[3])<<24
		ok = crc32Update(crc32Update(0, p.data), []byte{p.end}) == got
	} else {
		got := uint16(p.check[0])<<8 | uint16(p.check[1])
		ok = crc16Fast(crc16Fast(0, p.data), []byte{p.end}) == got
	}
	if !ok {
		p.state = stSeek
		return evBadData
	}
	if p.end == zcrcg || p.end == zcrcq {
		p.state = stData
		return evData
	}
	p.state = stSeek
	return evData
}

func (p *parser) resumeData() {
	p.data = p.data[:0]
}
