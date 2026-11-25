package service

import (
	"arcssh/internal/model"
	_ "embed"
	"encoding/base64"
	"fmt"
	"math"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed inspect.sh
var Command string

type sample struct {
	start, ticks int64
	at           float64
}
type Collector struct {
	mu   sync.Mutex
	prev map[string]map[int]sample
}

var pidRE = regexp.MustCompile(`pid=([0-9]+)`)
var dockerPort = regexp.MustCompile(`:(\d+)->`)

func ptr[T any](v T) *T { return &v }
func number(s string) *int {
	v, e := strconv.Atoi(s)
	if e != nil {
		return nil
	}
	return &v
}
func decoded(s string) (string, error) {
	b, e := base64.StdEncoding.DecodeString(s)
	return string(b), e
}
func classify(name, exe string, args []string) string {
	bin := strings.ToLower(path.Base(exe))
	if bin == "." {
		bin = strings.ToLower(name)
	}
	switch bin {
	case "java":
		text := strings.ToLower(strings.Join(args, " "))
		for _, kind := range []string{"kkfileview", "nacos"} {
			if strings.Contains(text, kind) {
				return kind
			}
		}
		return "java"
	case "redis-server":
		return "redis"
	case "dmserver":
		return "dameng"
	case "mysqld", "mariadbd":
		return "mysql"
	case "postgres", "postmaster":
		return "postgres"
	case "docker-proxy", "dockerd":
		return "docker"
	case "nginx", "node", "go", "meilisearch":
		return bin
	}
	if strings.HasPrefix(bin, "python") {
		return "python"
	}
	return "other"
}

var secretKey = regexp.MustCompile(`(?i)(password|passwd|token|secret|api[-_.]?key|^auth$)`)

func parseArgs(p *model.DiscoveredService, args []string) {
	clean := slices.Clone(args)
	for i := 0; i < len(args); i++ {
		a := args[i]
		key, val, eq := strings.Cut(a, "=")
		if (eq || strings.HasPrefix(key, "-") || strings.EqualFold(key, "AUTH")) && secretKey.MatchString(strings.TrimLeft(key, "-")) {
			if eq {
				clean[i] = key + "=[redacted]"
			} else if i+1 < len(args) {
				i++
				clean[i] = "[redacted]"
				if strings.EqualFold(key, "AUTH") && i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
					i++
					clean[i] = "[redacted]"
				}
			}
			continue
		}
		switch {
		case key == "-DappName" && eq:
			p.JavaAppName = val
		case key == "-Dserver.port" && eq:
			p.JavaPort = number(val)
		case a == "-jar" && i+1 < len(args):
			p.JavaJar = args[i+1]
		case strings.HasPrefix(a, "-Xmx"):
			p.JavaXmx = strings.TrimPrefix(a, "-Xmx")
		}
	}
	p.Cmdline = strings.Join(clean, " ")
}
func listener(row, kind string) (model.ServiceListener, []int, error) {
	f := strings.Fields(row)
	if len(f) < 4 {
		return model.ServiceListener{}, nil, fmt.Errorf("incomplete %s listener", kind)
	}
	at := strings.LastIndexByte(f[3], ':')
	if at < 0 {
		return model.ServiceListener{}, nil, fmt.Errorf("invalid listener address %q", f[3])
	}
	n := number(f[3][at+1:])
	if n == nil {
		return model.ServiceListener{}, nil, fmt.Errorf("invalid listener port %q", f[3])
	}
	var ids []int
	if kind == "ss" {
		for _, m := range pidRE.FindAllStringSubmatch(row, -1) {
			if id := number(m[1]); id != nil && !slices.Contains(ids, *id) {
				ids = append(ids, *id)
			}
		}
	} else if len(f) > 6 {
		v, _, _ := strings.Cut(f[6], "/")
		if id := number(v); id != nil {
			ids = append(ids, *id)
		}
	}
	return model.ServiceListener{Addr: strings.Trim(f[3][:at], "[]"), Port: *n}, ids, nil
}
func (c *Collector) Parse(host, name, data string) (model.ServiceDiscovery, error) {
	res := model.ServiceDiscovery{HostID: host, HostName: name, ObservedAt: time.Now().UnixMilli(), Warnings: []string{}, Services: []model.DiscoveredService{}}
	indices := map[int]int{}
	next := map[int]sample{}
	containers := map[int]string{}
	var hz, up, mem float64
	seenSys := false
	for _, line := range strings.Split(strings.TrimSuffix(data, "\n"), "\n") {
		f := strings.Split(line, "\t")
		switch f[0] {
		case "sys":
			if len(f) != 4 {
				return res, fmt.Errorf("invalid system sample")
			}
			for i, dest := range []*float64{&hz, &up, &mem} {
				if f[i+1] == "" {
					continue
				}
				n, err := strconv.ParseFloat(f[i+1], 64)
				if err != nil || math.IsNaN(n) || math.IsInf(n, 0) || n < 0 {
					return res, fmt.Errorf("invalid system counter %q", f[i+1])
				}
				*dest = n
			}
			seenSys = true
		case "ss", "netstat":
			row := strings.TrimPrefix(line, f[0]+"\t")
			if row == "" || (f[0] == "netstat" && !strings.HasPrefix(row, "tcp")) {
				continue
			}
			l, ids, err := listener(row, f[0])
			if err != nil {
				return res, err
			}
			if len(ids) == 0 {
				res.Services = append(res.Services, model.DiscoveredService{Name: "unknown", AppType: "other", Listeners: []model.ServiceListener{l}})
				continue
			}
			for _, id := range ids {
				i, ok := indices[id]
				if !ok {
					i = len(res.Services)
					indices[id] = i
					res.Services = append(res.Services, model.DiscoveredService{PID: ptr(id), AppType: "other"})
				}
				p := &res.Services[i]
				if !slices.Contains(p.Listeners, l) {
					p.Listeners = append(p.Listeners, l)
				}
			}
		case "proc":
			if len(f) != 9 {
				return res, fmt.Errorf("invalid process record")
			}
			id := number(f[1])
			if id == nil {
				return res, fmt.Errorf("invalid PID")
			}
			i, ok := indices[*id]
			if !ok {
				continue
			}
			p := &res.Services[i]
			for _, j := range []int{2, 3, 4, 5, 7, 8} {
				v, err := decoded(f[j])
				if err != nil {
					return res, err
				}
				f[j] = strings.TrimSuffix(v, "\n")
			}
			if f[3] != "" {
				p.WorkDir = ptr(f[3])
			}
			if f[4] != "" {
				p.ExecPath = ptr(f[4])
			}
			p.User = strings.TrimSpace(f[7])
			p.Name = f[8]
			args := strings.Split(strings.TrimSuffix(f[2], "\x00"), "\x00")
			parseArgs(p, args)
			p.AppType = classify(p.Name, f[4], args)
			if p.JavaAppName != "" {
				p.Name = p.JavaAppName
			}
			if rss := number(f[6]); rss != nil {
				p.MemBytes = ptr(int64(*rss) * 1024)
				if mem > 0 {
					p.MemPercent = ptr(float64(*rss) * 100 / mem)
				}
			}
			if end := strings.LastIndex(f[5], ") "); end >= 0 && hz > 0 && up > 0 {
				stat := strings.Fields(f[5][end+2:])
				if len(stat) >= 20 {
					u, s, start := number(stat[11]), number(stat[12]), number(stat[19])
					if u != nil && s != nil && start != nil {
						next[*id] = sample{int64(*start), int64(*u + *s), up}
						p.UptimeSeconds = ptr(max(0, up-float64(*start)/hz))
					}
				}
			}
		case "gobin":
			if len(f) != 2 {
				return res, fmt.Errorf("invalid Go executable record")
			}
			id, err := strconv.Atoi(f[1])
			if err != nil {
				return res, err
			}
			if i, ok := indices[id]; ok && res.Services[i].AppType == "other" {
				res.Services[i].AppType = "go"
			}
		case "docker":
			if len(f) >= 3 {
				for _, m := range dockerPort.FindAllStringSubmatch(f[2], -1) {
					if n := number(m[1]); n != nil {
						containers[*n] = f[1]
					}
				}
			}
		}
	}
	if !seenSys {
		return res, fmt.Errorf("missing service inspection output")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.prev == nil {
		c.prev = map[string]map[int]sample{}
	}
	for i := range res.Services {
		p := &res.Services[i]
		if p.PID == nil {
			if !slices.Contains(res.Warnings, "listener PID unavailable") {
				res.Warnings = append(res.Warnings, "listener PID unavailable")
			}
			continue
		}
		cur, ok := next[*p.PID]
		old, exists := c.prev[host][*p.PID]
		if ok && exists && old.start == cur.start && cur.at > old.at && cur.ticks >= old.ticks {
			p.CPUPercent = ptr(float64(cur.ticks-old.ticks) * 100 / (hz * (cur.at - old.at)))
		}
		if p.AppType == "docker" {
			for _, l := range p.Listeners {
				if name := containers[l.Port]; name != "" {
					p.Name = name
					break
				}
			}
		}
	}
	c.prev[host] = next
	return res, nil
}
