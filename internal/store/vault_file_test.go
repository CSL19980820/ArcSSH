package store

import (
	"arcssh/internal/model"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func populatedVault(n int) vault {
	v := vault{Groups: []model.Group{{ID: "dev", Name: "测试组"}}, Hosts: make([]model.HostConfig, n)}
	for i := range v.Hosts {
		h := &v.Hosts[i]
		h.ID = fmt.Sprint(i)
		h.Name = fmt.Sprintf("测试节点 %05d", i)
		h.GroupID = "dev"
		h.Host = "example.invalid"
		h.Port = 22
		h.Tags = []string{"开发", "test"}
		h.Auth.Username = "demo"
		h.Auth.AuthOrder = defaultAuthOrder()
		h.Bookmarks = []string{"/tmp", "/opt/demo"}
	}
	return v
}

func BenchmarkVaultFile(b *testing.B) {
	for _, n := range []int{100, 10000} {
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			v := populatedVault(n)
			s, err := Open(b.TempDir())
			if err != nil {
				b.Fatal(err)
			}
			name := filepath.Join(s.dir, "vault.json")
			if err := s.writeObjectFileLocked(name, v, []string{"groups", "hosts"}); err != nil {
				b.Fatal(err)
			}
			if err = s.Close(); err != nil {
				b.Fatal(err)
			}
			raw, err := os.ReadFile(name)
			if err != nil {
				b.Fatal(err)
			}
			var fields map[string]json.RawMessage
			if err = json.Unmarshal(raw, &fields); err != nil {
				b.Fatal(err)
			}
			b.Run("open", func(b *testing.B) {
				b.ReportAllocs()
				b.SetBytes(int64(len(raw)))
				for b.Loop() {
					st, err := Open(s.dir)
					if err != nil {
						b.Fatal(err)
					}
					if len(st.vault.Hosts) != n {
						b.Fatal(len(st.vault.Hosts))
					}
					if err = st.Close(); err != nil {
						b.Fatal(err)
					}
				}
			})
			b.Run("unknown", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					if extras, _ := captureSliceItemUnknowns(fields["hosts"], model.HostConfig{}); len(extras) != 0 {
						b.Fatal(len(extras))
					}
				}
			})
			b.Run("write", func(b *testing.B) {
				s, err := Open(s.dir)
				if err != nil {
					b.Fatal(err)
				}
				defer s.Close()
				b.ReportAllocs()
				b.SetBytes(int64(len(raw)))
				for b.Loop() {
					if err := s.writeObjectFileLocked(name, v, []string{"groups", "hosts"}); err != nil {
						b.Fatal(err)
					}
				}
			})
		})
	}
}

func TestVaultFileUnknownFields(t *testing.T) {
	for _, raw := range []string{
		`[{"name":"x","id":"a","auth":{"username":"user"},"tags":["test"]},null,{"id":"b","name":"z"}]`,
		`[{"x":{"a":[true,null,3.0]},"id":"a","future":{"v":1}},{"id":"b","future":2,"future":[1,2]}, {"extra":1}]`,
		`[{"id":"中文","na\u006de":"x","超长":[{"schemaVersion":2}],"schemaVersion":3,"minFormat":2},{"id":"1","ID":"2","Z":null}]`,
		`[{"id":"a","x":"1"},{"id":"a","x":"2"},{"id":"a","name":"y"},{"id":"","unknown":true}]`,
	} {
		var rows []map[string]json.RawMessage
		if err := json.Unmarshal([]byte(raw), &rows); err != nil {
			t.Fatal(err)
		}
		var want map[string]map[string]json.RawMessage
		for _, item := range rows {
			var id string
			if v, ok := item["id"]; ok {
				_ = json.Unmarshal(v, &id)
			}
			if extra := extractUnknownMap(item, jsonFieldNames(model.HostConfig{})); id != "" && len(extra) > 0 {
				if want == nil {
					want = make(map[string]map[string]json.RawMessage)
				}
				want[id] = extra
			}
		}
		input := []byte(raw)
		got, _ := captureSliceItemUnknowns(input, model.HostConfig{})
		clear(input)
		if !reflect.DeepEqual(want, got) {
			t.Errorf("preserved fields differ for %s: got %v, want %v", raw, got, want)
		}
	}
}

func TestVaultFileMatchesLegacyEncoding(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	name := filepath.Join(dir, "vault.json")
	v := populatedVault(18)
	v.Hosts[5].Note = "含 & <tag> \n end"
	s.loadedSchema = map[string]int{"vault.json": 5}
	if err = s.writeObjectFileLocked(name, v, []string{"groups", "hosts"}); err != nil {
		t.Fatal(err)
	}
	want, err := json.MarshalIndent(map[string]any{"minFormat": CurrentFormat, "schemaVersion": 5, "groups": v.Groups, "hosts": v.Hosts}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Error("disk format changed")
	}
}
