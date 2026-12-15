package store

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/google/uuid"
)

func readList[T any](file string) ([]T, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var list []T
	if err = json.Unmarshal(data, &list); err != nil {
		return nil, err
	}
	if list == nil {
		return nil, fmt.Errorf("%s: expected array", filepath.Base(file))
	}
	return list, nil
}

func (s *Store) initLists() error {
	snippetsFile := filepath.Join(s.dir, "snippets.json")
	snippets, envSnip, err := readListManaged[model.Snippet](s, snippetsFile)
	if errors.Is(err, os.ErrNotExist) {
		snippets = presets()
		if !s.formatReadOnly {
			s.mu.Lock()
			err = s.writeListFileLocked(snippetsFile, snippets)
			s.mu.Unlock()
		} else {
			err = nil
		}
	}
	if err != nil {
		return err
	}
	if s.listEnveloped == nil {
		s.listEnveloped = make(map[string]bool)
	}
	s.listEnveloped["snippets.json"] = envSnip
	s.snippets = snippets

	servicesFile := filepath.Join(s.dir, "services.json")
	services, envSvc, err := readListManaged[model.MountedService](s, servicesFile)
	if errors.Is(err, os.ErrNotExist) {
		services = []model.MountedService{}
		if !s.formatReadOnly {
			s.mu.Lock()
			err = s.writeListFileLocked(servicesFile, services)
			s.mu.Unlock()
		} else {
			err = nil
		}
	}
	if err != nil {
		return err
	}
	s.listEnveloped["services.json"] = envSvc
	s.services = services
	return nil
}

func cloneService(v model.MountedService) model.MountedService {
	v.BackendPorts = slices.Clone(v.BackendPorts)
	return v
}

func cloneSnippet(v model.Snippet) model.Snippet {
	v.Tags = slices.Clone(v.Tags)
	return v
}

func (s *Store) ListMountedServices(hostID string) ([]model.MountedService, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.MountedService, 0, len(s.services))
	for _, v := range s.services {
		if hostID != "" && v.HostID != hostID {
			continue
		}
		out = append(out, cloneService(v))
	}
	return out, nil
}

func (s *Store) ListServicesByIDs(ids []string) ([]model.MountedService, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	byID := make(map[string]model.MountedService, len(s.services))
	for _, v := range s.services {
		byID[v.ID] = v
	}
	result := make([]model.MountedService, 0, len(ids))
	for _, id := range ids {
		v, ok := byID[id]
		if !ok {
			return nil, fmt.Errorf("service %q not found", id)
		}
		result = append(result, cloneService(v))
	}
	return result, nil
}

func (s *Store) ListSnippets() ([]model.Snippet, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]model.Snippet, len(s.snippets))
	for i, v := range s.snippets {
		out[i] = cloneSnippet(v)
	}
	return out, nil
}

func (s *Store) SaveMountedService(v model.MountedService) (model.MountedService, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return v, err
	}
	if _, err := s.hostIndexLocked(v.HostID); err != nil {
		return v, err
	}
	if v.BackendPorts == nil {
		v.BackendPorts = []int{}
	} else {
		v.BackendPorts = slices.Clone(v.BackendPorts)
	}
	v.UpdatedAt = time.Now().UnixMilli()
	next := slices.Clone(s.services)
	if v.ID == "" {
		v.ID = uuid.NewString()
		v.CreatedAt = v.UpdatedAt
		next = append(next, v)
	} else {
		found := false
		for i, old := range next {
			if old.ID == v.ID {
				v.CreatedAt = old.CreatedAt
				next[i] = v
				found = true
				break
			}
		}
		if !found {
			return v, fmt.Errorf("MountedService %q not found", v.ID)
		}
	}
	if err := s.writeListFileLocked(filepath.Join(s.dir, "services.json"), next); err != nil {
		return v, err
	}
	s.services = next
	return cloneService(v), nil
}

func (s *Store) DeleteMountedService(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	idx := slices.IndexFunc(s.services, func(v model.MountedService) bool { return v.ID == id })
	if idx < 0 {
		return fmt.Errorf("MountedService %q not found", id)
	}
	next := slices.Delete(slices.Clone(s.services), idx, idx+1)
	if err := s.writeListFileLocked(filepath.Join(s.dir, "services.json"), next); err != nil {
		return err
	}
	s.services = next
	s.recordTombstoneLocked("service", id)
	return nil
}

