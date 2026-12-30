package sshclient

import (
	"arcssh/internal/model"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
)

// Bind transfers to the verified destination and the route used at connect
// time. Connection.binding includes credentials and must not go into history.
func transferPeerID(chain []model.HostConfig, hostKey []byte) string {
	if len(chain) == 0 || chain[0].ID == "" || len(hostKey) == 0 {
		return ""
	}
	h := sha256.New()
	fmt.Fprintf(h, "%t\n", chain[0].SudoSftp)
	for _, hop := range chain {
		proxy := hop.Proxy
		if proxy.Type == "command" {
			proxy.Host = "" // This field can contain a command line.
		}
		fmt.Fprintf(h, "%q %q %d %q %q %q %d %q\n", hop.ID, hop.Host, hop.Port, hop.Auth.Username,
			proxy.Type, proxy.Host, proxy.Port, proxy.Username)
	}
	h.Write(hostKey)
	return hex.EncodeToString(h.Sum(nil))
}

func (s *Session) TransferPeer() string { return s.conn.transferPeer }

// TransferSessionID never opens a connection or guesses between multiple
// replacements. The caller checks the acquired session again before writing.
func (m *Manager) TransferSessionID(previousID, peer string) (string, error) {
	if peer == "" {
		return "", errors.New("旧传输缺少原连接信息，请重新选择文件")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if original := m.sessions[previousID]; original != nil && original.ctx.Err() == nil && original.TransferPeer() == peer {
		return previousID, nil
	}
	var match string
	for id, session := range m.sessions {
		if session.ctx.Err() != nil || session.TransferPeer() != peer {
			continue
		}
		if match != "" {
			return "", errors.New("原主机有多个相同连接，请只保留一个再续传")
		}
		match = id
	}
	if match == "" {
		return "", errors.New("未找到原连接，请用原主机和账号重新连接后再续传")
	}
	return match, nil
}
