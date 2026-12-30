// Command portablezip creates a deterministic Windows portable ZIP archive
// containing ArcSSH.exe, optional companion arcssh-mcp.exe, the portable.arcssh
// mode marker, bilingual portable documentation, and any extra files.
package main

import (
	"archive/zip"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"time"
)

const (
	portableMarkerFile = "portable.arcssh"
	readmeFile         = "README-portable.txt"
)

const markerContent = `# ArcSSH Portable Mode Marker
# Presence of this file activates portable mode (<exeDir>/data) as defined in internal/paths.
# Remove or rename this file to switch back to standard OS user data directory (%APPDATA%\ArcSSH).
mode=portable
`

const bilingualReadme = `ArcSSH Portable Edition
=======================

Presence of portable.arcssh alongside ArcSSH.exe activates Portable Mode:
ArcSSH stores all hosts, encrypted credentials, known_hosts, and preferences
inside the adjacent "data" directory instead of %APPDATA%\ArcSSH.

- Each portable copy uses its own WebView2 profile in "data\webview2". It does
  not import browser-only settings from older shared profiles. Close ArcSSH
  before copying the folder.
- Move or copy ArcSSH.exe, arcssh-mcp.exe, portable.arcssh, and the "data"
  folder together to carry your complete environment across machines.
- Keep this folder in a trusted location: portable credentials use a local
  keystore alongside your data so they remain portable across Windows installs.
- Self-managed portable copies support signed in-app upgrades when a new
  signed release is available.
- Scoop installations are managed by Scoop ("scoop update arcssh") with "data"
  persisted automatically across updates.
- To return to standard system data storage (%APPDATA%\ArcSSH), remove or rename
  portable.arcssh.

ArcSSH 便携版说明
=================

只要在 ArcSSH.exe 同级目录下存在 portable.arcssh 标记文件，ArcSSH 就会
自动启用便携模式：所有主机清单、加密凭据、known_hosts 与偏好设置均保存在
同级 "data" 目录中，不会写入系统盘 %APPDATA%\ArcSSH。

- 每份便携版的界面缓存保存在 "data\webview2"。旧版仅保存在共享浏览器里的
  显示设置不会自动迁移。复制前请先退出程序。
- 复制或迁移时，请将 ArcSSH.exe、arcssh-mcp.exe、portable.arcssh 与
  "data" 文件夹一并打包带走。
- 请将便携目录存放在可信位置：为保证跨主机便携可用，凭据密钥随便携目录
  存放。
- 自行解压的便携版支持在应用内自动拉取并校验 Ed25519 签名完成原地自更新。
- 若通过 Scoop 安装，请使用 "scoop update arcssh" 更新（"data" 目录会
  由 Scoop 自动持久化保留）。
- 如需切回系统默认配置目录（%APPDATA%\ArcSSH），移除或重命名
  portable.arcssh 即可。
`

type extraFile struct {
	source      string
	destination string
}

func main() {
	if err := runArgs(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "portablezip:", err)
		os.Exit(1)
	}
}

func runArgs(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("portablezip", flag.ContinueOnError)
	program := flags.String("program", "", "path to Windows ArcSSH executable")
	programName := flags.String("program-name", "ArcSSH.exe", "archive entry name for main executable")
	mcpPath := flags.String("mcp", "", "optional path to companion arcssh-mcp.exe")
	stamp := flags.String("time", "", "deterministic modification time for all entries (RFC3339)")
	outPath := flags.String("o", "", "output ZIP archive path")

	var extras []extraFile
	flags.Func("file", "bundle extra file as SRC=DEST (repeatable)", func(value string) error {
		src, dst, ok := strings.Cut(value, "=")
		if !ok || strings.TrimSpace(src) == "" || strings.TrimSpace(dst) == "" {
			return errors.New("expected SRC=DEST")
		}
		extras = append(extras, extraFile{source: strings.TrimSpace(src), destination: strings.TrimSpace(dst)})
		return nil
	})
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *program == "" || *stamp == "" || *outPath == "" || flags.NArg() != 0 {
		return errors.New("usage: portablezip -program ArcSSH.exe -time RFC3339 -o OUT.zip [-mcp arcssh-mcp.exe] [-file SRC=DEST]")
	}
	modified, err := time.Parse(time.RFC3339, *stamp)
	if err != nil {
		return fmt.Errorf("invalid -time: %w", err)
	}
	if err := packageArchive(*program, *programName, *mcpPath, *outPath, modified.UTC(), extras); err != nil {
		return err
	}
	fmt.Fprintf(out, "wrote portable archive %s\n", *outPath)
	return nil
}

