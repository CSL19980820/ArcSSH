package app

import (
	"arcssh/internal/sshclient"
	"context"
	"errors"
	"strings"
)

// SftpUploadDirectoryDialog opens the native directory chooser and recursively uploads
// the selected local directory into remoteDir as a single aggregated transfer task.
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
	var uploaded []string
	err = a.withSession(sessionID, func(ctx context.Context, session *sshclient.Session) error {
		var err error
		uploaded, err = a.files.UploadDirectory(ctx, session.TransferFiles, session.RemoveUploadTemp, sessionID, remoteDir, selectedDir)
		return err
	})
	return uploaded, err
}
