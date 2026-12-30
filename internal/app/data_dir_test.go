package app

import (
	"arcssh/internal/paths"
	"context"
	"testing"
)

func TestResolvedDesktopDataDir(t *testing.T) {
	for _, mode := range []string{paths.ModeStandard, paths.ModePortable, paths.ModeEnv} {
		t.Run(mode, func(t *testing.T) {
			dir := paths.Resolution{Dir: t.TempDir(), Mode: mode}
			backend, err := NewResolved(dir, EmitterFunc(func(string, any) {}), Dialogs{})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if err := Shutdown(context.Background(), backend); err != nil {
					t.Error(err)
				}
			})
			info, err := backend.GetAppBuildInfo()
			if err != nil {
				t.Fatal(err)
			}
			status := backend.bridge.Status("", "", false)
			if info.DataDir != dir.Dir || info.DataDirMode != mode || status.DataDir != dir.Dir || status.DataDirMode != mode {
				t.Errorf("directory mode = %q in settings, %q on bridge, want %q", info.DataDirMode, status.DataDirMode, mode)
			}
			if backend.needsExplicitDataDirEnv() != (mode != paths.ModeStandard) {
				t.Errorf("wrong export mode for %q", mode)
			}
		})
	}
}
