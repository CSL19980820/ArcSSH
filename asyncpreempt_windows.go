//go:build windows

package main

import (
	"encoding/binary"
	"log"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"unsafe"

	winsys "golang.org/x/sys/windows"
)

const asyncPreemptOffSetting = "asyncpreemptoff=1"

// checkAsyncPreemptHooks inspects Windows thread-control APIs used by Go's runtime.preemptM.
// If an EDR/DLP DLL hooks those APIs and GODEBUG does not already configure asyncpreemptoff,
// it relaunches the current executable once with GODEBUG=asyncpreemptoff=1 appended and returns true.
func checkAsyncPreemptHooks() bool {
	env := os.Environ()
	if hasGodebugKey(env, "asyncpreemptoff") {
		return false
	}
	if !preemptionAPIHooked() {
		return false
	}
	exe, err := os.Executable()
	if err != nil {
		log.Printf("arcssh: resolve executable for asyncpreemptoff relaunch: %v", err)
		return false
	}
	cmd := exec.Command(exe, os.Args[1:]...)
	cmd.Env = withAsyncPreemptOff(env)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		log.Printf("arcssh: relaunch with GODEBUG=%s: %v", asyncPreemptOffSetting, err)
		return false
	}
	return true
}

func hasGodebugKey(env []string, key string) bool {
	value, ok := lastEnvValue(env, "GODEBUG")
	if !ok {
		return false
	}
	for field := range strings.SplitSeq(value, ",") {
		name, _, hasEq := strings.Cut(field, "=")
		if hasEq && name == key {
			return true
		}
	}
	return false
}

func withAsyncPreemptOff(env []string) []string {
	out := make([]string, 0, len(env)+1)
	found := false
	lastIdx := -1
	for i, entry := range env {
		name, _, hasEq := strings.Cut(entry, "=")
		if hasEq && strings.EqualFold(name, "GODEBUG") {
			lastIdx = i
		}
	}
	for i, entry := range env {
		name, value, hasEq := strings.Cut(entry, "=")
		if hasEq && strings.EqualFold(name, "GODEBUG") {
			if i != lastIdx {
				continue
			}
			found = true
			if value == "" {
				out = append(out, "GODEBUG="+asyncPreemptOffSetting)
			} else {
				out = append(out, "GODEBUG="+value+","+asyncPreemptOffSetting)
			}
			continue
		}
		out = append(out, entry)
	}
	if !found {
		out = append(out, "GODEBUG="+asyncPreemptOffSetting)
	}
	return out
}

func lastEnvValue(env []string, key string) (string, bool) {
	var value string
	found := false
	for _, entry := range env {
		name, val, hasEq := strings.Cut(entry, "=")
		if hasEq && strings.EqualFold(name, key) {
			value = val
			found = true
		}
	}
	return value, found
}

func ntSyscallHooked(goarch string, code []byte) bool {
	switch goarch {
	case "amd64":
		if len(code) < 4 {
			return false
		}
		return code[0] != 0x4c || code[1] != 0x8b || code[2] != 0xd1 || code[3] != 0xb8
	case "arm64":
		if len(code) < 8 {
			return false
		}
		insn0 := binary.LittleEndian.Uint32(code[0:4])
		insn1 := binary.LittleEndian.Uint32(code[4:8])
		return (insn0&0xffe0001f) != 0xd4000001 || insn1 != 0xd65f03c0
	default:
		return false
	}
}

type memReader func(addr uint64, buf []byte) int
type trustedAddr func(addr uint64) bool

func win32WrapperHooked(goarch string, addr uint64, read memReader, trusted trustedAddr) bool {
	if addr == 0 || !trusted(addr) {
		return true
	}
	const maxHops = 4
	cur := addr
	for range maxHops {
		var code [16]byte
		n := read(cur, code[:])
		if n == 0 {
			return false
		}
		target, jumped := decodeJumpTarget(goarch, cur, code[:n], read)
		if !jumped {
			return false
		}
		if target == 0 || !trusted(target) || target == cur {
			return true
		}
		cur = target
	}
	return true
}

