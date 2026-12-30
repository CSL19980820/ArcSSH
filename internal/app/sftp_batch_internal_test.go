package app

import (
	"arcssh/internal/model"
	fileops "arcssh/internal/sftp"
	"context"
	"fmt"
	"slices"
	"testing"
)

func TestSftpBatchResolution(t *testing.T) {
	a := newBatchPathApp(t, "gbk")
	enc := a.effectiveFilenameEncoding("s")
	const dir = "/目录"
	rawDir := fileops.EncodeRemoteFilename(dir, enc)
	if rawDir == dir {
		t.Fatal("测试需要旧编码目录")
	}
	// 同级混用 UTF-8 与 GBK，完整路径直接转码不能复原第一个文件名。
	raw := rawDir + "/报告 "
	entries := []model.SftpEntry{
		{Path: dir + "/报告", RawPath: rawDir + "/plain"},
		{Path: dir + "/报告 ", RawPath: raw},
		{Path: dir + "/ 文件", RawPath: rawDir + "/ leading"},
	}
	c := a.dirCache
	c.storeEntry("s", makeCacheKey(enc, rawDir), rawDir, entries)
	c.storeEntry("s", makeCacheKey("utf-8", dir), dir, []model.SftpEntry{
		{Path: dir + "/未缓存", RawPath: "/wrong-encoding"},
	})
	c.storeEntry("other", makeCacheKey(enc, dir), dir, []model.SftpEntry{
		{Path: dir + "/未缓存", RawPath: "/wrong-session"},
	})
	c.storeEntry("s", makeCacheKey(enc, "/C:/Docs"), "/C:/Docs", []model.SftpEntry{
		{Path: "/C:/Docs/test", RawPath: "/C:/Docs/raw-test"},
	})
	in := []string{dir + "/报告 ", dir + "/未缓存", "c:\\Docs\\test", dir + "/ 文件", raw, dir + "/报告", dir + "/报告 "}
	want := []string{raw, fileops.EncodeRemoteFilename(in[1], enc), "/C:/Docs/raw-test", rawDir + "/ leading", raw, rawDir + "/plain", raw}
	before := slices.Clone(in)
	got, err := a.resolveRemoteRawPaths("s", in)
	if err != nil || !slices.Equal(got, want) || !slices.Equal(in, before) {
		t.Fatalf("原始路径、顺序或重复项不一致: %q, want %q, err %v", got, want, err)
	}
	for i, p := range in {
		if single := a.resolveRemoteRawPath("s", p); single != want[i] {
			t.Errorf("单项与批量不一致 %q: %q", p, single)
		}
	}
}

func TestSftpBatchValidateBeforeAccess(t *testing.T) {
	a := &App{}
	for _, invalid := range []string{"", "/dir/\x00invalid"} {
		paths := []string{"/dir/ok", invalid}
		if a.SftpDeletePaths("s", paths) == nil || a.SftpDownloadPaths("s", paths, "") == nil {
			t.Fatal("无效项不应进入删除或下载")
		}
	}
	if a.SftpDeletePaths("s", nil) != nil || a.SftpDownloadPaths("s", nil, "") != nil {
		t.Fatal("空列表应直接返回")
	}
}

func TestSftpBatchInvalidate(t *testing.T) {
	c := newSftpDirCache()
	affected := []string{"/dir", "/dir/报告 ", "/dir/报告 /sub", "/raw", "/raw/target/a", "/C:/", "/C:/one/sub"}
	kept := []string{"/", "/dir/报告", "/dir/报告  ", "/dir/报告 /../邻居", "/raw/target-2", "/C:/other", "/D:/"}
	for _, dir := range append(slices.Clone(affected), kept...) {
		dir = normalizeRemoteCachePath(dir)
		for _, enc := range []string{"utf-8", "gbk"} {
			c.storeEntry("s", makeCacheKey(enc, dir), dir, nil)
		}
	}
	c.storeEntry("other", makeCacheKey("utf-8", "/dir"), "/dir", nil)
	b := c.getBucket("s", false)
	f := &sftpDirFlight{normDir: "/dir/报告 /sub"}
	b.inflight["test"] = f
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c.registerAsyncCancel("s", "/raw/target", cancel)
	c.invalidateTrees("s", []string{"/dir/报告 ", "c:\\one"}, []string{"/raw/target", "/C:/one"})
	if !f.invalidated || len(b.inflight) != 0 || ctx.Err() == nil {
		t.Fatal("旧预取和后台更新不应再回填已删除的目录")
	}
	for _, dir := range kept {
		if _, ok := c.lookupFresh("s", "gbk", normalizeRemoteCachePath(dir), 0); !ok {
			t.Fatalf("不应失效: %q", dir)
		}
	}
	if _, ok := c.lookupFresh("other", "utf-8", "/dir", 0); !ok || c.Len() != 2*len(kept)+1 {
		t.Fatalf("失效范围不正确，剩余 %d", c.Len())
	}
}

