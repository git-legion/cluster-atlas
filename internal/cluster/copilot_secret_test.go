package cluster

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestCopilotSecretUsesMetadataOnlyNegotiation(t *testing.T) {
	const identity = `{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadata","metadata":{"name":"s","namespace":"shop","uid":"secret-uid","resourceVersion":"42"}}`
	var partial atomic.Bool
	var writes atomic.Int32
	kube := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1" && r.Method == "GET" {
			fmt.Fprint(w, `{"groupVersion":"v1","resources":[{"name":"secrets","kind":"Secret","namespaced":true,"verbs":["get","list","patch"]}]}`)
			return
		}
		if r.URL.Path != "/api/v1/namespaces/shop/secrets/s" ||
			r.Header.Get("Accept") != "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1" {
			t.Errorf("unexpected path or generic JSON fallback for Secret: %s %s", r.URL, r.Header.Get("Accept"))
		}
		if r.Method == "PATCH" {
			writes.Add(1)
		} else if r.Method != "GET" {
			t.Errorf("unexpected method %s", r.Method)
		}
		if partial.Load() {
			fmt.Fprint(w, identity)
		} else {
			fmt.Fprint(w, `{"kind":"Secret","apiVersion":"v1","data":{"key":"private-canary"},"metadata":{"name":"s","namespace":"shop","uid":"secret-uid","resourceVersion":"42"}}`)
		}
	}))
	defer kube.Close()
	kubeconfig(t, kube.URL)
	raw := json.RawMessage(`{"operation":"patch","apiVersion":"v1","kind":"Secret","name":"s","namespace":"shop","patch":{"metadata":{"labels":{"environment":"test"}}}}`)
	prepare := func() (*CopilotChange, error) {
		return PrepareCopilotChange(context.Background(), "a-context", "shop", raw)
	}
	if _, err := prepare(); err == nil || strings.Contains(err.Error(), "private-canary") || writes.Load() != 0 {
		t.Fatal("accepted a full Secret or disclosed private data")
	}
	partial.Store(true)
	c, err := prepare()
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Execute(context.Background()); err != nil || writes.Load() != 1 {
		t.Fatalf("metadata-only patch: %v", err)
	}
}