func normalizeExtras(programName string, hasMCP bool, extras []extraFile) ([]extraFile, error) {
	reserved := map[string]bool{
		strings.ToLower(programName):        true,
		strings.ToLower(portableMarkerFile): true,
		strings.ToLower(readmeFile):         true,
	}
	if hasMCP {
		reserved["arcssh-mcp.exe"] = true
	}

	out := make([]extraFile, 0, len(extras))
	seen := make(map[string]bool, len(extras))
	for _, item := range extras {
		dest := strings.ReplaceAll(strings.TrimSpace(item.destination), "\\", "/")
		if dest == "" || strings.HasPrefix(dest, "/") || strings.Contains(dest, ":") {
			return nil, fmt.Errorf("unsafe extra destination %q", item.destination)
		}
		clean := path.Clean(dest)
		if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
			return nil, fmt.Errorf("path traversal in extra destination %q", item.destination)
		}
		lower := strings.ToLower(clean)
		if reserved[lower] {
			return nil, fmt.Errorf("extra destination %q conflicts with built-in archive entry", clean)
		}
		if seen[lower] {
			return nil, fmt.Errorf("duplicate extra destination %q", clean)
		}
		seen[lower] = true
		out = append(out, extraFile{source: item.source, destination: clean})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].destination < out[j].destination })
	return out, nil
}

func packageArchive(programPath, programName, mcpPath, outPath string, modified time.Time, extras []extraFile) (err error) {
	programName = strings.TrimSpace(programName)
	if programName == "" || strings.ContainsAny(programName, `/\`) {
		return fmt.Errorf("invalid -program-name %q", programName)
	}
	normExtras, err := normalizeExtras(programName, mcpPath != "", extras)
	if err != nil {
		return err
	}

	progFile, err := os.Open(programPath)
	if err != nil {
		return err
	}
	defer progFile.Close()

	var mcpFile *os.File
	if mcpPath != "" {
		mcpFile, err = os.Open(mcpPath)
		if err != nil {
			return err
		}
		defer mcpFile.Close()
	}

	tmp := outPath + ".tmp"
	outFile, err := os.Create(tmp)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := outFile.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			_ = os.Remove(tmp)
		} else {
			err = os.Rename(tmp, outPath)
		}
	}()

	return writeZip(outFile, programName, progFile, mcpFile, modified, normExtras)
}

func writeZip(out io.Writer, programName string, program io.Reader, mcp io.Reader, modified time.Time, extras []extraFile) error {
	modified = modified.UTC()
	zw := zip.NewWriter(out)

	writeEntry := func(name string, mode os.FileMode, src io.Reader) error {
		hdr := &zip.FileHeader{
			Name:     name,
			Method:   zip.Deflate,
			Modified: modified,
		}
		hdr.SetMode(mode)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		_, err = io.Copy(w, src)
		return err
	}

	if err := writeEntry(programName, 0o755, program); err != nil {
		return err
	}
	if mcp != nil {
		if err := writeEntry("arcssh-mcp.exe", 0o755, mcp); err != nil {
			return err
		}
	}
	if err := writeEntry(portableMarkerFile, 0o644, strings.NewReader(markerContent)); err != nil {
		return err
	}
	if err := writeEntry(readmeFile, 0o644, strings.NewReader(bilingualReadme)); err != nil {
		return err
	}
	for _, extra := range extras {
		f, err := os.Open(extra.source)
		if err != nil {
			return err
		}
		writeErr := writeEntry(extra.destination, 0o644, f)
		closeErr := f.Close()
		if writeErr != nil {
			return writeErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return zw.Close()
}
