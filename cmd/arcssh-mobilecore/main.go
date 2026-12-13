//go:build cgo && android

package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"arcssh/pkg/mobilecore"
	"encoding/json"
	"unsafe"
)

func main() {}

//export ArcSSHStart
func ArcSSHStart(dataDir, masterKeyHex, assetsDir *C.char) *C.char {
	out, err := mobilecore.Start(C.GoString(dataDir), C.GoString(masterKeyHex), C.GoString(assetsDir))
	if err != nil {
		b, _ := json.Marshal(struct {
			Error string `json:"error"`
		}{Error: err.Error()})
		return C.CString(string(b))
	}
	return C.CString(out)
}

//export ArcSSHStop
func ArcSSHStop() *C.char {
	if err := mobilecore.Stop(); err != nil {
		return C.CString(err.Error())
	}
	return nil
}

//export ArcSSHActiveSessions
func ArcSSHActiveSessions() C.int {
	return C.int(mobilecore.ActiveSessionCount())
}

//export ArcSSHFreeString
func ArcSSHFreeString(ptr *C.char) {
	if ptr != nil {
		C.free(unsafe.Pointer(ptr))
	}
}
