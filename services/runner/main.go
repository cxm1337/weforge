package main

import (
	"context"
	"crypto/rand"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func configuredRunner() (*runner, error) {
	r := &runner{token: os.Getenv("RUNNER_TOKEN"), dir: os.Getenv("RUNNER_DATA_DIR")}
	if r.token == "" {
		return r, nil
	}
	if r.dir == "" {
		dir, err := os.UserConfigDir()
		if err != nil {
			return nil, err
		}
		r.dir = filepath.Join(dir, "weforge", "runner")
	}
	if err := os.MkdirAll(r.dir, 0700); err != nil {
		return nil, err
	}
	name := filepath.Join(r.dir, "owner")
	owner, err := os.ReadFile(name)
	if os.IsNotExist(err) {
		owner = []byte(rand.Text())
		err = os.WriteFile(name, owner, 0600)
	}
	if err != nil {
		return nil, err
	}
	if len(owner) < 16 {
		return nil, invalid
	}
	r.engine = localDocker(string(owner))
	return r, nil
}

func main() {
	port := os.Getenv("RUNNER_PORT")
	if port == "" {
		port = "3002"
	}

	listener, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", port))
	if err != nil {
		log.Fatal(err)
	}
	r, err := configuredRunner()
	if err != nil {
		log.Fatal(err)
	}
	if r.token != "" {
		go r.reconcile(context.Background())
	}

	server := &http.Server{
		Handler:           r.handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	log.Printf("Runner listening at http://%s", listener.Addr())
	log.Fatal(server.Serve(listener))
}
