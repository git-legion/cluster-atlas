package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"cluster-atlas/internal/cluster"
)

func TestCopilotConflictsAndPrivateErrorsConsumePlan(t *testing.T) {
	for _, tt := range []struct {
		op, uid, rv string
		status      int
	}{
		{"patch", "changed", "123", 409}, {"delete", "original", "124", 409}, {"create", "", "", 409},
		{"patch", "original", "123", 403}, {"patch", "original", "123", 422}, {"patch", "original", "123", 307},
	} {
		t.Run(fmt.Sprint(tt.op, tt.status, tt.uid, tt.rv), func(t *testing.T) {
			var writes atomic.Int32
			kube := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "GET" {
					if r.URL.Path == widgetPrefix {
						fmt.Fprint(w, widgetDiscovery)
					} else {
						fmt.Fprint(w, widgetObject)
					}
					return
				}
				writes.Add(1)
				if tt.status == 409 && tt.op != "create" {
					var fields map[string]json.RawMessage
					_ = json.NewDecoder(r.Body).Decode(&fields)
					key := "metadata"
					if tt.op == "delete" {
						key = "preconditions"
					}
					var pre struct {
						UID string `json:"uid"`
						RV  string `json:"resourceVersion"`
					}
					if err := json.Unmarshal(fields[key], &pre); err != nil || pre.UID == "" || pre.RV == "" ||
						(pre.UID == tt.uid && pre.RV == tt.rv) {
						t.Error("write was not conditional on the original identity")
					}
				}
				w.Header().Set("Location", "/do-not-follow")
				w.WriteHeader(tt.status)
				fmt.Fprint(w, `{"message":"private-canary","details":{"spec":{"data":"private-canary"}}}`)
			}))
			defer kube.Close()
			testKubeconfig(t, kube.URL+"/prefix", "")
			payload := map[string]string{"create": widgetCreate, "patch": widgetPatch}[tt.op]
			a := app(t, nil)
			p, err := a.prepareCopilotAction(context.Background(), key{"test", "shop"}, actionJSON(tt.op, widgetGV, "Widget", "w", "shop", payload))
			if err != nil {
				t.Fatal(err)
			}
			w := click(a, p.ID, "test", "shop")
			want := tt.status
			if want == 307 {
				want = 502
			}
			if w.Code != want || strings.Contains(w.Body.String(), "private-canary") || !strings.Contains(w.Body.String(), `"error"`) {
				t.Fatalf("invalid write error: %d %s", w.Code, w.Body)
			}
			if w := click(a, p.ID, "test", "shop"); w.Code != 410 || writes.Load() != 1 {
				t.Fatal("failed write retried")
			}
		})
	}
}

func TestCopilotPreparationValidatesDiscoveryAndIdentity(t *testing.T) {
	for _, tt := range []struct{ name, discovery, identity, kind, ns string }{
		{"subresource", strings.Replace(widgetDiscovery, `"name":"widgets"`, `"name":"widgets/status"`, 1), widgetObject, "Widget", "shop"},
		{"virtual create only", strings.ReplaceAll(widgetDiscovery, `"get","list","create","delete","patch"`, `"create"`), widgetObject, "Widget", "shop"},
		{"wrong version", strings.Replace(widgetDiscovery, widgetGV, "v1", 1), widgetObject, "Widget", "shop"},
		{"cluster resource with namespace", strings.Replace(widgetDiscovery, `"namespaced":true`, `"namespaced":false`, 1), widgetObject, "Widget", "shop"},
		{"namespaced resource without namespace", widgetDiscovery, widgetObject, "Widget", ""},
		{"wrong kind", widgetDiscovery, widgetObject, "Gadget", "shop"},
		{"ambiguous kind", strings.Replace(widgetDiscovery, `"name":"widgets/scale","namespaced":true,"kind":"Scale","verbs":["get","patch"]`, `"name":"gadgets","namespaced":true,"kind":"Widget","verbs":["get","list","delete"]`, 1), widgetObject, "Widget", "shop"},
		{"wrong identity", widgetDiscovery, strings.Replace(widgetObject, `"name":"w"`, `"name":"other"`, 1), "Widget", "shop"},
		{"wrong identity namespace", widgetDiscovery, strings.Replace(widgetObject, `"namespace":"shop"`, `"namespace":"test"`, 1), "Widget", "shop"},
		{"wrong full identity kind", widgetDiscovery, strings.Replace(widgetObject, `"Widget"`, `"Other"`, 1), "Widget", "shop"},
		{"unversioned", widgetDiscovery, strings.Replace(widgetObject, `"123"`, `""`, 1), "Widget", "shop"},
		{"unconditional version", widgetDiscovery, strings.Replace(widgetObject, `"123"`, `"0"`, 1), "Widget", "shop"},
		{"missing uid", widgetDiscovery, strings.Replace(widgetObject, `"original"`, `null`, 1), "Widget", "shop"},
		{"duplicate uid", widgetDiscovery, strings.Replace(widgetObject, `"uid":"original"`, `"uid":"private-canary","uid":"original"`, 1), "Widget", "shop"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			kube := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" {
					t.Error("attempted write during preparation")
					w.WriteHeader(405)
					return
				}
				if r.URL.Path == widgetPrefix {
					fmt.Fprint(w, tt.discovery)
				} else if r.URL.Path == widgetPath+"/w" {
					fmt.Fprint(w, tt.identity)
				} else {
					t.Errorf("unexpected path %s", r.URL)
				}
			}))
			defer kube.Close()
			testKubeconfig(t, kube.URL+"/prefix", "")
			a := app(t, nil)
			_, err := a.prepareCopilotAction(context.Background(), key{"test", ""}, actionJSON("delete", widgetGV, tt.kind, "w", tt.ns, ""))
			if err == nil || len(a.actions) != 0 || strings.Contains(err.Error(), "private-canary") {
				t.Fatal("unverified plan or private error")
			}
		})
	}
}

