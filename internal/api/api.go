// Package api exposes the local dashboard, scoped reads and Playground sessions.
package api

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"cluster-atlas/internal/topology"
)

const Demo = "__demo__"

type Loader func(context.Context, string, string) ([]map[string]any, []string, error)
type key struct{ cluster, ns string }
type snapshot struct {
	Nodes      []topology.Node          `json:"nodes"`
	Edges      []topology.Edge          `json:"edges"`
	Unresolved []topology.UnresolvedRef `json:"unresolved,omitempty"`
	Warnings   []string                 `json:"warnings"`
	UpdatedAt  time.Time                `json:"updatedAt"`
}
type result struct {
	body []byte
	hash [32]byte
	err  error
}
type entry struct {
	wait chan struct{}
	at   time.Time
	result
}
type App struct {
	ctx      context.Context
	contexts func() ([]string, error)
	load     Loader
	refresh  time.Duration
	mux      *http.ServeMux
	mu       sync.Mutex
	cache    map[key]*entry
	watch    Watcher
	topics   map[key]*topic
	aiClient *http.Client
	actions  map[string]*pendingCopilotAction
}

func New(ctx context.Context, ui fs.FS, contexts func() ([]string, error), load Loader, refresh time.Duration) *App {
	a := &App{ctx: ctx, contexts: contexts, load: load, refresh: refresh, mux: http.NewServeMux(), cache: make(map[key]*entry), topics: make(map[key]*topic)}
	a.aiClient = &http.Client{Timeout: 3 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	a.mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		fmt.Fprintln(w, "ok")
	})
	a.mux.HandleFunc("/api/contexts", a.list)
	a.registerMonitor()
	a.registerCommands()
	a.registerTerminal()
	a.mux.HandleFunc("GET /api/ai/providers", a.aiProviders)
	a.mux.HandleFunc("POST /api/ai/chat", a.aiChat)
	a.mux.HandleFunc("POST /api/ai/action", a.executeCopilotAction)
	a.mux.HandleFunc("POST /api/deploy", a.deploy)
	a.mux.HandleFunc("GET /api/rollout", a.rollout)
	a.mux.HandleFunc("GET /api/workload-identity", a.workloadIdentity)
	a.mux.HandleFunc("/api/snapshot", a.resources)
	a.mux.HandleFunc("/api/stream", a.stream)
	a.mux.HandleFunc("/api/", http.NotFound)
	a.mux.Handle("/", http.FileServer(http.FS(ui)))
	return a
}

// The published service is single-user. Reject cross-origin reads and DNS
// rebinding attempts even if a browser can reach the loopback port.
func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(strings.ToLower(host), "[]")
	if host != "localhost" && !net.ParseIP(host).IsLoopback() {
		denyLocalAccess(w, r, "Use localhost or a loopback IP to open Cluster Atlas")
		return
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || !strings.EqualFold(u.Host, r.Host) || (u.Scheme != "http" && u.Scheme != "https") {
			denyLocalAccess(w, r, "Cross-origin request rejected")
			return
		}
	}
	action := map[string]string{"/api/playground/command": "playground", "/api/deploy": "deploy", "/api/ai/chat": "ai", "/api/ai/action": "ai-action"}[r.URL.Path]
	if action != "" && r.Method == http.MethodPost {
		if !playgroundOrigin(r) || len(r.Header.Values("X-Atlas-Action")) != 1 || r.Header.Get("X-Atlas-Action") != action {
			fail(w, http.StatusForbidden, "Submit this action from the local dashboard.")
			return
		}
		media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if len(r.Header.Values("Content-Type")) != 1 || err != nil || media != "application/json" {
			fail(w, http.StatusUnsupportedMediaType, "Expected application/json.")
			return
		}
	} else if action != "" {
		w.Header().Set("Allow", "POST")
		fail(w, http.StatusMethodNotAllowed, "Use POST for this action.")
		return
	} else if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "Read-only service", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
	if strings.HasPrefix(r.URL.Path, "/api/") {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		// Browser GET navigations/images don't always carry Origin. Only our
		// dashboard may trigger reads on a user's behalf from a web page.
		if site := r.Header.Get("Sec-Fetch-Site"); site == "cross-site" || site == "same-site" {
			fail(w, http.StatusForbidden, "Open Cluster Atlas directly to access cluster resources.")
			return
		}
		if r.Method == http.MethodHead {
			http.Error(w, "Use GET", http.StatusMethodNotAllowed)
			return
		}
	}
	a.mux.ServeHTTP(w, r)
}

func denyLocalAccess(w http.ResponseWriter, r *http.Request, message string) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		fail(w, http.StatusForbidden, message)
	} else {
		http.Error(w, message, http.StatusForbidden)
	}
}

func respond(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, message string) {
	respond(w, status, map[string]string{"error": message})
}

func (a *App) list(w http.ResponseWriter, r *http.Request) {
	names, err := a.contexts()
	if names == nil {
		names = []string{}
	}
	sort.Strings(names)
	v := map[string]any{"demo": Demo, "contexts": names}
	if err != nil {
		v["warning"] = "Could not read kubeconfig. The demo is still available; verify the container mount and file permissions."
	}
	respond(w, 200, v)
}

