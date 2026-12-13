package main

import (
	"arcssh/internal/app"
	"arcssh/internal/demo"
	"arcssh/internal/model"
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"time"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:18765", "loopback HTTP listening address")
	data := flag.String("data-dir", "", "parent directory for temporary demo data")
	demoMode := flag.Bool("demo-sshd", false, "start and seed a loopback demo SSH server")
	flag.Parse()
	if err := run(*addr, *data, *demoMode); err != nil {
		log.Fatal(err)
	}
}

func run(addr, dataDir string, demoMode bool) (result error) {
	if !demoMode {
		return errors.New("--demo-sshd is required")
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil || !isLoopbackHost(host) {
		return errors.New("--addr must be a loopback host and port")
	}
	if host == "localhost" {
		addr = net.JoinHostPort("127.0.0.1", port)
	}
	listen, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	defer listen.Close()
	// Treat --data-dir as a parent so the bridge only ever opens its fresh demo vault.
	if dataDir != "" {
		if err := os.MkdirAll(dataDir, 0700); err != nil {
			return err
		}
	}
	temp, err := os.MkdirTemp(dataDir, "arcssh-demo-*")
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, os.RemoveAll(temp)) }()
	root := filepath.Join(temp, "root")
	if err := os.Mkdir(root, 0700); err != nil {
		return err
	}
	fixture, err := demo.Start(root)
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, fixture.Close()) }()
	dataDir = filepath.Join(temp, "data")
	events := newEventStream()
	defer events.close()
	backend, err := app.New(dataDir, events, app.Dialogs{})
	if err != nil {
		return err
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		result = errors.Join(result, app.Shutdown(ctx, backend))
	}()
	if err := seed(backend, fixture); err != nil {
		return err
	}
	handler := newBridge(backend, events, os.DirFS("frontend/dist"), strconv.Itoa(listen.Addr().(*net.TCPAddr).Port))
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		err := server.Serve(listen)
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
		done <- err
	}()
	fmt.Printf("ArcSSH devserver: http://%s\n", listen.Addr())
	fmt.Printf("ArcSSH demo SSH port: %d\n", fixture.Port)
	fmt.Printf("Demo SSH health URL: http://127.0.0.1:%d/actuator/health\n", fixture.HealthPort())
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		events.close()
		closeErr := server.Close()
		return errors.Join(closeErr, <-done)
	}
}

func seed(a *app.App, s *demo.Server) error {
	saved, err := a.ListHosts()
	if err != nil {
		return err
	}
	group := func(name string, order int) (string, error) {
		for _, g := range saved.Groups {
			if g.Name == name {
				return g.ID, nil
			}
		}
		g, err := a.SaveGroup(model.Group{Name: name, SortOrder: order})
		return g.ID, err
	}
	prod, err := group("生产集群", 0)
	if err != nil {
		return err
	}
	sandbox, err := group("演练环境", 1)
	if err != nil {
		return err
	}
	gateway := s.Host("核心网关-01", prod)
	gateway.Note, gateway.Favorite, gateway.Color = "生产环境 · Rocky Linux 9", true, "red"
	configNode := s.Host("配置节点-01", prod)
	configNode.Note, configNode.Color = "配置中心", "blue"
	localDemo := s.Host("本地演示环境", sandbox)
	localDemo.Note, localDemo.Color = "通用运维演示", "green"
	offline := s.Host("停机验证", sandbox)
	offline.Port = 1
	offline.Note, offline.Color = "用于验证离线状态", "orange"
	for _, host := range []model.HostConfig{gateway, configNode, localDemo, offline} {
		if _, err := a.SaveHost(host); err != nil {
			return err
		}
	}
	return nil
}
