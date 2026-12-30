package app

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestLocalFsListing(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"README.MD", "a.txt", "中文.log", ".env"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(root, "z-dir"), 0700); err != nil {
		t.Fatal(err)
	}
	a := new(App)
	for _, show := range []bool{false, true} {
		items, err := a.LocalFsList(root, show)
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, it := range items {
			names = append(names, it.Name)
			if it.IsHidden != (it.Name == ".env") || it.Path != filepath.Join(root, it.Name) || it.IsDir != (it.Name == "z-dir") || (!it.IsDir && it.Size != int64(len(it.Name))) || it.ModTime == 0 || it.Mode == "" {
				t.Fatalf("unexpected entry: %+v", it)
			}
		}
		want := "z-dir,a.txt,README.MD,中文.log"
		if show {
			want = "z-dir,.env,a.txt,README.MD,中文.log"
		}
		if strings.Join(names, ",") != want {
			t.Fatalf("got %v, want %s", names, want)
		}
	}
	if _, err := a.LocalFsList(filepath.Join(root, "absent"), false); !os.IsNotExist(err) {
		t.Fatalf("missing directory: %v", err)
	}
}

func BenchmarkLocalFsList(b *testing.B) {
	a := new(App)
	for _, count := range []int{200, 5000} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			root := b.TempDir()
			for n := 0; n < count; n++ {
				name := fmt.Sprintf("Report-%05d-测试-%04d.TXT", (n*47)%count, n)
				if n%4 == 0 {
					name = strings.ToLower(name)
				}
				if err := os.WriteFile(filepath.Join(root, name), nil, 0600); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportAllocs()
			b.ResetTimer()
			for b.Loop() {
				entries, err := a.LocalFsList(root, false)
				if err != nil || len(entries) != count {
					b.Fatalf("%v, len=%d", err, len(entries))
				}
			}
		})
	}
}

func TestLocalFsNamesRemainDistinct(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix names may end with spaces")
	}
	dir := t.TempDir()
	plain := filepath.Join(dir, "report")
	spaced := plain + " "
	for _, p := range []string{plain, spaced} {
		if err := os.WriteFile(p, []byte(p), 0600); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(dir, "alias")
	if err := os.Symlink(plain, alias); err != nil {
		t.Fatal(err)
	}
	a := new(App)
	rows, err := a.LocalFsList(dir, false)
	if err != nil || len(rows) != 3 || !rows[0].IsSymlink || rows[0].LinkTarget != plain || rows[0].Size != int64(len(plain)) {
		t.Fatalf("%+v %v", rows, err)
	}
	renamed := filepath.Join(dir, "moved ")
	if err := a.LocalFsRename(spaced, renamed); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(renamed); err != nil || string(got) != spaced {
		t.Fatalf("%q %v", got, err)
	}
	if err := a.LocalFsRename(renamed, spaced); err != nil {
		t.Fatal(err)
	}
	if err := a.LocalFsDelete(spaced); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(plain); err != nil || string(got) != plain {
		t.Fatalf("%q %v", got, err)
	}
}
