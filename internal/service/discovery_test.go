package service

import (
	"arcssh/internal/model"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
)

func TestCPUSamplesRespectProcessStart(t *testing.T) {
	var collector Collector
	sample := func(up, start, ticks int) model.DiscoveredService {
		stat := fmt.Sprintf("42 (server with spaces) S 1 2 3 4 5 6 7 8 9 10 %d 0 0 0 0 0 0 0 %d", ticks, start)
		data := fmt.Sprintf("sys\t100\t%d\t\nss\tLISTEN 0 1 127.0.0.1:8000 *:* users:((pid=42))\nproc\t42\t\t\t\t%s\t\t\t\ngobin\t42\n", up, base64.StdEncoding.EncodeToString([]byte(stat)))
		d, err := collector.Parse("host", "", data)
		if err != nil {
			t.Fatal(err)
		}
		return d.Services[0]
	}
	p := sample(10, 100, 20)
	if p.CPUPercent != nil || p.MemBytes != nil || p.WorkDir != nil || p.ExecPath != nil || p.AppType != "go" {
		t.Fatal(p)
	}
	p = sample(12, 100, 120)
	if p.CPUPercent == nil || *p.CPUPercent != 50 {
		t.Fatal("wrong CPU delta", p)
	}
	if p = sample(14, 1250, 200); p.CPUPercent != nil {
		t.Fatal("reused PID carried old CPU sample")
	}
}

func TestClassifyServices(t *testing.T) {
	for _, tc := range [][3]string{
		{"java", "-jar kkfileview.jar", "kkfileview"}, {"java", "-Dnacos.home=/opt/nacos", "nacos"},
		{"java", "--redis-server=redis.internal", "java"}, {"mysqld", "", "mysql"}, {"postgres", "", "postgres"},
		{"meilisearch", "", "meilisearch"}, {"python3.12", "", "python"}, {"docker-proxy", "", "docker"},
		{"unrelated", "/etc/nginx", "other"},
	} {
		if got := classify(tc[0], "/usr/bin/"+tc[0], []string{tc[1]}); got != tc[2] {
			t.Errorf("classify %s = %s, want %s", tc[0], got, tc[2])
		}
	}
}

func TestParseListenersAndArguments(t *testing.T) {
	c := Collector{}
	d, e := c.Parse("h", "test", "sys\t100\t1000\t10000\nnetstat\ttcp6 0 0 :::1234 :::* LISTEN 42/node\nnetstat\ttcp 0 0 127.0.0.1:1234 0.0.0.0:* LISTEN 42/node\nss\tLISTEN 0 128 [::1]:9000 *:*\n")
	if e != nil {
		t.Fatal(e)
	}
	if len(d.Services) != 2 || len(d.Services[0].Listeners) != 2 || *d.Services[0].PID != 42 || d.Services[1].PID != nil || d.Services[1].CPUPercent != nil {
		t.Fatalf("%+v", d)
	}
	p := model.DiscoveredService{}
	parseArgs(&p, []string{"java", "-Dauth.password=hidden1", "--token", "hidden2", "AUTH", "username", "hidden3", "-DappName=orders", "-Dserver.port=8443", "-Xmx1g", "-jar", "orders.jar"})
	if strings.Contains(p.Cmdline, "hidden") || p.JavaAppName != "orders" || p.JavaPort == nil || *p.JavaPort != 8443 || p.JavaXmx != "1g" || p.JavaJar != "orders.jar" {
		t.Fatalf("redaction or Java metadata incorrect")
	}
}
