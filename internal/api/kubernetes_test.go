package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"cluster-atlas/internal/api"
	"cluster-atlas/internal/changes"
	"cluster-atlas/internal/cluster"
	"cluster-atlas/internal/topology"
)

// Exercise the real kubeconfig -> HTTP discovery -> projection -> graph -> API
// path without requiring Kubernetes, using a local ephemeral API server.
func TestKubernetesToBrowserContract(t *testing.T) {
	kube := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != "GET" {
			t.Errorf("unexpected Kubernetes write: %s", r.Method)
			w.WriteHeader(405)
			return
		}
		if r.URL.Query().Get("watch") == "true" {
			fmt.Fprintln(w, `{"type":"MODIFIED","object":{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadata","metadata":{"name":"api","namespace":"shop","resourceVersion":"2"}}}`)
			return
		}
		switch r.URL.Path {
		case "/api":
			fmt.Fprint(w, `{"versions":["v1"]}`)
		case "/apis":
			fmt.Fprint(w, `{"groups":[]}`)
		case "/api/v1":
			fmt.Fprint(w, `{"groupVersion":"v1","resources":[{"name":"services","namespaced":true,"kind":"Service","verbs":["list"]},{"name":"pods","namespaced":true,"kind":"Pod","verbs":["list"]},{"name":"secrets","namespaced":true,"kind":"Secret","verbs":["list"]},{"name":"componentstatuses","kind":"ComponentStatus","verbs":["list"]},{"name":"configmaps","namespaced":true,"kind":"ConfigMap","verbs":["list"]}]}`)
		case "/api/v1/componentstatuses":
			fmt.Fprint(w, `{"kind":"ComponentStatusList","apiVersion":"v1","items":[{"metadata":{"name":"scheduler"},"conditions":[{"type":"Healthy","status":"True"}]},{"metadata":{"name":"controller-manager"},"conditions":[{"type":"Healthy","status":"True"}]}]}`)
		case "/api/v1/namespaces/shop/configmaps":
			fmt.Fprint(w, `{"kind":"PartialObjectMetadataList","apiVersion":"meta.k8s.io/v1","items":null}`)
		case "/api/v1/namespaces/shop/services":
			fmt.Fprint(w, `{"kind":"ServiceList","apiVersion":"v1","items":[{"metadata":{"uid":"s1","name":"api","namespace":"shop"},"spec":{"selector":{"app":"api"}}}]}`)
		case "/api/v1/namespaces/shop/pods":
			fmt.Fprint(w, `{"kind":"PodList","apiVersion":"v1","items":[{"metadata":{"uid":"p1","name":"api-0","namespace":"shop","labels":{"app":"api"}},"status":{"phase":"Running"}}]}`)
		case "/api/v1/namespaces/shop/secrets":
			if !strings.Contains(r.Header.Get("Accept"), "PartialObjectMetadataList") {
				t.Error("requested a full Secret")
			}
			fmt.Fprint(w, `{"kind":"PartialObjectMetadataList","apiVersion":"meta.k8s.io/v1","items":[{"metadata":{"uid":"k1","name":"api-key","namespace":"shop","annotations":{"private":"must-not-reach-browser"}}}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer kube.Close()
	dir := t.TempDir()
	cfg := filepath.Join(dir, "shop.kubeconfig")
	if err := os.WriteFile(cfg, []byte(fmt.Sprintf(`apiVersion: v1
kind: Config
clusters: [{name: lab, cluster: {server: "%s"}}]
contexts: [{name: local-fixture, context: {cluster: lab, user: test, namespace: shop}}]
current-context: local-fixture
users: [{name: test, user: {}}]
`, kube.URL)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", filepath.Join(dir, "absent"))
	t.Setenv("ATLAS_KUBECONFIG_DIR", dir)
	t.Setenv("ATLAS_HOST_LOOPBACK", "0")
	a := api.New(context.Background(), fstest.MapFS{}, cluster.Contexts, cluster.Snapshot, time.Minute)
	w := httptest.NewRecorder()
	a.ServeHTTP(w, httptest.NewRequest("GET", "http://localhost/api/contexts", nil))
	if strings.TrimSpace(w.Body.String()) != `{"contexts":["local-fixture"],"demo":"__demo__"}` {
		t.Fatal("expected only the context name and demo selector")
	}
	w = httptest.NewRecorder()
	a.ServeHTTP(w, httptest.NewRequest("GET", "http://localhost/api/snapshot?context="+url.QueryEscape("local-fixture")+"&namespace=shop", nil))
	var snap struct {
		Nodes    []topology.Node
		Edges    []topology.Edge
		Warnings []string
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &snap) != nil || len(snap.Nodes) != 5 || len(snap.Edges) != 1 || len(snap.Warnings) != 0 || strings.Contains(w.Body.String(), "must-not-reach-browser") {
		t.Fatalf("invalid graph: %d %s", w.Code, w.Body.String())
	}
	if snap.Edges[0].Evidence == "" {
		t.Fatal("missing edge evidence")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	event := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		changes.Watch(ctx, "local-fixture", "shop", func() {
			select {
			case event <- struct{}{}:
			default:
			}
		})
	}()
	select {
	case <-event:
		cancel()
	case <-ctx.Done():
		t.Error("metadata watch did not deliver a refresh hint")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("watch did not stop on cancellation")
	}
}
