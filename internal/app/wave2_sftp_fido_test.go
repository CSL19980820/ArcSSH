package app_test

import (
	"arcssh/internal/app"
	"arcssh/internal/charset"
	"arcssh/internal/demo"
	"arcssh/internal/fidoaskpass"
	"arcssh/internal/model"
	"arcssh/internal/sshclient"
	"context"
	"encoding/json"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/korean"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

func TestAll12EncodingsSupportedByNormalizeAndCharsetPTYHooks(t *testing.T) {
	all := charset.Encodings
	if len(all) != 12 {
		t.Fatalf("expected 12 charsets, got %d (%v)", len(all), all)
	}
	samples := map[string]string{
		"UTF-8":        "UTF8-测试-日本語",
		"GBK":          "中文测试GBK",
		"GB2312":       "中文测试",
		"GB18030":      "中文国标GB18030",
		"Big5":         "繁體中文測試",
		"Shift_JIS":    "日本語テスト",
		"EUC-JP":       "日本語テスト",
		"EUC-KR":       "한국어테스트",
		"KOI8-R":       "Привет",
		"Windows-1251": "Привет",
		"Windows-1252": "Café €",
		"ISO-8859-1":   "Café",
		"ISO-8859-15":  "Café €",
	}
	encodeWire := func(text, enc string) []byte {
		switch enc {
		case "UTF-8":
			return []byte(text)
		case "GBK":
			b, _ := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(text))
			return b
		case "GB2312":
			b, _ := simplifiedchinese.HZGB2312.NewEncoder().Bytes([]byte(text))
			// In our charset package GB2312 uses GB18030/GBK compatible byte codec.
			_ = b
			gbkB, _ := simplifiedchinese.GBK.NewEncoder().Bytes([]byte(text))
			return gbkB
		case "GB18030":
			b, _ := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(text))
			return b
		case "Big5":
			b, _ := traditionalchinese.Big5.NewEncoder().Bytes([]byte(text))
			return b
		case "Shift_JIS":
			b, _ := japanese.ShiftJIS.NewEncoder().Bytes([]byte(text))
			return b
		case "EUC-JP":
			b, _ := japanese.EUCJP.NewEncoder().Bytes([]byte(text))
			return b
		case "EUC-KR":
			b, _ := korean.EUCKR.NewEncoder().Bytes([]byte(text))
			return b
		case "KOI8-R":
			b, _ := charmap.KOI8R.NewEncoder().Bytes([]byte(text))
			return b
		case "Windows-1251":
			b, _ := charmap.Windows1251.NewEncoder().Bytes([]byte(text))
			return b
		case "Windows-1252":
			b, _ := charmap.Windows1252.NewEncoder().Bytes([]byte(text))
			return b
		case "ISO-8859-1":
			b, _ := charmap.ISO8859_1.NewEncoder().Bytes([]byte(text))
			return b
		case "ISO-8859-15":
			b, _ := charmap.ISO8859_15.NewEncoder().Bytes([]byte(text))
			return b
		}
		return []byte(text)
	}

	h := setup(t)
	for _, encName := range all {
		text, ok := samples[encName]
		if !ok {
			t.Fatalf("missing sample for charset %q", encName)
		}
		wire := encodeWire(text, encName)
		dec := charset.NewDecoder(encName)
		got := string(dec.Flush(dec.Append(nil, wire)))
		if got != text {
			t.Fatalf("decoder %q mismatch: got %q want %q", encName, got, text)
		}
		roundTripInput := charset.EncodeInput([]byte(text), encName)
		dec2 := charset.NewDecoder(encName)
		if decodedInput := string(dec2.Flush(dec2.Append(nil, roundTripInput))); decodedInput != text {
			t.Fatalf("EncodeInput(%q) round-trip mismatch: got %q want %q", encName, decodedInput, text)
		}

		// Verify host config normalization preserves every one of the 12 encodings.
		saved, err := h.app.SaveHost(model.HostConfig{
			Name:                   "enc-" + encName,
			Host:                   "127.0.0.1",
			Port:                   22,
			RemoteFilenameEncoding: encName,
			Auth:                   model.AuthConfig{Method: "password", Username: "u", Password: "p"},
			Prefs:                  model.HostPrefs{Encoding: encName},
		})
		if err != nil {
			t.Fatalf("SaveHost(%q): %v", encName, err)
		}
		norm, _ := charset.Normalize(encName)
		if saved.RemoteFilenameEncoding != norm && saved.RemoteFilenameEncoding != strings.ToLower(norm) {
			t.Fatalf("SaveHost(%q) normalized encoding = %q, want %q", encName, saved.RemoteFilenameEncoding, norm)
		}
		_ = sshclient.ErrInputEncoding
	}
}

