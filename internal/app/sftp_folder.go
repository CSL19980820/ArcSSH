package app

import (
	"arcssh/internal/sshclient"
	"context"
	"errors"
	"strings"
)

// SftpUploadDirectoryDialog opens the native directory chooser and recursively uploads
// the selected local directory into remoteDir. Uses zero-disk streaming packed transfer
// when PackedTransferEnabled is turned on, with seamless fallback to 4-channel SFTP.
func (a *App) SftpUploadDirectoryDialog(sessionID, remoteDir string) ([]string, error) {
	if err := validRemote(remoteDir); err != nil {
		return nil, err
	}
	if a.dialogs.SelectDirectory == nil {
		return nil, errors.New("native directory dialog is unavailable")
	}
	selectedDir, err := a.dialogs.SelectDirectory()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(selectedDir) == "" {
		return []string{}, nil
	}
	prefs := a.store.AppPrefs()
	return a.SftpUploadDirectoryPath(sessionID, remoteDir, selectedDir, prefs.PackedTransferEnabled)
}

// SftpUploadDirectoryPath uploads a specific local directory into remoteDir.
func (a *App) SftpUploadDirectoryPath(sessionID, remoteDir, localDir string, packed bool) ([]string, error) {
	if err := validRemote(remoteDir); err != nil {
		return nil, err
	}
	if strings.TrimSpace(localDir) == "" {
		return nil, errors.New("local directory path is required")
	}
	a.syncFileServicePrefs()
	var uploaded []string
	err := a.withTransferSession(sessionID, func(ctx context.Context, session *sshclient.Session) error {
		if packed {
			if client, release, ok := a.sessions.HostClient(session.Info().HostID); ok {
				defer release()
				var pErr error
				uploaded, pErr = a.files.PackedUploadDirectory(ctx, client, session.TransferFiles, session.RemoveUploadTemp, sessionID, remoteDir, localDir)
				return pErr
			}
		}
		var uErr error
		uploaded, uErr = a.files.UploadDirectoryWithPolicy(ctx, session.TransferFiles, session.RemoveUploadTemp, sessionID, remoteDir, localDir, a.store.AppPrefs().SftpDefaultConflict)
		return uErr
	})
	if err == nil {
		a.dirCache.invalidateTree(sessionID, remoteDir)
	}
	return uploaded, err
}
