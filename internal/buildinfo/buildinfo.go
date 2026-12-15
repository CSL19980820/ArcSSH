// Package buildinfo exposes compile-time build variant constants selected via -tags dev.
package buildinfo

import (
	"arcssh/internal/model"
	"arcssh/internal/version"
)

// TerminalProgram stays uniform across release and dev builds so remote programs inspecting
// TERM_PROGRAM always recognize ArcSSH.
const TerminalProgram = "ArcSSH"

// Variant identifiers selected at compile time (`release` vs `-tags dev`).
const (
	ProductName = productName
	DataName    = dataName
	Namespace   = namespace
	Development = development
	DockBadge   = dockBadge
)

// CurrentBuildInfo constructs a model.BuildInfo enriched with version/runtime info.
func CurrentBuildInfo(dataDir, dataDirMode string) model.BuildInfo {
	cur := version.Current(dataDir, dataDirMode)
	return model.BuildInfo{
		Version:     cur.Version,
		Commit:      cur.Commit,
		BuildDate:   cur.BuildDate,
		OS:          cur.OS,
		Arch:        cur.Arch,
		DataDir:     cur.DataDir,
		DataDirMode: cur.DataDirMode,
	}
}
