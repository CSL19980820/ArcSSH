package store

import (
	"arcssh/internal/model"
	"cmp"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func TestTrayMatchesStableSort(t *testing.T) {
	for _, n := range []int{0, 1, 7, 8, 9, 3000} {
		s := &Store{}
		for i := 0; i < n; i++ {
			h := model.HostConfig{ID: fmt.Sprint(i), Name: []string{"北京", "Z", "a", "A", "B", "É", "é", ""}[i%8], Favorite: i%3 == 0, LastConnectedAt: int64(i % 7), Bookmarks: []string{"/tmp"}}
			s.vault.Hosts = append(s.vault.Hosts, h)
		}
		want := s.ListHosts().Hosts
		slices.SortStableFunc(want, func(a, b model.HostSummary) int {
			if a.Favorite != b.Favorite {
				if a.Favorite {
					return -1
				}
				return 1
			}
			if a.LastConnectedAt != b.LastConnectedAt {
				return cmp.Compare(b.LastConnectedAt, a.LastConnectedAt)
			}
			return cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
		})
		got := s.QuickConnectHosts()
		if len(got) != min(8, n) {
			t.Fatalf("n=%d: %d entries", n, len(got))
		}
		for i, h := range got {
			if h.ID != want[i].ID {
				t.Fatalf("n=%d, slot %d: got %s want %s", n, i, h.ID, want[i].ID)
			}
			h.Bookmarks[0] = "changed"
		}
		for i, h := range s.vault.Hosts {
			if h.ID != fmt.Sprint(i) || h.Bookmarks[0] != "/tmp" {
				t.Fatal("modified source hosts")
			}
		}
	}
}
