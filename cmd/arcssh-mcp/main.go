package main

import (
	"arcssh/internal/mcpbridge"
	"arcssh/internal/model"
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

func endpoint() (mcpbridge.Endpoint, error) {
	e := mcpbridge.Endpoint{URL: os.Getenv("ARCSSH_MCP_BRIDGE_URL"), Token: os.Getenv("ARCSSH_MCP_BRIDGE_TOKEN")}
	if _, urlSet := os.LookupEnv("ARCSSH_MCP_BRIDGE_URL"); !urlSet {
		if _, tokenSet := os.LookupEnv("ARCSSH_MCP_BRIDGE_TOKEN"); !tokenSet {
			dir := os.Getenv("ARCSSH_DATA_DIR")
			if dir == "" {
				exe, err := os.Executable()
				if err != nil {
					return e, err
				}
				dir = filepath.Join(filepath.Dir(exe), "data")
			}
			data, err := os.ReadFile(filepath.Join(dir, "mcp-bridge.json"))
			if err != nil {
				return e, err
			}
			if err = json.Unmarshal(data, &e); err != nil {
				return e, err
			}
		}
	}
	u, err := url.Parse(e.URL)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User != nil || u.Path != "/mcp" || e.Token == "" {
		return e, errors.New("invalid desktop bridge credentials")
	}
	return e, nil
}
func run(in io.Reader, out io.Writer) error {
	e, err := endpoint()
	if err != nil {
		return err
	}
	tr := &http.Transport{}
	defer tr.CloseIdleConnections()
	client := http.Client{Transport: tr, Timeout: 12 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	scan := bufio.NewScanner(in)
	scan.Buffer(make([]byte, 8192), model.EditRequestBytes(model.MaxEditFileSizeMB))
	for scan.Scan() {
		req, err := http.NewRequest("POST", e.URL, bytes.NewReader(scan.Bytes()))
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+e.Token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if v, ok := os.LookupEnv("ARCSSH_MCP_ALLOW_WRITES"); ok {
			req.Header.Set("X-Arcssh-Allow-Writes", v)
		}
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		data, readErr := io.ReadAll(resp.Body)
		if err = errors.Join(readErr, resp.Body.Close()); err != nil {
			return err
		}
		switch resp.StatusCode {
		case 202:
			continue
		case 200:
			var buf bytes.Buffer
			if err := json.Compact(&buf, data); err != nil {
				return err
			}
			buf.WriteByte('\n')
			if _, err = buf.WriteTo(out); err != nil {
				return err
			}
		default:
			return fmt.Errorf("desktop MCP bridge returned HTTP %d", resp.StatusCode)
		}
	}
	return scan.Err()
}
func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