func decodeJumpTarget(goarch string, addr uint64, code []byte, read memReader) (uint64, bool) {
	switch goarch {
	case "amd64":
		return decodeAMD64JumpTarget(addr, code, read)
	case "arm64":
		return decodeARM64JumpTarget(addr, code, read)
	default:
		return 0, false
	}
}

func decodeAMD64JumpTarget(addr uint64, code []byte, read memReader) (uint64, bool) {
	if len(code) < 2 {
		return 0, false
	}
	switch {
	case code[0] == 0xeb:
		rel := int64(int8(code[1]))
		return uint64(int64(addr) + 2 + rel), true
	case code[0] == 0xe9 && len(code) >= 5:
		rel := int64(int32(binary.LittleEndian.Uint32(code[1:5])))
		return uint64(int64(addr) + 5 + rel), true
	case code[0] == 0xff && code[1] == 0x25 && len(code) >= 6:
		disp := int64(int32(binary.LittleEndian.Uint32(code[2:6])))
		return readUint64(read, uint64(int64(addr)+6+disp))
	case code[0] == 0x48 && code[1] == 0xff && code[2] == 0x25 && len(code) >= 7:
		disp := int64(int32(binary.LittleEndian.Uint32(code[3:7])))
		return readUint64(read, uint64(int64(addr)+7+disp))
	case code[0] == 0x48 && code[1] >= 0xb8 && code[1] <= 0xbf &&
		len(code) >= 12 && code[10] == 0xff && code[11] == 0xe0+(code[1]-0xb8):
		return binary.LittleEndian.Uint64(code[2:10]), true
	case code[0] == 0x49 && code[1] >= 0xb8 && code[1] <= 0xbf &&
		len(code) >= 13 && code[10] == 0x41 && code[11] == 0xff && code[12] == 0xe0+(code[1]-0xb8):
		return binary.LittleEndian.Uint64(code[2:10]), true
	case code[0] == 0x68 && len(code) >= 14 &&
		code[5] == 0xc7 && code[6] == 0x44 && code[7] == 0x24 && code[8] == 0x04 && code[13] == 0xc3:
		lo := uint64(binary.LittleEndian.Uint32(code[1:5]))
		hi := uint64(binary.LittleEndian.Uint32(code[9:13]))
		return (hi << 32) | lo, true
	default:
		return 0, false
	}
}

func decodeARM64JumpTarget(addr uint64, code []byte, read memReader) (uint64, bool) {
	if len(code) < 4 {
		return 0, false
	}
	insn0 := binary.LittleEndian.Uint32(code[0:4])
	if (insn0 & 0xfc000000) == 0x14000000 {
		imm := int64(int32(insn0<<6) >> 6)
		return uint64(int64(addr) + (imm << 2)), true
	}
	if len(code) >= 8 {
		insn1 := binary.LittleEndian.Uint32(code[4:8])
		if (insn0&0xff000000) == 0x58000000 && (insn1&0xfffffc1f) == 0xd61f0000 {
			rt := insn0 & 0x1f
			rn := (insn1 >> 5) & 0x1f
			if rt == rn {
				imm19 := int64(int32(insn0<<8) >> 13)
				return readUint64(read, uint64(int64(addr)+(imm19<<2)))
			}
		}
		if len(code) >= 12 {
			insn2 := binary.LittleEndian.Uint32(code[8:12])
			if (insn0&0x9f000000) == 0x90000000 &&
				(insn1&0xffc00000) == 0xf9400000 &&
				(insn2&0xfffffc1f) == 0xd61f0000 {
				rd := insn0 & 0x1f
				rn := (insn1 >> 5) & 0x1f
				rd2 := insn1 & 0x1f
				rn2 := (insn2 >> 5) & 0x1f
				if rd == rn && rd2 == rn2 {
					immlo := (insn0 >> 29) & 0x3
					immhi := (insn0 >> 5) & 0x7ffff
					imm21 := int64(int32(((immhi<<2)|immlo)<<11) >> 11)
					page := int64(addr&^0xfff) + (imm21 << 12)
					off := int64(((insn1 >> 10) & 0xfff) << 3)
					return readUint64(read, uint64(page+off))
				}
			}
		}
	}
	return 0, false
}