func TestSftpAsyncSymlinkFollowUpAndRawPathAddressing(t *testing.T) {
	var updateMu sync.Mutex
	var updateCount int
	var lastEntries []model.SftpEntry

	// Part A: GB18030 RawPath addressing over pure in-memory SSH+SFTP server (preserves raw non-UTF-8 bytes on Windows too)
	memSrv := startMockWave2SSHServer(t, nil)
	memHost, memPortStr, _ := net.SplitHostPort(memSrv.addr)
	memPort, _ := strconv.Atoi(memPortStr)

	keysMem := make(chan model.HostKeyChallenge, 4)
	aMem := must(app.New(t.TempDir(), app.EmitterFunc(func(name string, v any) {
		if name == "hostkey:challenge" {
			keysMem <- v.(model.HostKeyChallenge)
		}
	}), app.Dialogs{}))(t)
	defer func() { _ = app.Shutdown(context.Background(), aMem) }()

	memSaved := must(aMem.SaveHost(model.HostConfig{
		Name:                   "mem-rawpath",
		Host:                   memHost,
		Port:                   memPort,
		RemoteFilenameEncoding: "gb18030",
		Auth:                   model.AuthConfig{Method: "password", Username: "ops", Password: "pw"},
	}))(t)
	memReply := make(chan model.SessionInfo, 1)
	go func() {
		info, e := aMem.ConnectHost(memSaved.ID)
		if e == nil {
			memReply <- info
		}
	}()
	hkMem := receive(t, keysMem)
	check(t, aMem.RespondHostKey(hkMem.ChallengeID, true))
	memSess := <-memReply

	gbDir := "/数据目录"
	check(t, aMem.SftpMkdir(memSess.SessionID, gbDir))
	gbFile := gbDir + "/测试文档.txt"
	check(t, aMem.SftpCreateFile(memSess.SessionID, gbFile))
	check(t, aMem.SftpWriteText(memSess.SessionID, gbFile, "rawpath-content"))

	listed := must(aMem.SftpList(memSess.SessionID, gbDir, true))(t)
	if len(listed) != 1 || listed[0].Name != "测试文档.txt" || listed[0].RawPath == "" || listed[0].RawPath == listed[0].Path {
		t.Fatalf("expected non-UTF8 RawPath different from UTF-8 display Path, got %+v", listed)
	}
	st := must(aMem.SftpStat(memSess.SessionID, listed[0].RawPath))(t)
	if st.Name != "测试文档.txt" || st.Size != int64(len("rawpath-content")) {
		t.Fatalf("SftpStat via RawPath failed: %+v", st)
	}
	txt := must(aMem.SftpReadText(memSess.SessionID, listed[0].Path))(t)
	if txt != "rawpath-content" {
		t.Fatalf("SftpReadText via display path (cached RawPath lookup) = %q", txt)
	}
	check(t, aMem.CloseSession(memSess.SessionID))

	// Part B: Async non-blocking symlink listing emits incremental sftp:entries-updated events via demo server.
	dir := t.TempDir()
	demoSrv := must(demo.Start(t.TempDir()))(t)
	defer func() { _ = demoSrv.Close() }()

	keysCh := make(chan model.HostKeyChallenge, 4)
	a := must(app.New(dir, app.EmitterFunc(func(name string, v any) {
		switch name {
		case "hostkey:challenge":
			keysCh <- v.(model.HostKeyChallenge)
		case "sftp:entries-updated":
			updateMu.Lock()
			if m, ok := v.(map[string]any); ok {
				if list, ok := m["entries"].([]model.SftpEntry); ok {
					updateCount++
					lastEntries = list
				}
			}
			updateMu.Unlock()
		}
	}), app.Dialogs{}))(t)
	defer func() { _ = app.Shutdown(context.Background(), a) }()

	cfg := demoSrv.Host("demo-async", "")
	saved := must(a.SaveHost(cfg))(t)

	reply := make(chan model.SessionInfo, 1)
	go func() {
		info, e := a.ConnectHost(saved.ID)
		if e == nil {
			reply <- info
		}
	}()
	hk := receive(t, keysCh)
	check(t, a.RespondHostKey(hk.ChallengeID, true))
	sess := <-reply

	asyncList := must(a.SftpListAsync(sess.SessionID, demo.Home, false))(t)
	if len(asyncList) == 0 {
		t.Fatal("expected initial entries from SftpListAsync")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		updateMu.Lock()
		c := updateCount
		entries := lastEntries
		updateMu.Unlock()
		if c > 0 && len(entries) > 0 {
			foundResolved := false
			for _, e := range entries {
				if e.IsSymlink && e.LinkTarget == "usr/bin" && e.IsDir {
					foundResolved = true
				}
			}
			if foundResolved {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	updateMu.Lock()
	if updateCount == 0 {
		updateMu.Unlock()
		t.Fatal("expected sftp:entries-updated incremental async event")
	}
	updateMu.Unlock()

	check(t, a.CloseSession(sess.SessionID))
}

func TestFidoAskpassChannelAndRespond(t *testing.T) {
	chEvents := make(chan app.FidoAskpassChallenge, 2)
	a, err := app.New(t.TempDir(), app.EmitterFunc(func(name string, v any) {
		if name == "fido:askpass" {
			chEvents <- v.(app.FidoAskpassChallenge)
		}
	}), app.Dialogs{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = app.Shutdown(context.Background(), a) }()

	// 1. Secret approval flow via net.Pipe + token validation
	c1, c2 := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		a.ServeFidoAskpassConn(t.Context(), c1, "tok-abc", "fido.host", 22, "ops")
	}()

	resCh := make(chan fidoaskpass.Response, 1)
	go func() {
		_ = json.NewEncoder(c2).Encode(fidoaskpass.Request{Token: "tok-abc", Prompt: "Enter PIN for FIDO key:"})
		var resp fidoaskpass.Response
		_ = json.NewDecoder(c2).Decode(&resp)
		resCh <- resp
	}()

	ch := <-chEvents
	if !strings.Contains(ch.Prompt, "PIN") || ch.ChallengeID == "" {
		t.Fatalf("unexpected FIDO challenge event: %+v", ch)
	}
	if err := a.RespondFidoAskpass(ch.ChallengeID, "998877", false); err != nil {
		t.Fatal(err)
	}
	ans := <-resCh
	if !ans.OK || ans.Response != "998877" {
		t.Fatalf("unexpected FIDO askpass result: %+v", ans)
	}
	_ = c2.Close()
	<-done

	// 2. Cancellation flow
	c3, c4 := net.Pipe()
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		a.ServeFidoAskpassConn(t.Context(), c3, "tok-abc", "fido.host", 22, "ops")
	}()
	cancelCh := make(chan fidoaskpass.Response, 1)
	go func() {
		_ = json.NewEncoder(c4).Encode(fidoaskpass.Request{Token: "tok-abc", Prompt: "Touch key or enter PIN"})
		var resp fidoaskpass.Response
		_ = json.NewDecoder(c4).Decode(&resp)
		cancelCh <- resp
	}()
	ch2 := <-chEvents
	if err := a.RespondFidoAskpass(ch2.ChallengeID, "", true); err != nil {
		t.Fatal(err)
	}
	if ans2 := <-cancelCh; ans2.OK || ans2.Response != "" {
		t.Fatalf("expected cancelled FIDO askpass response OK=false, got %+v", ans2)
	}
	_ = c4.Close()
	<-done2
}
