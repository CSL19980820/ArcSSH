package app

import (
	"arcssh/internal/model"
	fileops "arcssh/internal/sftp"
	"arcssh/internal/sshclient"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
)

func isStaleSftpChannelErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.ErrClosedPipe) || errors.Is(err, sftp.ErrSSHFxConnectionLost) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "connection lost") || strings.Contains(msg, "closed network connection") || strings.Contains(msg, "channel closed")
}

func (a *App) withFiles(id string, action func(*sftp.Client) error) error {
	return a.withSession(id, func(ctx context.Context, session *sshclient.Session) error {
		files, err := session.SFTP()
		if err != nil {
			return err
		}
		err = action(files)
		if err != nil && ctx.Err() == nil && isStaleSftpChannelErr(err) {
			session.ResetSFTP(files)
		}
		return err
	})
}

func (a *App) withFilesIdempotent(id string, action func(*sftp.Client) error) error {
	return a.withSession(id, func(ctx context.Context, session *sshclient.Session) error {
		files, err := session.SFTP()
		if err != nil {
			return err
		}
		err = action(files)
		if err != nil && ctx.Err() == nil && isStaleSftpChannelErr(err) {
			session.ResetSFTP(files)
			fresh, reopenErr := session.SFTP()
			if reopenErr != nil {
				return err
			}
			return action(fresh)
		}
		return err
	})
}

func (a *App) withSession(id string, action func(context.Context, *sshclient.Session) error) error {
	session, err := a.sessions.Session(id)
	if err != nil {
		return err
	}
	ctx, done, err := session.Work()
	if err != nil {
		return err
	}
	defer done()
	return action(ctx, session)
}

func validRemote(target string) error {
	if target == "" || strings.ContainsRune(target, 0) {
		return errors.New("remote path is required")
	}
	return nil
}

func parseOctalMode(modeOctal string) (os.FileMode, error) {
	mode, err := strconv.ParseUint(strings.TrimSpace(modeOctal), 8, 12)
	if err != nil {
		return 0, errors.New("permission mode must be octal (0000–7777)")
	}
	perm := os.FileMode(mode & 0777)
	if mode&04000 != 0 {
		perm |= os.ModeSetuid
	}
	if mode&02000 != 0 {
		perm |= os.ModeSetgid
	}
	if mode&01000 != 0 {
		perm |= os.ModeSticky
	}
	return perm, nil
}

func (a *App) SftpList(sessionId, path string, showHidden bool) ([]model.SftpEntry, error) {
	if err := validRemote(path); err != nil {
		return nil, err
	}
	var result []model.SftpEntry
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		var err error
		result, err = fileops.List(c, path, showHidden)
		return err
	})
	return result, err
}

func (a *App) SftpStat(sessionId, remotePath string) (model.SftpEntry, error) {
	if err := validRemote(remotePath); err != nil {
		return model.SftpEntry{}, err
	}
	var result model.SftpEntry
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		var err error
		result, err = fileops.Stat(c, remotePath)
		return err
	})
	return result, err
}

func (a *App) SftpMkdir(sessionId, path string) error {
	if err := validRemote(path); err != nil {
		return err
	}
	return a.withFiles(sessionId, func(c *sftp.Client) error { return c.Mkdir(path) })
}

func (a *App) SftpCreateFile(sessionId, path string) error {
	if err := validRemote(path); err != nil {
		return err
	}
	return a.withFiles(sessionId, func(c *sftp.Client) error {
		return fileops.CreateFile(c, path)
	})
}

func (a *App) SftpRename(sessionId, oldPath, newPath string) error {
	if err := validRemote(oldPath); err != nil {
		return err
	}
	if err := validRemote(newPath); err != nil {
		return err
	}
	return a.withFiles(sessionId, func(c *sftp.Client) error { return c.Rename(oldPath, newPath) })
}

func (a *App) SftpDelete(sessionId, target string) error {
	if err := validRemote(target); err != nil {
		return err
	}
	return a.withFiles(sessionId, func(c *sftp.Client) error { return fileops.Delete(c, target) })
}

func (a *App) SftpDeletePaths(sessionId string, remotePaths []string) error {
	if len(remotePaths) == 0 {
		return nil
	}
	for _, p := range remotePaths {
		if err := validRemote(p); err != nil {
			return err
		}
	}
	return a.withFiles(sessionId, func(c *sftp.Client) error { return fileops.DeletePaths(c, remotePaths) })
}

