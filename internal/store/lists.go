package store

import (
	"arcssh/internal/crypto"
	"arcssh/internal/model"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"os"
	"path/filepath"
	"slices"
	"time"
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
	file := filepath.Join(s.dir, "snippets.json")
	_, err := readList[model.Snippet](file)
	if errors.Is(err, os.ErrNotExist) {
		err = writeJSON(file, presets())
	}
	if err != nil {
		return err
	}
	file = filepath.Join(s.dir, "services.json")
	_, err = readList[model.MountedService](file)
	if errors.Is(err, os.ErrNotExist) {
		return writeJSON(file, []model.MountedService{})
	}
	return err
}
func mutateList[T any](s *Store, file string, change func([]T) ([]T, error)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lock == nil {
		return os.ErrClosed
	}
	file = filepath.Join(s.dir, file)
	list, err := readList[T](file)
	if err != nil {
		return err
	}
	list, err = change(list)
	if err != nil {
		return err
	}
	return writeJSON(file, list)
}
func (s *Store) ListMountedServices(hostID string) ([]model.MountedService, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	all, err := readList[model.MountedService](filepath.Join(s.dir, "services.json"))
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(all, func(v model.MountedService) bool { return hostID != "" && v.HostID != hostID }), nil
}
func (s *Store) ListServicesByIDs(ids []string) ([]model.MountedService, error) {
	list, err := s.ListMountedServices("")
	if err != nil {
		return nil, err
	}
	byID := map[string]model.MountedService{}
	for _, v := range list {
		byID[v.ID] = v
	}
	result := make([]model.MountedService, 0, len(ids))
	for _, id := range ids {
		v, ok := byID[id]
		if !ok {
			return nil, fmt.Errorf("service %q not found", id)
		}
		result = append(result, v)
	}
	return result, nil
}
func (s *Store) ListSnippets() ([]model.Snippet, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return readList[model.Snippet](filepath.Join(s.dir, "snippets.json"))
}
func (s *Store) SaveMountedService(v model.MountedService) (model.MountedService, error) {
	err := mutateList(s, "services.json", func(list []model.MountedService) ([]model.MountedService, error) {
		if _, err := hostIndex(s.vault.Hosts, v.HostID); err != nil {
			return nil, err
		}
		if v.BackendPorts == nil {
			v.BackendPorts = []int{}
		}
		v.UpdatedAt = time.Now().UnixMilli()
		if v.ID == "" {
			v.ID = uuid.NewString()
			v.CreatedAt = v.UpdatedAt
			return append(list, v), nil
		}
		for i, old := range list {
			if old.ID == v.ID {
				v.CreatedAt = old.CreatedAt
				list[i] = v
				return list, nil
			}
		}
		return nil, fmt.Errorf("MountedService %q not found", v.ID)
	})
	return v, err
}
func (s *Store) DeleteMountedService(id string) error {
	return mutateList(s, "services.json", func(list []model.MountedService) ([]model.MountedService, error) {
		for i, v := range list {
			if v.ID == id {
				return slices.Delete(list, i, i+1), nil
			}
		}
		return nil, fmt.Errorf("MountedService %q not found", id)
	})
}
func (s *Store) SaveSnippet(v model.Snippet) (model.Snippet, error) {
	err := mutateList(s, "snippets.json", func(list []model.Snippet) ([]model.Snippet, error) {
		if v.Tags == nil {
			v.Tags = []string{}
		}
		v.UpdatedAt = time.Now().UnixMilli()
		if v.ID == "" {
			v.ID = uuid.NewString()
			v.CreatedAt = v.UpdatedAt
			return append(list, v), nil
		}
		for i, old := range list {
			if old.ID == v.ID {
				v.CreatedAt = old.CreatedAt
				list[i] = v
				return list, nil
			}
		}
		return nil, fmt.Errorf("Snippet %q not found", v.ID)
	})
	return v, err
}
func (s *Store) DeleteSnippet(id string) error {
	return mutateList(s, "snippets.json", func(list []model.Snippet) ([]model.Snippet, error) {
		for i, v := range list {
			if v.ID == id {
				return slices.Delete(list, i, i+1), nil
			}
		}
		return nil, fmt.Errorf("Snippet %q not found", id)
	})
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
		i, err := hostIndex(s.vault.Hosts, id)
		if err != nil {
			return "", err
		}
		h := s.vault.Hosts[i]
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
	list := []model.Snippet{}
	add := func(name, body, shell, tag string) {
		list = append(list, model.Snippet{ID: uuid.NewString(), Name: name, Body: body, Shell: shell, Tags: []string{tag}, CreatedAt: now, UpdatedAt: now})
	}
	add("JVM heap and port options", "ps -C java -o pid,comm,args | grep -E -- '-Xmx|-Dserver.port'", "linux", "Java")
	add("Listening sockets", "ss -tlpn", "linux", "Network")
	add("Nacos log tail", "tail -n 100 logs/nacos.log", "linux", "Nacos")
	add("Spring Boot errors", "grep -Ein 'error|exception' logs/*.log | tail -n 50", "linux", "Spring Boot")
	add("DM8 processes", "ps -C dmserver -o pid,comm,rss,etime", "linux", "DM8")
	add("Redis availability", "redis-cli PING", "linux", "Redis")
	add("Nginx status", "systemctl status nginx --no-pager", "linux", "Nginx")
	add("Disk usage", "df -h", "linux", "Disk")
	add("E: application logs", "Get-ChildItem -LiteralPath E:\\ -Filter *.log -File -Recurse | Select-Object FullName,Length,LastWriteTime", "powershell", "Logs")
	add("E: Java processes", "Get-CimInstance Win32_Process -Filter \"Name = 'java.exe'\" | Where-Object { $_.ExecutablePath -like 'E:\\*' } | Select-Object ProcessId,ExecutablePath,WorkingSetSize", "powershell", "Java")
	add("E: free space", "Get-Volume -DriveLetter E | Select-Object DriveLetter,Size,SizeRemaining", "powershell", "Disk")
	return list
}
