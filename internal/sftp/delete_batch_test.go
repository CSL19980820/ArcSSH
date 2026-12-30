package sftp

import (
	"fmt"
	"github.com/pkg/sftp"
	"os"
	"sync/atomic"
	"testing"
)

type countingRealPath struct {
	sftp.FileLister
	calls atomic.Int32
}

func (l *countingRealPath) RealPath(p string) (string, error) {
	l.calls.Add(1)
	if p == "." {
		return testCwd, nil
	}
	return p, nil
}

func TestDeleteBatchParentResolvedOnce(t *testing.T) {
	var stats *countingRealPath
	c := sftpFixture(t, func(h *sftp.Handlers) {
		stats = &countingRealPath{FileLister: h.FileList}
		h.FileList = stats
	})
	var targets []string
	for i := 0; i < 128; i++ {
		p := fmt.Sprintf("%s/part-%d", testCwd, i)
		require(t, CreateFile(c, p))
		targets = append(targets, p)
	}
	stats.calls.Store(0)
	require(t, DeletePaths(c, targets))
	if n := stats.calls.Load(); n != 2 {
		t.Errorf("同目录 128 项实际解析路径 %d 次，预期工作目录与父目录各一次", n)
	}
	items, err := c.ReadDir(testCwd)
	require(t, err)
	if len(items) > 0 {
		t.Fatal("仍有未删除项")
	}
}

func TestDeleteBatchKeepsDistinctNames(t *testing.T) {
	for _, name := range []string{"报告 ", " 报告", "报告　"} {
		t.Run(fmt.Sprintf("%q", name), func(t *testing.T) {
			c := sftpFixture(t, func(*sftp.Handlers) {})
			keep := testCwd + "/报告"
			drop := testCwd + "/" + name
			require(t, CreateFile(c, keep))
			require(t, CreateFile(c, drop))
			rows, err := List(c, testCwd, true)
			require(t, err)
			if len(rows) != 2 {
				t.Fatalf("希望列出两项，实际 %d", len(rows))
			}
			for _, r := range rows {
				if r.Name == name && (r.Path != drop || r.RawPath != drop) {
					t.Errorf("列出的路径错误 %q, %q", r.Path, r.RawPath)
				}
			}
			require(t, DeletePaths(c, []string{drop, drop}))
			if _, err = c.Lstat(keep); err != nil {
				t.Errorf("误删了 %q", keep)
			}
			if _, err = c.Lstat(drop); !os.IsNotExist(err) {
				t.Errorf("未删除 %q", drop)
			}
		})
	}
}

func TestDeleteBatchValidatesAllBeforeDeleting(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	keep := testCwd + "/重要"
	require(t, CreateFile(c, keep))
	if err := DeletePaths(c, []string{keep, testCwd}); err == nil {
		t.Fatal("不应允许删除当前目录")
	}
	_, err := c.Lstat(keep)
	require(t, err)
}

func TestDeletePathRetainsServerBytes(t *testing.T) {
	c := sftpFixture(t, func(*sftp.Handlers) {})
	// Windows 上的内存服务创建文件时会按本机规则处理反斜杠，直接验证列名及删除前的真实路径。
	for _, name := range []string{"\x81\x5c.txt", "报告\\说明"} {
		target := testCwd + "/" + name
		if listed := fastJoinCleanDir(testCwd, testCwd+"/", name); listed != target {
			t.Errorf("列目录改变文件名 %q -> %q", target, listed)
		}
		resolved, err := resolveDeletableTarget(c, testCwd, target)
		require(t, err)
		if resolved != target {
			t.Errorf("解析目标改变文件名 %q -> %q", target, resolved)
		}
	}
}