func TestCopilotClusterScopeAndChangedKubeconfig(t *testing.T) {
	var writes atomic.Int32
	kube := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/v1" && r.Method == "GET":
			fmt.Fprint(w, `{"groupVersion":"v1","resources":[{"name":"namespaces","kind":"Namespace","namespaced":false,"verbs":["get","list","delete"]}]}`)
		case r.URL.Path == "/api/v1/namespaces/shop" && r.Method == "GET":
			fmt.Fprint(w, `{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadata","metadata":{"name":"shop","uid":"u","resourceVersion":"1"}}`)
		case r.URL.Path == "/api/v1/namespaces/shop" && r.Method == "DELETE":
			writes.Add(1)
			fmt.Fprint(w, `{"apiVersion":"v1","kind":"Status","status":"Success"}`)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL)
		}
	}))
	defer kube.Close()
	testKubeconfig(t, kube.URL, "")
	a := app(t, nil)
	raw := actionJSON("delete", "v1", "Namespace", "shop", "", "")
	if _, err := a.prepareCopilotAction(context.Background(), key{"test", "shop"}, raw); err == nil {
		t.Fatal("cluster write within namespace view")
	}
	prepare := func() *copilotActionPlan {
		p, err := a.prepareCopilotAction(context.Background(), key{"test", ""}, raw)
		if err != nil || p.Resource != "namespaces" || p.Namespace != "" {
			t.Fatal("cluster target mapping", err)
		}
		return p
	}
	if w := click(a, prepare().ID, "test", ""); w.Code != 200 || writes.Load() != 1 {
		t.Fatal("cluster write failed", w.Code)
	}
	p := prepare()
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("redirected plan to new context endpoint") }))
	defer other.Close()
	testKubeconfig(t, other.URL, "")
	if w := click(a, p.ID, "test", ""); w.Code != 409 || writes.Load() != 1 {
		t.Fatal("changed endpoint not rejected")
	}
}

func TestCopilotDemoExpiryAndBoundedInventory(t *testing.T) {
	kube := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("demo contacted Kubernetes") }))
	defer kube.Close()
	testKubeconfig(t, kube.URL, "")
	a := app(t, nil)
	k := key{Demo, "storefront"}
	for _, op := range []string{"patch", "delete", "create"} {
		name := demoReadyPod
		payload := ""
		switch op {
		case "patch":
			payload = `,"patch":{"metadata":{"labels":{"track":"simulated"}}}`
		case "create":
			name = "example"
			payload = `,"object":` + deployPodJSON
		}
		p, err := a.prepareCopilotAction(context.Background(), k, actionJSON(op, "v1", "Pod", name, k.ns, payload))
		if err != nil || !p.Demo || p.Resource != "pods" {
			t.Fatal("expected demo plan", err)
		}
		w := click(a, p.ID, Demo, k.ns)
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"demo":true`) || !strings.Contains(w.Body.String(), "unchanged") {
			t.Fatal("simulation not explicit", w.Body)
		}
	}
	for _, tt := range []struct {
		op, name, payload string
		code              int
	}{
		{"patch", "missing", `,"patch":{"metadata":{"labels":{}}}`, 404}, {"delete", "example", "", 404},
		{"create", demoReadyPod, `,"object":` + strings.Replace(deployPodJSON, "example", demoReadyPod, 1), 409},
	} {
		_, err := a.prepareCopilotAction(context.Background(), k, actionJSON(tt.op, "v1", "Pod", tt.name, k.ns, tt.payload))
		if err == nil || cluster.AccessStatus(err) != tt.code {
			t.Fatalf("bad demo fixture error: %v", err)
		}
	}
	var first, last string
	for i := 0; i <= maxCopilotPlans; i++ {
		p, err := a.prepareCopilotAction(context.Background(), k, actionJSON("delete", "v1", "Pod", demoReadyPod, k.ns, ""))
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			first = p.ID
		}
		last = p.ID
	}
	if len(a.actions) != maxCopilotPlans || click(a, first, Demo, k.ns).Code != 410 {
		t.Fatal("unbounded plan retention")
	}
	a.actions[last].expires = time.Now().Add(-time.Second)
	if click(a, last, Demo, k.ns).Code != 410 || a.actions[last] != nil {
		t.Fatal("expired plan remained usable")
	}
}
