package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func actionJSON(op, version, kind, name, namespace, payload string) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"operation":%q,"apiVersion":%q,"kind":%q,"name":%q,"namespace":%q%s}`,
		op, version, kind, name, namespace, payload))
}

func clickRequest(body string) *http.Request {
	r := httptest.NewRequest("POST", "http://localhost/api/ai/action", strings.NewReader(body))
	r.Header.Set("Origin", "http://localhost")
	r.Header.Set("X-Atlas-Action", "ai-action")
	r.Header.Set("Content-Type", "application/json")
	return r
}

func click(a *App, id, contextName, ns string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	a.ServeHTTP(w, clickRequest(fmt.Sprintf(`{"id":%q,"context":%q,"namespace":%q}`, id, contextName, ns)))
	return w
}

const (
	widgetGV        = "shop.example.test/v1alpha2"
	widgetPrefix    = "/prefix/apis/" + widgetGV
	widgetPath      = widgetPrefix + "/namespaces/shop/widgets"
	widgetDiscovery = `{"groupVersion":"shop.example.test/v1alpha2","resources":[{"name":"widgets","namespaced":true,"kind":"Widget","verbs":["get","list","create","delete","patch"]},{"name":"widgets/scale","namespaced":true,"kind":"Scale","verbs":["get","patch"]}]}`
	widgetObject    = `{"apiVersion":"shop.example.test/v1alpha2","kind":"Widget","metadata":{"name":"w","namespace":"shop","uid":"original","resourceVersion":"123"},"spec":{"data":"private-canary"}}`
	widgetCreate    = `,"object":{"apiVersion":"shop.example.test/v1alpha2","kind":"Widget","metadata":{"name":"w"},"spec":{"data":"private-canary","id":9007199254740993}}`
	widgetPatch     = `,"patch":{"metadata":{"labels":{"track":"stable"}},"spec":{"id":9007199254740993,"data":"private-canary"}}`
)

func TestCopilotReadOnlyPrepareAndSingleScopedRESTWrite(t *testing.T) {
	for _, tt := range []struct {
		op, payload, method, media string
		status                     int
	}{
		{"create", widgetCreate, "POST", "application/json", 201},
		{"patch", widgetPatch, "PATCH", "application/merge-patch+json", 200},
		{"delete", "", "DELETE", "application/json", 202},
	} {
		t.Run(tt.op, func(t *testing.T) {
			var reads, writes atomic.Int32
			kube := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer private-canary" || r.Header.Get("Cookie") != "" {
					t.Error("did not use only the selected Kubernetes identity")
				}
				if r.Method == "GET" {
					reads.Add(1)
					switch r.URL.Path {
					case widgetPrefix:
						fmt.Fprint(w, widgetDiscovery)
					case widgetPath + "/w":
						if !strings.Contains(r.Header.Get("Accept"), "PartialObjectMetadata") {
							t.Error("not a metadata read")
						}
						fmt.Fprint(w, widgetObject)
					default:
						t.Errorf("wrong read path: %s", r.URL)
					}
					return
				}
				writes.Add(1)
				path, query := widgetPath+"/w", "fieldValidation=Strict"
				if tt.op == "create" {
					path = widgetPath
				}
				if tt.op == "delete" {
					query = ""
				}
				if r.Method != tt.method || r.URL.Path != path || r.URL.RawQuery != query || r.Header.Get("Content-Type") != tt.media {
					t.Errorf("wrong write: %s %s %s", r.Method, r.URL, r.Header.Get("Content-Type"))
				}
				body, _ := io.ReadAll(r.Body)
				var fields map[string]any
				_ = json.Unmarshal(body, &fields)
				switch tt.op {
				case "create":
					if string(body) != strings.TrimPrefix(widgetCreate, `,"object":`) {
						t.Error("create payload changed")
					}
				case "patch":
					m := fields["metadata"].(map[string]any)
					if m["uid"] != "original" || m["resourceVersion"] != "123" ||
						!strings.Contains(string(body), `"id":9007199254740993`) || !strings.Contains(string(body), `"track":"stable"`) {
						t.Error("merge patch lost its identity preconditions or changed user data")
					}
				case "delete":
					pre := fields["preconditions"].(map[string]any)
					if fields["kind"] != "DeleteOptions" || pre["uid"] != "original" || pre["resourceVersion"] != "123" {
						t.Error("missing delete preconditions")
					}
				}
				w.WriteHeader(tt.status)
				if tt.op == "delete" {
					fmt.Fprint(w, `{"apiVersion":"v1","kind":"Status","status":"Success"}`)
				} else {
					fmt.Fprint(w, widgetObject)
				}
			}))
			defer kube.Close()
			cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: kube.Certificate().Raw})
			testKubeconfig(t, kube.URL+"/prefix", base64.StdEncoding.EncodeToString(cert))
			a := app(t, nil)
			plan, err := a.prepareCopilotAction(context.Background(), key{"test", ""}, actionJSON(tt.op, widgetGV, "Widget", "w", "shop", tt.payload))
			wantReads := int32(2)
			if tt.op == "create" {
				wantReads = 1
			}
			if err != nil || plan.ID == "" || plan.Resource != "widgets.shop.example.test" || plan.Context != "test" ||
				plan.Namespace != "shop" || plan.Demo || plan.Operation != tt.op || reads.Load() != wantReads || writes.Load() != 0 {
				t.Fatalf("bad proposal, reads=%d writes=%d err=%v", reads.Load(), writes.Load(), err)
			}
			data, err := json.Marshal(plan)
			var fields map[string]json.RawMessage
			if err != nil || json.Unmarshal(data, &fields) != nil {
				t.Fatal("invalid plan JSON")
			}
			keys := []string{"operation", "apiVersion", "kind", "name", "namespace", "id", "context", "resource", "demo"}
			if tt.op == "patch" {
				keys = append(keys, "patch")
			}
			if tt.op == "create" {
				keys = append(keys, "object")
			}
			if len(fields) != len(keys) {
				t.Fatal("unexpected preview fields")
			}
			for _, k := range keys {
				if fields[k] == nil {
					t.Fatalf("preview is missing %s", k)
				}
			}
			// Even in-process edits to the preview cannot rewrite the plan.
			clear(plan.Object)
			clear(plan.Patch)
			if w := click(a, plan.ID, Demo, "shop"); w.Code != 409 {
				t.Fatalf("context mismatch: %d", w.Code)
			}
			if w := click(a, plan.ID, "test", ""); w.Code != 409 {
				t.Fatalf("scope mismatch: %d", w.Code)
			}
			if writes.Load() != 0 {
				t.Fatal("mismatched click executed")
			}
			for _, k := range []key{{"test", "shop"}, {"test", ""}, {"test", "other"}, {Demo, "shop"}} {
				a.cache[k] = &entry{}
			}
			var success, gone atomic.Int32
			var wg sync.WaitGroup
			for range 8 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					w := click(a, plan.ID, "test", "shop")
					var res map[string]any
					if json.Unmarshal(w.Body.Bytes(), &res) != nil || strings.Contains(w.Body.String(), "private-canary") {
						t.Error("invalid or unredacted response")
					}
					switch w.Code {
					case 200:
						if len(res) != 2 || res["demo"] != false || res["message"] == nil {
							t.Error("wrong success projection")
						}
						success.Add(1)
					case 410:
						gone.Add(1)
					default:
						t.Errorf("unexpected confirmation: %d %s", w.Code, w.Body)
					}
				}()
			}
			wg.Wait()
			if success.Load() != 1 || gone.Load() != 7 || writes.Load() != 1 || reads.Load() != wantReads {
				t.Fatal("duplicate execution or unexpected reads")
			}
			if len(a.cache) != 2 || a.cache[key{"test", "other"}] == nil || a.cache[key{Demo, "shop"}] == nil {
				t.Fatal("incorrect cache invalidation")
			}
		})
	}
}
