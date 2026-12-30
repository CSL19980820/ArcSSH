package app

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"arcssh/internal/lock"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"arcssh/internal/store"
)

func newHostMoveApp(t testing.TB) *App {
	t.Helper()
	dir := t.TempDir()
	s, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	a := &App{dataDir: dir, store: s}
	t.Cleanup(func() {
		a.ShutdownVaultOps()
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	})
	return a
}

func TestMoveHostsToGroupRequiresUsableLogin(t *testing.T) {
	a := newHostMoveApp(t)
	group := func(name, parent string, defaults *model.GroupDefaults) string {
		t.Helper()
		g, err := a.SaveGroup(model.Group{Name: name, ParentID: parent, Defaults: defaults})
		if err != nil {
			t.Fatal(err)
		}
		return g.ID
	}
	origin := group("origin", "", &model.GroupDefaults{Username: "original"})
	empty := group("empty", "", nil)
	parent := group("parent", "", &model.GroupDefaults{Username: "inherited"})
	child := group("child", parent, nil)
	identity, err := a.store.SaveIdentity(model.Identity{Name: "identity", Username: "assigned"})
	if err != nil {
		t.Fatal(err)
	}
	withIdentity := group("identity", parent, &model.GroupDefaults{IdentityID: identity.ID})
	missingIdentity := group("missing", "", &model.GroupDefaults{IdentityID: "removed"})
	inherited, err := a.SaveHost(model.HostConfig{Name: "inherited", Host: "one.invalid", GroupID: origin})
	if err != nil {
		t.Fatal(err)
	}
	explicit, err := a.SaveHost(model.HostConfig{
		Name: "explicit", Host: "two.invalid", GroupID: origin, Auth: model.AuthConfig{Username: "local"},
	})
	if err != nil {
		t.Fatal(err)
	}
	before := a.store.ListHosts().Hosts
	for _, target := range []string{"", empty, missingIdentity} {
		moved, err := a.MoveHostsToGroup([]string{explicit.ID, inherited.ID}, target)
		if err == nil || !strings.Contains(err.Error(), "SSH username is required") || len(moved) != 0 {
			t.Fatalf("expected missing user to block the batch, moved=%d err=%v", len(moved), err)
		}
		if !reflect.DeepEqual(a.store.ListHosts().Hosts, before) {
			t.Fatal("partial move after failed validation")
		}
	}
	for _, tc := range []struct{ target, user string }{{child, "inherited"}, {withIdentity, "assigned"}} {
		moved, err := a.MoveHostsToGroup([]string{inherited.ID}, tc.target)
		if err != nil || len(moved) != 1 || moved[0].Username != "" || moved[0].IdentityID != "" {
			t.Fatalf("inherited fields were persisted or move failed: %v", err)
		}
		resolved, err := a.store.ResolveHostForConnect(inherited.ID)
		if err != nil || resolved.Auth.Username != tc.user {
			t.Fatalf("unexpected user after move to %s: %v", tc.target, err)
		}
	}
	withOwnIdentity, err := a.SaveHost(model.HostConfig{
		Name: "identity", Host: "three.invalid", GroupID: origin, IdentityID: identity.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	moved, err := a.MoveHostsToGroup([]string{explicit.ID, withOwnIdentity.ID}, "")
	if err != nil || len(moved) != 2 || moved[0].GroupID != "" || moved[0].Username != "local" ||
		moved[1].GroupID != "" || moved[1].IdentityID != identity.ID || moved[1].Username != "" {
		t.Fatalf("move to top level failed: %v", err)
	}
	invalid, err := a.store.SaveHost(model.HostConfig{Name: "invalid", Host: "invalid address", Auth: model.AuthConfig{Username: "demo"}})
	if err != nil {
		t.Fatal(err)
	}
	before = a.store.ListHosts().Hosts
	if _, err := a.MoveHostsToGroup([]string{explicit.ID, invalid.ID}, child); err == nil ||
		!strings.Contains(err.Error(), "invalid host address") || !reflect.DeepEqual(a.store.ListHosts().Hosts, before) {
		t.Fatalf("expected existing host validation to reject the whole move: %v", err)
	}
}

func TestMoveHostsToGroupLockAndApproval(t *testing.T) {
	a := newHostMoveApp(t)
	group, err := a.SaveGroup(model.Group{Name: "target"})
	if err != nil {
		t.Fatal(err)
	}
	host, err := a.SaveHost(model.HostConfig{Name: "fixture", Host: "demo.invalid", Auth: model.AuthConfig{Username: "demo"}})
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{host.ID}
	a.engine = &mcpcore.Engine{Approvals: mcpcore.NewApprovals(func(event string, _ any) {
		if event != "mcp:approval" {
			return
		}
		if moved, err := a.MoveHostsToGroup(ids, ""); err != nil || moved == nil || len(moved) != 0 {
			t.Fatalf("same group must return []: %v", err)
		}
		if _, err := a.MoveHostsToGroup(ids, "missing"); err == nil {
			t.Fatal("accepted missing group")
		}
		if len(a.engine.Approvals.ListPending()) != 1 {
			t.Fatal("no-op or rejected move invalidated approval")
		}
		if _, err := a.MoveHostsToGroup(ids, group.ID); err != nil {
			t.Fatal(err)
		}
	})}
	decision, err := a.engine.Approvals.Wait(t.Context(), model.McpApprovalRequest{}, 5)
	if err != nil || decision != "host_changed" {
		t.Fatalf("approval after move: %q, %v", decision, err)
	}
	if _, err := a.SetupAppLock("", "move-fixture-only", 10); err != nil {
		t.Fatal(err)
	}
	if _, err := a.LockApp(); err != nil {
		t.Fatal(err)
	}
	if _, err := a.MoveHostsToGroup(ids, ""); !errors.Is(err, lock.ErrLocked) {
		t.Fatalf("move with locked app: %v", err)
	}
	if a.store.ListHosts().Hosts[0].GroupID != group.ID {
		t.Fatal("changed host while locked")
	}
}

func BenchmarkMoveHostsToGroup(b *testing.B) {
	for _, size := range []struct{ total, selected int }{{100, 20}, {1000, 100}} {
		for _, mode := range []string{"individual", "batch"} {
			b.Run(fmt.Sprintf("%d/%d/%s", size.total, size.selected, mode), func(b *testing.B) {
				a := newHostMoveApp(b)
				g, err := a.SaveGroup(model.Group{Name: "target"})
				if err != nil {
					b.Fatal(err)
				}
				hosts := make([]model.HostConfig, size.total)
				for i := range hosts {
					hosts[i] = model.HostConfig{Name: fmt.Sprintf("demo-%d", i), Host: "demo.invalid",
						Auth: model.AuthConfig{Username: "demo"}, Tags: []string{"fixture", "test"}}
					if err := normalizeHost(&hosts[i], true); err != nil {
						b.Fatal(err)
					}
				}
				saved, err := a.store.SaveHostsBatch(hosts)
				if err != nil {
					b.Fatal(err)
				}
				ids := make([]string, size.selected)
				for i := range ids {
					ids[i] = saved[i*size.total/size.selected].ID
				}
				if err := a.AppLockGuard(); err != nil {
					b.Fatal(err)
				}
				b.ReportAllocs()
				for b.Loop() {
					if mode == "individual" {
						for _, id := range ids {
							cfg, err := a.GetHostForEdit(id)
							if err != nil {
								b.Fatal(err)
							}
							cfg.GroupID = g.ID
							if _, err := a.SaveHost(cfg); err != nil {
								b.Fatal(err)
							}
						}
					} else if moved, err := a.MoveHostsToGroup(ids, g.ID); err != nil || len(moved) != len(ids) {
						b.Fatalf("moved=%d err=%v", len(moved), err)
					}
					b.StopTimer()
					if moved, err := a.MoveHostsToGroup(ids, ""); err != nil || len(moved) != len(ids) {
						b.Fatalf("reset moved=%d err=%v", len(moved), err)
					}
					b.StartTimer()
				}
			})
		}
	}
}