func newBatchPathApp(t testing.TB, enc string) *App {
	t.Helper()
	a := &App{dirCache: newSftpDirCache()}
	if err := a.SftpSetSessionFilenameEncoding("s", enc); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		sftpExtMu.Lock()
		delete(sessionEncodings, a)
		sftpExtMu.Unlock()
	})
	return a
}

func TestSftpBatchPathIdentity(t *testing.T) {
	c := newSftpDirCache()
	c.storeEntry("s", makeCacheKey("utf-8", "/dir"), "/dir", []model.SftpEntry{
		{Path: "/dir/报告", RawPath: "/dir/报告"},
		{Path: "/dir/报告 ", RawPath: "/dir/报告 "},
	})
	if raw, ok := c.lookupRawPath("s", "utf-8", "/dir/报告 "); !ok || raw != "/dir/报告 " {
		t.Errorf("末尾空格被误认成另一个文件: %q", raw)
	}
	if raw, ok := c.lookupRawPath("s", "gbk", "/dir/报告"); ok {
		t.Errorf("使用了其他编码的缓存: %q", raw)
	}
	// GBK 双字节字符的第二个字节可以是 0x5c，不能把它当 Windows 分隔符。
	const legacy = "/dir/\x81\x5c"
	if got := normalizeRemoteCachePath(legacy); got != legacy {
		t.Errorf("原始字节被改成了分隔符: %q", got)
	}
}

func TestSftpBatchExactRawBeforeAlias(t *testing.T) {
	a := newBatchPathApp(t, "utf-8")
	a.dirCache.storeEntry("s", makeCacheKey("utf-8", "/dir"), "/dir", []model.SftpEntry{
		{Path: "/dir/sub/../name", RawPath: "/dir/alias"},
		{Path: "/dir/name", RawPath: "/dir/exact"},
	})
	paths := []string{"/dir/name", "/dir/sub/../name"}
	got, err := a.resolveRemoteRawPaths("s", paths)
	if err != nil || !slices.Equal(got, []string{"/dir/exact", "/dir/alias"}) {
		t.Errorf("规范化别名覆盖了精确路径: %q, err %v", got, err)
	}
	if got := a.resolveRemoteRawPath("s", paths[0]); got != "/dir/exact" {
		t.Errorf("单项解析误用别名: %q", got)
	}
}

// 6a18fcf 的逐项流程与批量版本共用数据。计时不含造数、网络或磁盘。
func BenchmarkSftpBatchPaths(b *testing.B) {
	a := newBatchPathApp(b, "utf-8")
	for i := 1; i < sftpDirCacheLimitPerSession; i++ {
		dir := fmt.Sprintf("/other/%03d", i)
		a.dirCache.storeEntry("s", makeCacheKey("utf-8", dir), dir, nil)
	}
	paths := make([]string, 5000)
	entries := make([]model.SftpEntry, len(paths))
	for i := range paths {
		paths[i] = fmt.Sprintf("/dir/报告-%04d.txt", i)
		entries[i] = model.SftpEntry{Path: paths[i], RawPath: paths[i]}
	}
	const dir = "/dir"
	a.dirCache.storeEntry("s", makeCacheKey("utf-8", dir), dir, entries)
	b.Run("Resolve/Sequential", func(b *testing.B) {
		for b.Loop() {
			out := make([]string, len(paths))
			for i, p := range paths {
				if err := validRemote(p); err != nil {
					b.Fatal(err)
				}
				out[i] = a.resolveRemoteRawPath("s", p)
			}
			if !slices.Equal(out, paths) {
				b.Fatal("路径顺序改变")
			}
		}
	})
	b.Run("Resolve/Batch", func(b *testing.B) {
		for b.Loop() {
			out, err := a.resolveRemoteRawPaths("s", paths)
			if err != nil || !slices.Equal(out, paths) {
				b.Fatalf("路径结果错误: %v", err)
			}
		}
	})
	b.Run("Invalidate/Sequential", func(b *testing.B) {
		for b.Loop() {
			a.dirCache.storeEntry("s", makeCacheKey("utf-8", dir), dir, entries)
			for _, p := range paths {
				a.dirCache.invalidateTree("s", p)
			}
			if a.dirCache.Len() != sftpDirCacheLimitPerSession-1 {
				b.Fatal("失效范围不正确")
			}
		}
	})
	b.Run("Invalidate/Batch", func(b *testing.B) {
		for b.Loop() {
			a.dirCache.storeEntry("s", makeCacheKey("utf-8", dir), dir, entries)
			a.dirCache.invalidateTrees("s", paths, paths)
			if a.dirCache.Len() != sftpDirCacheLimitPerSession-1 {
				b.Fatal("失效范围不正确")
			}
		}
	})
}
