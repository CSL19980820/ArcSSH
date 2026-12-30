package store

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"arcssh/internal/model"
)

func TestGroupParentCycle(t *testing.T) {
	for _, tc := range []struct{ name, id string }{{"new", ""}, {"existing", "c"}} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "vault.json")
			original := []byte(`{"groups":[
				{"id":"a","name":"A","parentId":"b","defaults":{"username":"nearest"}},
				{"id":"b","name":"B","parentId":"a","defaults":{"username":"other","port":2200}},
				{"id":"c","name":"C"}
			],"hosts":[]}`)
			if err := os.WriteFile(path, original, 0600); err != nil {
				t.Fatal(err)
			}
			s, err := Open(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()

			h, err := s.ResolveHostConfig(model.HostConfig{GroupID: "a"})
			if err != nil || h.Auth.Username != "nearest" || h.Port != 2200 {
				t.Fatalf("inherited defaults = %q, %d, %v", h.Auth.Username, h.Port, err)
			}
			group := model.Group{ID: tc.id, Name: "child", ParentID: "a"}
			if _, err := s.SaveGroup(group); err == nil || !strings.Contains(err.Error(), "cycle") {
				t.Fatalf("expected parent cycle, got %v", err)
			}
			raw, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(raw, original) {
				t.Fatalf("rejected save changed the vault: %v", err)
			}

			// 旧环不应阻止把其中一个组移回根目录，修正后允许正常创建或移动。
			if _, err := s.SaveGroup(model.Group{ID: "a", Name: "A"}); err != nil {
				t.Fatal(err)
			}
			group.ParentID = "b"
			saved, err := s.SaveGroup(group)
			if err != nil || saved.ParentID != "b" || saved.ID == "" {
				t.Fatalf("save after repair: %+v, %v", saved, err)
			}
			if _, err := s.SaveGroup(model.Group{ID: "a", Name: "A", ParentID: saved.ID}); err == nil {
				t.Fatal("allowed moving a group below its own descendant")
			}
		})
	}
}
