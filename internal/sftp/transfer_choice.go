package sftp

import (
	"crypto/sha256"
	"encoding/binary"
	"os"
)

// Only conflicts need an explicit choice. A copy is always a basename inside
// the originally planned directory, never a path supplied by history.
type transferChoice struct {
	Copy      string `json:"copy,omitempty"`
	Skip      bool   `json:"skip,omitempty"`
	Overwrite uint64 `json:"overwrite,omitempty"`
}

// Listing order and child indices can change across connections. Both paths
// distinguish equal names in different folders and duplicate selected roots.
func transferFileID(source, target string, metadata []byte) uint64 {
	var scratch [512]byte
	buf := append(scratch[:0], source...)
	buf = append(buf, 0)
	buf = append(buf, target...)
	sum := sha256.Sum256(append(buf, metadata...))
	return binary.LittleEndian.Uint64(sum[:])
}

func transferVersion(source, target string, size, mtime int64, info os.FileInfo) uint64 {
	if mtime == 0 || info == nil || !info.Mode().IsRegular() {
		return 0
	}
	var metadata [36]byte
	binary.LittleEndian.PutUint64(metadata[:], uint64(size))
	binary.LittleEndian.PutUint64(metadata[8:], uint64(mtime))
	binary.LittleEndian.PutUint64(metadata[16:], uint64(info.Size()))
	binary.LittleEndian.PutUint64(metadata[24:], uint64(info.ModTime().UnixNano()))
	binary.LittleEndian.PutUint32(metadata[32:], uint32(info.Mode()))
	return transferFileID(source, target, metadata[:])
}