var namespaceName = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`)

func scope(w http.ResponseWriter, r *http.Request) (key, bool) {
	k := key{r.URL.Query().Get("context"), r.URL.Query().Get("namespace")}
	if k.cluster == "" || len(k.cluster) > 1024 || len(k.ns) > 63 || (k.ns != "" && !namespaceName.MatchString(k.ns)) {
		fail(w, 400, "Provide a context and, optionally, a valid Kubernetes namespace.")
		return k, false
	}
	return k, true
}

func (a *App) build(ctx context.Context, k key) result {
	var objs []map[string]any
	var warnings []string
	if k.cluster == Demo {
		for _, o := range topology.Demo() {
			m, _ := o["metadata"].(map[string]any)
			if ns, _ := m["namespace"].(string); k.ns == "" || ns == "" || k.ns == ns {
				objs = append(objs, o)
			}
		}
	} else {
		var err error
		objs, warnings, err = a.load(ctx, k.cluster, k.ns)
		if err != nil {
			return result{err: err}
		}
	}
	nodes, edges, unresolved := topology.BuildWithUnresolved(objs)
	if nodes == nil {
		nodes = []topology.Node{}
	}
	if edges == nil {
		edges = []topology.Edge{}
	}
	if warnings == nil {
		warnings = []string{}
	}
	sort.Strings(warnings)
	data := snapshot{Nodes: nodes, Edges: edges, Unresolved: unresolved, Warnings: warnings}
	b, err := json.Marshal(data)
	if err != nil {
		return result{err: err}
	}
	hash := sha256.Sum256(b)
	data.UpdatedAt = time.Now().UTC()
	b, err = json.Marshal(data)
	return result{body: b, hash: hash, err: err}
}

// Coalesce windows/tabs requesting the same scope. A disconnected browser
// cannot cancel another tab's read. Entries are bounded and reads time out.
func (a *App) get(ctx context.Context, k key) result {
	a.mu.Lock()
	e := a.cache[k]
	ttl := a.refresh
	if e != nil && e.err != nil {
		ttl = 3 * time.Second
	}
	if e == nil || (!e.at.IsZero() && time.Since(e.at) >= ttl) {
		if e == nil && len(a.cache) >= 8 {
			var oldest *entry
			var drop key
			for id, v := range a.cache {
				if !v.at.IsZero() && (oldest == nil || v.at.Before(oldest.at)) {
					drop, oldest = id, v
				}
			}
			if oldest == nil {
				a.mu.Unlock()
				return result{err: errors.New("Too many active inventory reads; retry shortly.")}
			}
			delete(a.cache, drop)
		}
		e = &entry{wait: make(chan struct{})}
		a.cache[k] = e
		go func(e *entry) {
			bounded, cancel := context.WithTimeout(a.ctx, 2*time.Minute)
			defer cancel()
			v := a.build(bounded, k)
			a.mu.Lock()
			e.result, e.at = v, time.Now()
			close(e.wait)
			a.mu.Unlock()
		}(e)
	}
	a.mu.Unlock()
	select {
	case <-ctx.Done():
		return result{err: ctx.Err()}
	case <-e.wait:
		return e.result
	}
}

func (a *App) resources(w http.ResponseWriter, r *http.Request) {
	k, ok := scope(w, r)
	if !ok {
		return
	}
	v := a.get(r.Context(), k)
	if v.err != nil {
		fail(w, 502, v.err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(v.body)
}

func (a *App) stream(w http.ResponseWriter, r *http.Request) {
	k, ok := scope(w, r)
	if !ok {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		fail(w, 500, "Streaming unavailable")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	fmt.Fprint(w, "retry: 5000\n\n")
	flusher.Flush()
	var last [32]byte
	var hadError bool
	var sub *topic
	var unsubscribe func()
	defer func() {
		if unsubscribe != nil {
			unsubscribe()
		}
	}()
	for {
		change := a.changed(sub)
		v := a.get(r.Context(), k)
		if r.Context().Err() != nil {
			return
		}
		if v.err != nil {
			b, _ := json.Marshal(map[string]string{"message": v.err.Error()})
			fmt.Fprintf(w, "event: warning\ndata: %s\n\n", b)
			hadError = true
		} else if v.hash != last || hadError {
			if unsubscribe == nil {
				sub, unsubscribe = a.subscribe(k)
				change = a.changed(sub)
			}
			if _, err := fmt.Fprintf(w, "event: snapshot\ndata: %s\n\n", v.body); err != nil {
				return
			}
			last, hadError = v.hash, false
		} else {
			if _, err := fmt.Fprint(w, ": current\n\n"); err != nil {
				return
			}
		}
		flusher.Flush()
		select {
		case <-a.ctx.Done():
			return
		case <-r.Context().Done():
			return
		case <-time.After(a.refresh):
		case <-change:
		}
	}
}
