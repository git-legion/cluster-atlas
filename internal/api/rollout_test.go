package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestRolloutHandlerContract(t *testing.T) {
	var calls atomic.Int32
	kube := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != "GET" {
			t.Error("non-GET rollout request", r.Method)
		}
		switch r.URL.Path {
		case "/api/v1/namespaces/shop/pods/cart":
			fmt.Fprint(w, `{"apiVersion":"v1","kind":"Pod","metadata":{"uid":"p","name":"cart","namespace":"shop"},"status":{"phase":"Pending"}}`)
		case "/api/v1/namespaces/shop/events":
			fmt.Fprint(w, `{"kind":"EventList","apiVersion":"v1","items":[]}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer kube.Close()
	testKubeconfig(t, kube.URL, "")
	a := app(t, nil)
	const query = "/api/rollout?context=test&namespace=shop&kind=Pod&name=cart&uid=p"
	read := func(path string) *httptest.ResponseRecorder {
		return request(a, "GET", path)
	}
	w := read(query)
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/json" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(w.Code, w.Body)
	}
	var result map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	keys := []string{"uid", "kind", "name", "namespace", "observedAt", "desired", "ready", "phase", "replicaSets", "pods", "events", "warnings"}
	if len(result) != len(keys) {
		t.Fatal("wire shape changed", result)
	}
	for _, k := range keys {
		if result[k] == nil {
			t.Fatalf("null or missing %s: %v", k, result)
		}
	}
	for _, k := range []string{"events", "warnings", "replicaSets"} {
		if arr, ok := result[k].([]any); !ok || len(arr) != 0 {
			t.Fatalf("expected [] for %s", k)
		}
	}
	pod := result["pods"].([]any)[0].(map[string]any)
	running, ok := pod["runningContainers"].([]any)
	if len(pod) != 9 || !ok || len(running) != 0 || pod["uid"] != "p" || pod["name"] != "cart" || pod["ownerUID"] != "" || pod["nodeName"] != "" || pod["phase"] != "Pending" || pod["ready"] != false ||
		pod["reason"] != "" || len(pod["containers"].([]any)) != 0 || result["desired"] != float64(1) || result["ready"] != float64(0) {
		t.Fatal("unexpected Pod shape", pod)
	}
	for _, tc := range []struct {
		path string
		code int
		msg  string
	}{
		{strings.Replace(query, "&uid=p", "&uid=replaced", 1), 409, "Replaced"},
		{strings.Replace(query, "name=cart", "name=missing", 1), 410, "Gone"},
	} {
		w := read(tc.path)
		if w.Code != tc.code || !strings.Contains(w.Body.String(), tc.msg) {
			t.Fatal(w.Code, w.Body)
		}
	}
	before := calls.Load()
	for _, path := range []string{
		query + "&selector=x", query + "&uid=p", strings.TrimSuffix(query, "&uid=p"), strings.TrimSuffix(query, "p"),
		strings.Replace(query, "kind=Pod", "kind=ReplicaSet", 1), strings.Replace(query, "context=test", "context=__demo__", 1),
		strings.Replace(query, "namespace=shop", "namespace=", 1), strings.Replace(query, "name=cart", "name=..%2Fetc", 1),
	} {
		if w := read(path); w.Code != 400 {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body)
		}
	}
	if w := request(a, "POST", query); w.Code != 405 || calls.Load() != before {
		t.Fatal("write allowed, or invalid selection/demo touched Kubernetes", w.Code)
	}
}