func (s *Store) SaveSnippet(v model.Snippet) (model.Snippet, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return v, err
	}
	if v.Tags == nil {
		v.Tags = []string{}
	} else {
		v.Tags = slices.Clone(v.Tags)
	}
	v.UpdatedAt = time.Now().UnixMilli()
	next := slices.Clone(s.snippets)
	if v.ID == "" {
		v.ID = uuid.NewString()
		v.CreatedAt = v.UpdatedAt
		next = append(next, v)
	} else {
		found := false
		for i, old := range next {
			if old.ID == v.ID {
				v.CreatedAt = old.CreatedAt
				next[i] = v
				found = true
				break
			}
		}
		if !found {
			return v, fmt.Errorf("Snippet %q not found", v.ID)
		}
	}
	if err := s.writeListFileLocked(filepath.Join(s.dir, "snippets.json"), next); err != nil {
		return v, err
	}
	s.snippets = next
	return cloneSnippet(v), nil
}

func (s *Store) DeleteSnippet(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWritableLocked(); err != nil {
		return err
	}
	idx := slices.IndexFunc(s.snippets, func(v model.Snippet) bool { return v.ID == id })
	if idx < 0 {
		return fmt.Errorf("Snippet %q not found", id)
	}
	next := slices.Delete(slices.Clone(s.snippets), idx, idx+1)
	if err := s.writeListFileLocked(filepath.Join(s.dir, "snippets.json"), next); err != nil {
		return err
	}
	s.snippets = next
	s.recordTombstoneLocked("snippet", id)
	return nil
}

func (s *Store) HostConfigHash(id string) (string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var chain []model.HostConfig
	seen := map[string]bool{}
	for {
		if seen[id] {
			return "", fmt.Errorf("jump cycle at %q", id)
		}
		seen[id] = true
		i, err := s.hostIndexLocked(id)
		if err != nil {
			return "", err
		}
		h := s.vault.Hosts[i]
		cloneHostSlices(&h)
		if err := seal(&h, crypto.UnprotectString); err != nil {
			return "", err
		}
		chain = append(chain, h)
		if !h.Jump.Enabled {
			break
		}
		id = h.Jump.HostID
	}
	return ChainHash(chain)
}

// ChainHash binds authorization to the actual ordered route used by the SSH handshake.
func ChainHash(chain []model.HostConfig) (string, error) {
	type endpoint struct {
		Host  string
		Port  int
		Auth  model.AuthConfig
		Jump  model.JumpConfig
		Proxy model.ProxyConfig
	}
	hash := sha256.New()
	enc := json.NewEncoder(hash)
	for _, h := range chain {
		if h.Auth.AuthOrder == nil {
			h.Auth.AuthOrder = []string{}
		}
		if err := enc.Encode(endpoint{h.Host, h.Port, h.Auth, h.Jump, h.Proxy}); err != nil {
			return "", err
		}
	}
	return fmt.Sprintf("%x", hash.Sum(nil)), nil
}

func presets() []model.Snippet {
	now := time.Now().UnixMilli()
	list := make([]model.Snippet, 0, 12)
	add := func(name, body, tag string, pinned, dangerous bool) {
		list = append(list, model.Snippet{
			ID:        uuid.NewString(),
			Name:      name,
			Body:      body,
			Shell:     "linux",
			Tags:      []string{tag},
			Pinned:    pinned,
			Dangerous: dangerous,
			CreatedAt: now,
			UpdatedAt: now,
		})
	}
	add("查看监听端口", "ss -tlpn", "网络", true, false)
	add("查看系统负载与进程", "top -bn1 | head -n 20", "系统", true, false)
	add("查看磁盘空间占用", "df -hT", "磁盘", true, false)
	add("查看内存与交换分区", "free -h", "内存", true, false)
	add("查找当前目录大文件", "du -h --max-depth=1 | sort -hr | head -n 20", "磁盘", false, false)
	add("排查日志错误关键词", "grep -Ein 'error|exception|fatal' {{日志路径:/var/log/messages}} | tail -n {{行数:100}}", "日志", false, false)
	add("查看进程内存占用排行", "ps aux --sort=-%mem | head -n 15", "进程", false, false)
	add("查看系统服务状态", "systemctl status {{服务名:nginx}} --no-pager", "服务", false, false)
	add("查看实时连接状态统计", "ss -s", "网络", false, false)
	add("查看运行中的容器", "docker ps --format 'table {{.Names}}\\t{{.Status}}\\t{{.Ports}}'", "容器", false, false)
	add("检查并重载 Nginx 配置", "nginx -t && systemctl reload nginx", "Nginx", false, true)
	add("清理系统页面缓存", "sync && echo 3 > /proc/sys/vm/drop_caches", "系统", false, true)
	return list
}