func (a *App) SftpChmod(sessionId, path, modeOctal string) error {
	return a.SftpChmodRecursive(sessionId, path, modeOctal, false)
}

func (a *App) SftpChmodRecursive(sessionId, remotePath, permOctal string, recursive bool) error {
	if err := validRemote(remotePath); err != nil {
		return err
	}
	perm, err := parseOctalMode(permOctal)
	if err != nil {
		return err
	}
	return a.withFiles(sessionId, func(c *sftp.Client) error {
		return fileops.ChmodRecursive(c, remotePath, perm, recursive)
	})
}

func (a *App) SftpReadText(sessionId, path string) (string, error) {
	if err := validRemote(path); err != nil {
		return "", err
	}
	var content string
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		var err error
		content, err = fileops.ReadText(c, path, a.store.AppPrefs().MaxEditFileSizeMB)
		return err
	})
	return content, err
}

func (a *App) SftpWriteText(sessionId, path, content string) error {
	if err := validRemote(path); err != nil {
		return err
	}
	return a.withFiles(sessionId, func(c *sftp.Client) error {
		return fileops.WriteText(c, path, content, a.store.AppPrefs().MaxEditFileSizeMB)
	})
}

func (a *App) SftpReadEditableFile(sessionId, remotePath string, force bool) (model.EditableFile, error) {
	return a.SftpReadEditableFileWithEncoding(sessionId, remotePath, force, "")
}

func (a *App) SftpReadEditableFileWithEncoding(sessionId, remotePath string, force bool, encoding string) (model.EditableFile, error) {
	var result model.EditableFile
	if err := validRemote(remotePath); err != nil {
		return result, err
	}
	err := a.withFilesIdempotent(sessionId, func(c *sftp.Client) error {
		var err error
		result, err = fileops.ReadEditableWithEncoding(c, remotePath, force, encoding, a.store.AppPrefs().MaxEditFileSizeMB)
		return err
	})
	return result, err
}

func (a *App) SftpWriteEditableFile(sessionId, remotePath, content, encoding string) error {
	if err := validRemote(remotePath); err != nil {
		return err
	}
	return a.withFiles(sessionId, func(c *sftp.Client) error {
		return fileops.WriteEditable(c, remotePath, content, encoding, a.store.AppPrefs().MaxEditFileSizeMB)
	})
}

func (a *App) SftpSaveEditableFile(sessionId, remotePath, content, encoding string, expectedModTime, expectedSize int64) (model.SftpSaveResult, error) {
	var result model.SftpSaveResult
	if err := validRemote(remotePath); err != nil {
		return result, err
	}
	err := a.withFiles(sessionId, func(c *sftp.Client) error {
		var err error
		result, err = fileops.WriteEditableChecked(c, remotePath, content, encoding, a.store.AppPrefs().MaxEditFileSizeMB, expectedModTime, expectedSize)
		return err
	})
	return result, err
}

func (a *App) SftpUploadDialog(sessionId, remoteDir string) ([]string, error) {
	if a.dialogs.SelectUploads == nil {
		return nil, errors.New("native file dialog is unavailable")
	}
	paths, err := a.dialogs.SelectUploads()
	if err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		return []string{}, nil
	}
	return a.SftpUploadPaths(sessionId, remoteDir, paths)
}

func (a *App) SftpUploadPaths(sessionId, remoteDir string, localPaths []string) ([]string, error) {
	if err := validRemote(remoteDir); err != nil {
		return nil, err
	}
	var result []string
	err := a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		var err error
		result, err = a.files.UploadPaths(ctx, session.TransferFiles, session.RemoveUploadTemp, sessionId, remoteDir, localPaths)
		return err
	})
	return result, err
}

func (a *App) SftpUploadBytes(sessionId, remotePath, base64Data string) (string, error) {
	if err := validRemote(remotePath); err != nil {
		return "", err
	}
	data, err := base64.StdEncoding.DecodeString(base64Data)
	if err != nil {
		return "", errors.New("invalid base64 upload data")
	}
	err = a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		return a.files.UploadBytes(ctx, session.TransferFiles, session.RemoveUploadTemp, sessionId, remotePath, bytes.NewReader(data), int64(len(data)))
	})
	if err != nil {
		return "", err
	}
	return remotePath, nil
}

