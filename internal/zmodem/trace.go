package zmodem

import "strconv"

type traceKind uint8

const (
	traceRx traceKind = iota
	traceTx
	traceBad
	traceTimeout
	traceNote
)

type traceEntry struct {
	kind     traceKind
	frame    byte
	data     bool
	position uint32
	note     string
}

const traceSize = 96

type trace struct {
	entries [traceSize]traceEntry
	total   int
}

func (t *trace) add(e traceEntry) {
	t.entries[t.total%traceSize] = e
	t.total++
}

func (t *trace) rx(kind byte, position uint32)      { t.add(traceEntry{kind: traceRx, frame: kind, position: position}) }
func (t *trace) tx(kind byte, position uint32)      { t.add(traceEntry{kind: traceTx, frame: kind, position: position}) }
func (t *trace) txData(end byte, position uint32)   { t.add(traceEntry{kind: traceTx, frame: end, data: true, position: position}) }
func (t *trace) note(text string, position uint32)  { t.add(traceEntry{kind: traceNote, note: text, position: position}) }

func (t *trace) lines() []string {
	n := min(t.total, traceSize)
	out := make([]string, 0, n+1)
	if t.total > n {
		out = append(out, "("+strconv.Itoa(t.total-n)+" earlier entries dropped)")
	}
	for i := t.total - n; i < t.total; i++ {
		out = append(out, t.entries[i%traceSize].String())
	}
	return out
}

func (e traceEntry) String() string {
	switch e.kind {
	case traceRx:
		return "rx " + frameName(e.frame) + " " + strconv.FormatUint(uint64(e.position), 10)
	case traceTx:
		if e.data {
			return "tx data end=" + endName(e.frame) + " @" + strconv.FormatUint(uint64(e.position), 10)
		}
		return "tx " + frameName(e.frame) + " " + strconv.FormatUint(uint64(e.position), 10)
	case traceBad:
		return "rx damaged " + e.note
	case traceTimeout:
		return "timeout " + e.note
	default:
		return e.note + " " + strconv.FormatUint(uint64(e.position), 10)
	}
}

var frameNames = [...]string{
	zRQINIT: "ZRQINIT", zRINIT: "ZRINIT", zSINIT: "ZSINIT", zACK: "ZACK", zFILE: "ZFILE",
	zSKIP: "ZSKIP", zNAK: "ZNAK", zABORT: "ZABORT", zFIN: "ZFIN", zRPOS: "ZRPOS",
	zDATA: "ZDATA", zEOF: "ZEOF", zFERR: "ZFERR", zCRC: "ZCRC", zCHALLENGE: "ZCHALLENGE",
	zCOMPL: "ZCOMPL", zCAN: "ZCAN", zFREECNT: "ZFREECNT", zCOMMAND: "ZCOMMAND",
}

func frameName(kind byte) string {
	if int(kind) < len(frameNames) && frameNames[kind] != "" {
		return frameNames[kind]
	}
	return "frame" + strconv.Itoa(int(kind))
}

func endName(end byte) string {
	switch end {
	case zcrce:
		return "ZCRCE"
	case zcrcg:
		return "ZCRCG"
	case zcrcq:
		return "ZCRCQ"
	case zcrcw:
		return "ZCRCW"
	default:
		return "?"
	}
}

type Tracer interface {
	Trace() []string
}

func (s senderState) String() string {
	switch s {
	case sWaitRINIT:
		return "waiting for ZRINIT"
	case sWaitRPOS:
		return "waiting for ZRPOS"
	case sData:
		return "sending data"
	case sWaitEOF:
		return "waiting for ZEOF ack"
	case sWaitFIN:
		return "waiting for ZFIN"
	}
	return "unknown"
}

func (s receiverState) String() string {
	switch s {
	case rIdle:
		return "idle"
	case rSINIT:
		return "reading ZSINIT"
	case rFileInfo:
		return "reading file info"
	case rData:
		return "receiving data"
	case rResync:
		return "waiting for resync"
	case rCommand:
		return "rejecting ZCOMMAND"
	case rWaitOver:
		return "waiting for OO"
	}
	return "unknown"
}
