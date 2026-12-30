package sshclient

import (
	"arcssh/internal/model"
	"testing"
)

func TestTransferPeerUsesVerifiedTargetRouteAndAccount(t *testing.T) {
	key := []byte("fixture-key")
	host := model.HostConfig{ID: "profile", Name: "original", Host: "host.invalid", Port: 22, Auth: model.AuthConfig{Username: "alice"}}
	peer := transferPeerID([]model.HostConfig{host}, key)
	if peer == "" || transferPeerID([]model.HostConfig{host}, nil) != "" || transferPeerID([]model.HostConfig{{}}, key) != "" {
		t.Fatal("expected a saved host and a verified key")
	}
	renamed := host
	renamed.Name = "another name"
	renamed.Auth.Password = "fixture-only"
	if peer != transferPeerID([]model.HostConfig{renamed}, key) {
		t.Fatal("display name or password tied a transfer to transient credentials")
	}
	for _, mutate := range []func(*model.HostConfig){
		func(h *model.HostConfig) { h.ID = "other profile" },
		func(h *model.HostConfig) { h.Host = "other.invalid" },
		func(h *model.HostConfig) { h.Port++ },
		func(h *model.HostConfig) { h.Auth.Username = "bob" },
		func(h *model.HostConfig) { h.SudoSftp = true },
		func(h *model.HostConfig) {
			h.Proxy = model.ProxyConfig{Type: "socks5", Host: "proxy.invalid", Port: 8888}
		},
	} {
		next := host
		mutate(&next)
		if peer == transferPeerID([]model.HostConfig{next}, key) {
			t.Fatal("changed profile, destination, account or proxy still matched")
		}
	}
	if peer == transferPeerID([]model.HostConfig{host}, []byte("changed")) ||
		peer == transferPeerID([]model.HostConfig{host, {ID: "jump"}}, key) {
		t.Fatal("different key or jump host still matched")
	}
}
