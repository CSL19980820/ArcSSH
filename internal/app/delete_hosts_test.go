package app

import (
	"arcssh/internal/lock"
	"arcssh/internal/mcpcore"
	"arcssh/internal/model"
	"arcssh/internal/store"
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestDeleteHostsLockAndApprovalInvalidation(t *testing.T) {
	dir := t.TempDir()
	s, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	hosts, err := s.SaveHostsBatch([]model.HostConfig{
		{Name: "A", Host: "a.invalid"}, {Name: "B", Host: "b.invalid"}, {Name: "C", Host: "c.invalid"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{hosts[0].ID, hosts[2].ID}
	a := &App{dataDir: dir, store: s}
	defer a.ShutdownVaultOps()
	password := uuid.NewString()
	if _, err := a.SetupAppLock("", password, 10); err != nil {
		t.Fatal(err)
	}
	if _, err := a.LockApp(); err != nil {
		t.Fatal(err)
	}
	if err := a.DeleteHosts(ids); !errors.Is(err, lock.ErrLocked) {
		t.Fatalf("locked batch: %v", err)
	}
	if err := a.DeleteHost(ids[0]); !errors.Is(err, lock.ErrLocked) {
		t.Fatalf("locked single: %v", err)
	}
	if _, err := a.UnlockApp(password); err != nil {
		t.Fatal(err)
	}

	ready := make(chan struct{})
	approvals := mcpcore.NewApprovals(func(name string, _ any) {
		if name == "mcp:approval" {
			close(ready)
		}
	})
	a.engine = &mcpcore.Engine{Approvals: approvals}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	result := make(chan string, 1)
	go func() {
		decision, _ := approvals.Wait(ctx, model.McpApprovalRequest{}, 3)
		result <- decision
	}()
	select {
	case <-ready:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if err := a.DeleteHosts(nil); err != nil {
		t.Fatal(err)
	}
	if err := a.DeleteHosts([]string{ids[0], "missing"}); err == nil {
		t.Fatal("missing target accepted")
	}
	if len(s.ListHosts().Hosts) != 3 || len(approvals.ListPending()) != 1 {
		t.Fatal("empty or rejected batch changed hosts or cancelled approval")
	}
	if err := a.DeleteHosts(ids); err != nil {
		t.Fatal(err)
	}
	if decision := <-result; decision != "host_changed" {
		t.Fatalf("pending approval resolved as %q", decision)
	}
	if got := s.ListHosts().Hosts; len(got) != 1 || got[0].ID != hosts[1].ID {
		t.Fatal("unexpected remaining hosts")
	}
	if err := a.DeleteHost(hosts[1].ID); err != nil || len(s.ListHosts().Hosts) != 0 {
		t.Fatalf("single deletion: %v", err)
	}
}
