package main

import (
	"arcssh/internal/model"
	"arcssh/internal/store"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func BenchmarkTrayQuickHosts(b *testing.B) {
	for _, n := range []int{20, 1000, 10000} {
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			dir := b.TempDir()
			hosts := make([]map[string]any, n)
			for i := range hosts {
				hosts[i] = map[string]any{
					"id": fmt.Sprint(i), "name": fmt.Sprintf("Server-%06d", i*997%n), "host": "test.invalid", "port": 22,
					"favorite": i%13 == 0, "lastConnectedAt": i * 53 % 101, "tags": []string{"demo"}, "bookmarks": []string{"/tmp"},
				}
			}
			data, err := json.Marshal(map[string]any{"hosts": hosts})
			if err != nil {
				b.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "vault.json"), data, 0600); err != nil {
				b.Fatal(err)
			}
			s, err := store.Open(dir)
			if err != nil {
				b.Fatal(err)
			}
			defer s.Close()
			if got := len(s.ListHosts().Hosts); got != n {
				b.Fatalf("got %d hosts", got)
			}
			b.ReportAllocs()
			for b.Loop() {
				prefs := s.AppPrefs()
				got := buildQuickTrayHosts(s.QuickConnectHosts(), prefs.PrivacyMask)
				if len(got) != 8 {
					b.Fatal(len(got))
				}
			}
		})
	}
}

func TestTrayLabels(t *testing.T) {
	hosts := []model.HostSummary{
		{ID: "a", Name: "A&B", Favorite: true, Host: "demo.invalid", Port: 2299},
		{ID: "b", Name: "", Host: "demo.invalid", Port: 2299},
		{ID: "c", Name: "demo.invalid:2299", Host: "demo.invalid", Port: 2299},
	}
	if got := buildQuickTrayHosts(hosts, true); !slices.Equal(got, []trayHostItem{{ID: "a", Label: "★ A&&B"}, {ID: "b", Label: "主机 2"}, {ID: "c", Label: "主机 3"}}) {
		t.Fatal(got)
	}
	if got := buildQuickTrayHosts(hosts, false); got[0].Label != "★ A&&B  (demo.invalid:2299)" {
		t.Fatal(got)
	}
}
