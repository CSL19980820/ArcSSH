package buildinfo

import "testing"

func TestBuildVariantConstants(t *testing.T) {
	if TerminalProgram != "ArcSSH" {
		t.Fatalf("TerminalProgram = %q, want ArcSSH", TerminalProgram)
	}
	if Development {
		if ProductName != "ArcSSH Dev" || DataName != "ArcSSH-Dev" || Namespace != "com.arcssh.desktop.dev" || DockBadge != "DEV" {
			t.Fatalf("unexpected dev constants: product=%q data=%q ns=%q badge=%q", ProductName, DataName, Namespace, DockBadge)
		}
	} else {
		if ProductName != "ArcSSH" || DataName != "ArcSSH" || Namespace != "com.arcssh.desktop" || DockBadge != "" {
			t.Fatalf("unexpected release constants: product=%q data=%q ns=%q badge=%q", ProductName, DataName, Namespace, DockBadge)
		}
	}
	info := CurrentBuildInfo("/tmp/arcssh", "standard")
	if info.DataDir != "/tmp/arcssh" || info.DataDirMode != "standard" || info.Version == "" {
		t.Fatalf("unexpected CurrentBuildInfo: %+v", info)
	}
}
