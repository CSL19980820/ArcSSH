package demo

import (
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"
)

// ServiceSamples counts fixed service-inspection requests served by this demo.
func (s *Server) ServiceSamples() uint64 { return s.serviceSamples.Load() }
func (s *Server) HealthPort() int        { return s.healthListener.Addr().(*net.TCPAddr).Port }
func (s *Server) startHealth() error {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/actuator/health", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("/redirect", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/missing", http.StatusFound) })
	mux.HandleFunc("/timeout", func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	s.healthListener = l
	s.health = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	s.healthDone = make(chan error, 1)
	s.wg.Go(func() {
		err := s.health.Serve(l)
		if err == http.ErrServerClosed {
			err = nil
		}
		s.healthDone <- err
	})
	return nil
}
func (s *Server) serviceSample() string {
	var b strings.Builder
	t := s.serviceSamples.Add(1)
	fmt.Fprintf(&b, "sys\t100\t%d\t16384000\n", 100000+t)
	encode := func(v string) string { return base64.StdEncoding.EncodeToString([]byte(v)) }
	for i, v := range []struct {
		name, exe, args string
		port            int
	}{
		{"java", "/usr/bin/java", "java\x00-DappName=qiz-ai-gateway-2.0\x00-Xmx2g\x00-Dauth.password=secret\x00-Dserver.port=10022\x00-jar\x00gateway.jar", 10022}, {"java", "/usr/bin/java", "java\x00-DappName=nacos\x00-jar\x00nacos.jar", 8848}, {"redis-server", "/usr/bin/redis-server", "redis-server", 6379}, {"dmserver", "/opt/dm/bin/dmserver", "dmserver", 5236}, {"nginx", "/usr/sbin/nginx", "nginx", 80}, {"node", "/usr/bin/node", "node\x00server.js", 18080}} {
		id := 100 + i
		fmt.Fprintf(&b, "ss\tLISTEN 0 128 0.0.0.0:%d 0.0.0.0:* users:((%q,pid=%d,fd=4))\n", v.port, v.name, id)
		if v.port == 18080 {
			fmt.Fprintf(&b, "ss\tLISTEN 0 128 [::]:18080 [::]:* users:((%q,pid=%d,fd=5))\n", v.name, id)
		}
		stat := fmt.Sprintf("%d (%s) S 1 2 3 4 5 6 7 8 9 10 %d 10 0 0 0 0 0 0 1234", id, v.name, 100+t)
		fmt.Fprintf(&b, "proc\t%d\t%s\t%s\t%s\t%s\t524288\t%s\t%s\n", id, encode(v.args), encode(Home), encode(v.exe), encode(stat), encode(User), encode(v.name))
	}
	b.WriteString("ss\tLISTEN 0 128 127.0.0.1:9100 0.0.0.0:*\n")
	return b.String()
}
