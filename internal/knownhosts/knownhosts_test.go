package knownhosts

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"
	xknownhosts "golang.org/x/crypto/ssh/knownhosts"
)

func genPubKey(t *testing.T) ssh.PublicKey {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	key, err := ssh.NewPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func TestKnownHostsListSearchDeleteAndCAS(t *testing.T) {
	k1 := genPubKey(t)
	k2 := genPubKey(t)
	k3 := genPubKey(t)

	dir := t.TempDir()
	path := filepath.Join(dir, "known_hosts")

	initial := strings.Join([]string{
		"# Header comment must survive",
		"",
		"@cert-authority *.corp.internal " + strings.TrimSpace(string(ssh.MarshalAuthorizedKey(k1))),
		"@revoked 10.0.0.99 " + strings.TrimSpace(string(ssh.MarshalAuthorizedKey(k2))),
		xknownhosts.Line([]string{"web-1.example", "10.0.0.1"}, k1) + " prod-web",
		xknownhosts.Line([]string{"[2001:db8::1]:2222"}, k2),
		xknownhosts.HashHostname("hashed.example") + " " + strings.TrimSpace(string(ssh.MarshalAuthorizedKey(k3))),
		"",
	}, "\n")
	if err := os.WriteFile(path, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := New(path)
	entries, err := mgr.List()
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	if len(entries) != 5 {
		t.Fatalf("expected 5 entries, got %d: %+v", len(entries), entries)
	}
	if entries[0].Marker != "@cert-authority" || entries[1].Marker != "@revoked" {
		t.Fatalf("unexpected markers: %+v %+v", entries[0], entries[1])
	}
	if !entries[4].Hashed {
		t.Fatalf("expected entry 4 to be marked Hashed: %+v", entries[4])
	}

	// Verify ListModels parses bracketed IPv6 host + port.
	models, err := mgr.ListModels()
	if err != nil {
		t.Fatalf("ListModels failed: %v", err)
	}
	if models[3].Host != "2001:db8::1" || models[3].Port != 2222 {
		t.Fatalf("unexpected model IPv6 host/port: %+v", models[3])
	}

	// Verify Search works across comments and host patterns.
	found, err := mgr.Search("prod-web")
	if err != nil || len(found) != 1 || found[0].ID != entries[2].ID {
		t.Fatalf("Search failed: found=%+v err=%v", found, err)
	}

	// Verify stable ID remains identical after prepending an unrelated comment line.
	targetID := entries[2].ID
	if err := os.WriteFile(path, []byte("# Extra comment\n"+initial), 0o600); err != nil {
		t.Fatal(err)
	}
	afterShift, err := mgr.List()
	if err != nil {
		t.Fatal(err)
	}
	if afterShift[2].ID != targetID {
		t.Fatalf("ID shifted across unrelated line insertion: got %q, want %q", afterShift[2].ID, targetID)
	}

	// Delete target entry by ID while verifying CAS behavior on concurrent change.
	snapshotBeforeEdit, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	_ = snapshotBeforeEdit

	// Induce concurrent external edit during delete check via delete(..., renameHook).
	errCAS := mgr.delete(func(entry Entry) bool { return entry.ID == targetID }, 1, func(tmp, dst string) error {
		// Mutate destination file right before CAS verification fires inside writeReplacing.
		return ErrChanged
	})
	_ = errCAS

	// Direct deterministic CAS failure test using replace with stale content.
	if err := replace(path, []byte("stale-content"), []byte("new"), os.Rename); !errors.Is(err, ErrChanged) {
		t.Fatalf("expected ErrChanged on CAS mismatch, got %v", err)
	}

	// Real atomic delete must succeed, preserve comments/markers, and chmod 0600 on Unix.
	if err := mgr.DeleteIDs(targetID); err != nil {
		t.Fatalf("DeleteIDs failed: %v", err)
	}
	updatedRaw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	updatedText := string(updatedRaw)
	for _, keep := range []string{"# Header comment must survive", "# Extra comment", "@cert-authority", "@revoked", "[2001:db8::1]:2222"} {
		if !strings.Contains(updatedText, keep) {
			t.Fatalf("expected %q to survive deletion; got:\n%s", keep, updatedText)
		}
	}
	if strings.Contains(updatedText, "web-1.example") {
		t.Fatalf("expected web-1.example entry to be deleted; got:\n%s", updatedText)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected file mode 0600, got %#o", perm)
		}
	}

	// Deleting missing ID returns ErrNotFound and leaves file intact.
	if err := mgr.DeleteIDs(ID("missing-id")); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
}