func (a *App) SftpDownloadDialog(sessionId, remotePath string) (string, error) {
	if err := validRemote(remotePath); err != nil {
		return "", err
	}
	if a.dialogs.SelectDownload == nil {
		return "", errors.New("native file dialog is unavailable")
	}
	target, err := a.dialogs.SelectDownload(path.Base(remotePath))
	if err != nil || target == "" {
		return "", err
	}
	err = a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		return a.files.DownloadToPath(ctx, session.TransferFiles, sessionId, remotePath, target)
	})
	if err != nil {
		return "", err
	}
	return target, nil
}

// SftpDownloadPaths downloads one or more remote files/directories into localDir.
// Target directory precedence: explicit localDir -> AppPrefs.DefaultDownloadDir -> native directory dialog.
func (a *App) SftpDownloadPaths(sessionId string, remotePaths []string, localDir string) error {
	if len(remotePaths) == 0 {
		return nil
	}
	for _, p := range remotePaths {
		if err := validRemote(p); err != nil {
			return err
		}
	}
	destDir := strings.TrimSpace(localDir)
	if destDir == "" {
		destDir = strings.TrimSpace(a.store.AppPrefs().DefaultDownloadDir)
	}
	if destDir == "" {
		switch {
		case a.dialogs.SelectDirectory != nil:
			chosen, err := a.dialogs.SelectDirectory()
			if err != nil || strings.TrimSpace(chosen) == "" {
				return err
			}
			destDir = chosen
		case a.dialogs.SelectDownload != nil:
			chosen, err := a.dialogs.SelectDownload(path.Base(strings.TrimRight(remotePaths[0], "/")))
			if err != nil || strings.TrimSpace(chosen) == "" {
				return err
			}
			destDir = filepath.Dir(chosen)
		default:
			return errors.New("native directory dialog is unavailable")
		}
	}
	return a.withSession(sessionId, func(ctx context.Context, session *sshclient.Session) error {
		return a.files.DownloadPaths(ctx, session.TransferFiles, sessionId, remotePaths, destDir)
	})
}

func (a *App) GetTransfer(id string) (model.TransferProgress, error) {
	return a.files.GetTransfer(id)
}
func (a *App) SftpRelayTransfer(srcID, srcPath, dstID, dstPath string) (string, error) {
	return a.SftpRelayTransferOverwrite(srcID, srcPath, dstID, dstPath, false)
}

func (a *App) SftpRelayTransferOverwrite(srcID, srcPath, dstID, dstPath string, overwrite bool) (string, error) {
	if err := validRemote(srcPath); err != nil {
		return "", err
	}
	if err := validRemote(dstPath); err != nil {
		return "", err
	}
	base := path.Base(dstPath)
	if base == "." || base == ".." || base == "/" {
		return "", errors.New("destination must name a file or directory")
	}
	src, err := a.sessions.Session(srcID)
	if err != nil {
		return "", err
	}
	dst, err := a.sessions.Session(dstID)
	if err != nil {
		return "", err
	}
	parent, done, err := a.backgroundWork()
	if err != nil {
		return "", err
	}
	srcCtx, releaseSrc, err := src.Work()
	if err != nil {
		done()
		return "", err
	}
	dstCtx, releaseDst, err := dst.Work()
	if err != nil {
		releaseSrc()
		done()
		return "", err
	}
	ctx, cancel := context.WithCancel(parent)
	unSrc := context.AfterFunc(srcCtx, cancel)
	unDst := context.AfterFunc(dstCtx, cancel)
	release := func() {
		unSrc()
		unDst()
		cancel()
		releaseDst()
		releaseSrc()
		done()
	}
	sc, closeSrc, err := src.TransferFiles(ctx)
	if err != nil {
		release()
		return "", err
	}
	dc, closeDst, err := dst.TransferFiles(ctx)
	if err != nil {
		closeSrc()
		release()
		return "", err
	}
	closeChannels := sync.OnceFunc(func() { closeDst(); closeSrc() })
	progress := model.TransferProgress{SessionID: dstID, SrcSessionID: srcID, DstSessionID: dstID, SrcPath: srcPath, RemotePath: dstPath, FileName: base, Direction: "relay"}
	from, to := src.Info(), dst.Info()
	sameEndpoint := from.HostID == to.HostID || (strings.EqualFold(from.Host, to.Host) && from.Port == to.Port)
	return a.files.StartRelay(ctx, cancel, sc, dc, sameEndpoint, overwrite, progress, func() { closeChannels(); release() }, func(remove func(*sftp.Client) error) error {
		closeChannels()
		return dst.CleanupTransfer(30*time.Second, remove)
	})
}
func (a *App) SftpCancelTransfer(transferId string) error {
	return a.files.Cancel(transferId)
}