func readUint64(read memReader, addr uint64) (uint64, bool) {
	var ptr [8]byte
	if read(addr, ptr[:]) < 8 {
		return 0, false
	}
	return binary.LittleEndian.Uint64(ptr[:]), true
}

func preemptionAPIHooked() bool {
	ntdll := winsys.NewLazySystemDLL("ntdll.dll")
	kernelbase := winsys.NewLazySystemDLL("kernelbase.dll")
	kernel32 := winsys.NewLazySystemDLL("kernel32.dll")

	trustedMods := make(map[winsys.Handle]struct{}, 3)
	for _, dll := range []*winsys.LazyDLL{ntdll, kernelbase, kernel32} {
		if err := dll.Load(); err == nil {
			trustedMods[winsys.Handle(dll.Handle())] = struct{}{}
		}
	}
	getModHandleEx := kernel32.NewProc("GetModuleHandleExW")
	hasModCheck := getModHandleEx.Find() == nil
	trusted := func(addr uint64) bool {
		if !hasModCheck {
			return true
		}
		var mod winsys.Handle
		r1, _, _ := getModHandleEx.Call(
			winsys.GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS|winsys.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
			uintptr(addr),
			uintptr(unsafe.Pointer(&mod)),
		)
		if r1 == 0 {
			return false
		}
		_, ok := trustedMods[mod]
		return ok
	}

	ntNames := []string{
		"NtSuspendThread",
		"NtGetContextThread",
		"NtSetContextThread",
		"NtResumeThread",
	}
	for _, name := range ntNames {
		if code, ok := readProcBytes(ntdll, name); ok && ntSyscallHooked(runtime.GOARCH, code) {
			return true
		}
	}

	checked := make(map[uint64]struct{}, 16)
	for _, dll := range []*winsys.LazyDLL{ntdll, kernel32, kernelbase} {
		for _, name := range []string{
			"NtSuspendThread",
			"NtGetContextThread",
			"NtSetContextThread",
			"NtResumeThread",
			"SuspendThread",
			"GetThreadContext",
			"SetThreadContext",
			"ResumeThread",
		} {
			proc := dll.NewProc(name)
			if err := proc.Find(); err != nil {
				continue
			}
			addr := uint64(proc.Addr())
			if addr == 0 {
				continue
			}
			if _, seen := checked[addr]; seen {
				continue
			}
			checked[addr] = struct{}{}
			if win32WrapperHooked(runtime.GOARCH, addr, readProcessBytes, trusted) {
				return true
			}
		}
	}
	return false
}

func readProcBytes(dll *winsys.LazyDLL, name string) ([]byte, bool) {
	proc := dll.NewProc(name)
	if err := proc.Find(); err != nil {
		return nil, false
	}
	addr := uint64(proc.Addr())
	if addr == 0 {
		return nil, false
	}
	var buf [8]byte
	n := readProcessBytes(addr, buf[:])
	if n == 0 {
		return nil, false
	}
	return buf[:n], true
}

func readProcessBytes(addr uint64, buf []byte) int {
	if addr == 0 || len(buf) == 0 {
		return 0
	}
	var read uintptr
	err := winsys.ReadProcessMemory(winsys.CurrentProcess(), uintptr(addr), &buf[0], uintptr(len(buf)), &read)
	if err != nil && read == 0 {
		return 0
	}
	return int(read)
}
