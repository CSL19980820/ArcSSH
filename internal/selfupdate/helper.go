package selfupdate

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

// HelperJob configures an out-of-band detached helper run that waits for ParentPID
// to exit, applies the staged update onto Install, and optionally relaunches Exe.
type HelperJob struct {
	ParentPID int
	Install   Install
	StagedExe string
	Relaunch  bool
	Args      []string
}

// StageHelper copies install.Exe outside the installation directory into stageDir
// so replacing the live installation cannot fail on locked or overwritten helper files.
func StageHelper(install Install, stageDir string) (string, error) {
	if install.Exe == "" {
		return "", errors.New("selfupdate: empty executable path")
	}
	if err := os.MkdirAll(stageDir, 0o700); err != nil {
		return "", err
	}
	name := "arcssh-update-helper"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	helperPath := filepath.Join(stageDir, name)
	if err := copyExecutable(install.Exe, helperPath); err != nil {
		return "", err
	}
	return helperPath, nil
}

// LaunchDetached starts exe with args detached from the current process lifecycle.
func LaunchDetached(exe string, args ...string) error {
	cmd := exec.Command(exe, args...)
	DetachProcess(cmd)
	return cmd.Start()
}

// RunHelperJob executes the detached self-update worker workflow: wait for the
// parent process to exit, atomically replace the executable, and relaunch if requested.
func RunHelperJob(ctx context.Context, job HelperJob) error {
	if job.Install.Exe == "" || job.Install.Root == "" || job.StagedExe == "" {
		return errors.New("selfupdate: incomplete HelperJob paths")
	}
	if err := WaitExit(ctx, job.ParentPID); err != nil {
		return err
	}
	if err := ApplyPortableExecutable(job.Install.Root, filepath.Base(job.Install.Exe), job.StagedExe); err != nil {
		return err
	}
	if job.Relaunch {
		return LaunchDetached(job.Install.Exe, job.Args...)
	}
	return nil
}
