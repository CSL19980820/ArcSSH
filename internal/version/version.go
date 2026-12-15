package version

import (
	"fmt"
	"runtime"
	"strconv"
	"strings"
)

var (
	// Version, Commit, and BuildDate are overridden at build time via -ldflags.
	Version   = "0.12.0"
	Commit    = "dev"
	BuildDate = "unknown"
)

type BuildInfo struct {
	Version     string `json:"version"`
	Commit      string `json:"commit"`
	BuildDate   string `json:"buildDate"`
	OS          string `json:"os"`
	Arch        string `json:"arch"`
	DataDir     string `json:"dataDir"`
	DataDirMode string `json:"dataDirMode"`
}

// FileVersion extracts a 4-part numeric Windows version (X.Y.Z.0) from Version.
func FileVersion() string {
	core := strings.TrimPrefix(strings.TrimSpace(Version), "v")
	if idx := strings.IndexAny(core, "-+"); idx >= 0 {
		core = core[:idx]
	}
	parts := strings.Split(core, ".")
	nums := [4]int{0, 12, 0, 0}
	valid := false
	for i := 0; i < len(parts) && i < 3; i++ {
		n, err := strconv.Atoi(parts[i])
		if err != nil || n < 0 {
			return "0.12.0.0"
		}
		nums[i] = n
		valid = true
	}
	if !valid {
		return "0.12.0.0"
	}
	return fmt.Sprintf("%d.%d.%d.%d", nums[0], nums[1], nums[2], nums[3])
}

func Current(dataDir, dataDirMode string) BuildInfo {
	return BuildInfo{
		Version:     Version,
		Commit:      Commit,
		BuildDate:   BuildDate,
		OS:          runtime.GOOS,
		Arch:        runtime.GOARCH,
		DataDir:     dataDir,
		DataDirMode: dataDirMode,
	}
}
