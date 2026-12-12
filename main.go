package main

import (
	"context"
	"embed"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"cluster-atlas/internal/api"
	"cluster-atlas/internal/changes"
	"cluster-atlas/internal/cluster"
)

//go:embed web/dist
var assets embed.FS

func main() {
	addr := os.Getenv("ATLAS_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	refresh := 30 * time.Second
	if value := os.Getenv("ATLAS_REFRESH_INTERVAL"); value != "" {
		d, err := time.ParseDuration(value)
		if err != nil || d < 5*time.Second || d > time.Hour {
			log.Fatal("ATLAS_REFRESH_INTERVAL must be a duration between 5s and 1h")
		}
		refresh = d
	}
	ui, err := fs.Sub(assets, "web/dist")
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	app := api.New(ctx, ui, cluster.Contexts, cluster.Snapshot, refresh).WithWatcher(changes.Watch)
	server := &http.Server{Addr: addr, Handler: app, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 90 * time.Second}
	go func() {
		<-ctx.Done()
		deadline, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(deadline)
	}()
	fmt.Printf("Cluster Atlas listening on %s (local dashboard; refresh %s)\n", addr, refresh)
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
