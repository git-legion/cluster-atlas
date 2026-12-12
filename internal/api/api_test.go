package api

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"
)

func app(t *testing.T, load Loader) *App {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return New(ctx, fstest.MapFS{"index.html": {Data: []byte("ui")}}, func() ([]string, error) {
		return []string{"test"}, nil
	}, load, time.Minute)
}

func request(a *App, method, path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	a.ServeHTTP(w, httptest.NewRequest(method, "http://localhost"+path, nil))
	return w
}

func TestDemoScopeAndHTTP(t *testing.T) {
	a := app(t, func(context.Context, string, string) ([]map[string]any, []string, error) {
		t.Error("demo accessed the cluster")
		return nil, nil, nil
	})
	for _, path := range []string{"/", "/healthz", "/api/contexts"} {
		if got := request(a, "GET", path).Code; got != 200 {
			t.Fatalf("%s: %d", path, got)
		}
	}
	w := request(a, "GET", "/api/snapshot?context=__demo__")
	var full snapshot
	if err := json.Unmarshal(w.Body.Bytes(), &full); err != nil || len(full.Nodes) == 0 || len(full.Edges) == 0 {
		t.Fatalf("invalid demo: %v, %d nodes, %d edges", err, len(full.Nodes), len(full.Edges))
	}
	w = request(a, "GET", "/api/snapshot?context=__demo__&namespace=scope-with-no-demo-pods")
	var scoped snapshot
	if err := json.Unmarshal(w.Body.Bytes(), &scoped); err != nil {
		t.Fatal(err)
	}
	for _, n := range scoped.Nodes {
		if n.Namespace != "" {
			t.Fatal("scope leaked", n.Name)
		}
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("resource data is cacheable")
	}
	for _, q := range []string{"/api/snapshot", "/api/snapshot?context=test&namespace=invalid%2Fname"} {
		if got := request(a, "GET", q).Code; got != 400 {
			t.Fatalf("%s: %d", q, got)
		}
	}
	if got := request(a, "POST", "/api/snapshot").Code; got != 405 {
		t.Fatal("write allowed")
	}
	for _, hostile := range []string{"host", "origin", "cross-site", "same-site"} {
		r := httptest.NewRequest("GET", "http://127.0.0.1:8080/api/contexts", nil)
		if hostile == "host" {
			r.Host = "another.example:8080"
		} else if hostile == "origin" {
			r.Header.Set("Origin", "https://another.example")
		} else {
			r.Header.Set("Sec-Fetch-Site", hostile)
		}
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatal("accepted hostile " + hostile)
		}
	}
}

func TestSimultaneousSnapshotRequestsCoalesce(t *testing.T) {
	var calls atomic.Int32
	release := make(chan struct{})
	a := app(t, func(ctx context.Context, name, ns string) ([]map[string]any, []string, error) {
		calls.Add(1)
		if name != "test" || ns != "shop" {
			t.Errorf("wrong scope %s/%s", name, ns)
		}
		<-release
		return nil, []string{"secrets: forbidden"}, nil
	})
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := request(a, "GET", "/api/snapshot?context=test&namespace=shop")
			if w.Code != 200 || !strings.Contains(w.Body.String(), "secrets: forbidden") || !strings.Contains(w.Body.String(), `"nodes":[]`) {
				t.Errorf("bad response: %s", w.Body.String())
			}
		}()
	}
	close(release)
	wg.Wait()
	if calls.Load() != 1 {
		t.Errorf("performed %d reads", calls.Load())
	}
}

func TestScopeIsolationAndFailure(t *testing.T) {
	a := app(t, func(_ context.Context, name, _ string) ([]map[string]any, []string, error) {
		if name == "blocked" {
			return nil, nil, errors.New("access denied")
		}
		return nil, nil, nil
	})
	if got := request(a, "GET", "/api/snapshot?context=test").Code; got != 200 {
		t.Fatal(got)
	}
	w := request(a, "GET", "/api/snapshot?context=blocked")
	if w.Code != 502 || !strings.Contains(w.Body.String(), "access denied") {
		t.Fatalf("%d: %s", w.Code, w.Body.String())
	}
}

func TestStreamStartsWithSnapshot(t *testing.T) {
	a := app(t, nil)
	s := httptest.NewServer(a)
	defer s.Close()
	client := &http.Client{Timeout: 3 * time.Second}
	r, err := client.Get(s.URL + "/api/stream?context=__demo__")
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	if r.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatal(r.Header)
	}
	scan := bufio.NewScanner(r.Body)
	scan.Buffer(make([]byte, 4096), 4<<20)
	for scan.Scan() {
		if strings.HasPrefix(scan.Text(), "data: ") {
			var snap snapshot
			if err := json.Unmarshal([]byte(strings.TrimPrefix(scan.Text(), "data: ")), &snap); err != nil || len(snap.Nodes) == 0 {
				t.Fatal("bad snapshot", err)
			}
			return
		}
	}
	t.Fatal("no snapshot", scan.Err())
}
