package api

import (
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"cluster-atlas/internal/cluster"
)

func TestMonitorDemoContract(t *testing.T) {
	a := app(t, nil)
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "absent"))
	const ready = "/api/pod-logs?context=__demo__&namespace=storefront&name=" + demoReadyPod
	const backoff = "/api/pod-logs?context=__demo__&namespace=storefront&name=" + demoBackoffPod
	const service = "/api/workload-response?context=__demo__&namespace=storefront&name=catalog"
	const canary = "/api/workload-response?context=__demo__&namespace=staging&name=catalog-canary"
	for _, tc := range []struct {
		path string
		code int
		text string
	}{
		{ready + "&container=api", 200, "[Demo fixture]"},
		{backoff + "&container=api&previous=true", 200, "previous instance:"},
		{ready + "&container=api&previous=true", 400, "no previous"},
		{ready + "&container=missing", 400, "container not found"},
		{strings.Replace(ready, "storefront", "staging", 1) + "&container=api", 404, "Pod not found"},
		{service + "&kind=Service&port=80&scheme=http", 200, `"contentType":"application/json"`},
		{canary + "&kind=Pod&port=8080&scheme=http", 200, `"status":200`},
		{service + "&kind=Service&port=8080&scheme=http", 400, "not declared"},
		{service + "&kind=Pod&port=80&scheme=http", 404, "workload not found"},
		{service + "&kind=Service&port=80&scheme=https", 502, "serves HTTP"},
		{strings.Replace(canary, "staging&name=catalog-canary", "storefront&name="+demoBackoffPod, 1) + "&kind=Pod&port=8080&scheme=http", 503, "not responding"},
	} {
		w := request(a, "GET", tc.path)
		if w.Code != tc.code || !strings.Contains(w.Body.String(), tc.text) || !strings.Contains(w.Body.String(), "Demo fixture") ||
			w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Content-Type") != "application/json" {
			t.Errorf("%s: %d %s", tc.path, w.Code, w.Body.String())
		}
		if w.Code == 200 && !strings.Contains(w.Body.String(), `"truncated":false`) {
			t.Error("missing truncation flag")
		}
	}
	if len(a.cache) != 0 {
		t.Fatal("demo reads populated snapshot cache")
	}
}

func TestMonitorRejectsUnscopedOrArbitraryRequests(t *testing.T) {
	a := app(t, nil)
	const base = "context=test&namespace=shop&name=p"
	const logs = "/api/pod-logs?"
	const proxy = "/api/workload-response?"
	for _, path := range []string{
		logs + base, logs + base + "&container=", logs + base + "&container=*",
		logs + base + "&container=api&previous=1", logs + base + "&container=api&previous=",
		logs + base + "&container=api&container=other", logs + "context=test&name=p&container=api",
		logs + base + "&container=api&follow=true", logs + base + "&container=api&context=",
		logs + "context=test&namespace=shop&name=p%2Flog&container=api", logs + base + "&container=%zz",
		proxy + base + "&kind=Deployment&port=80&scheme=http", proxy + base + "&kind=Pod&port=65536&scheme=http",
		proxy + base + "&kind=Pod&port=0&scheme=http", proxy + base + "&kind=Pod&port=%2B80&scheme=http",
		proxy + base + "&kind=Pod&port=web&scheme=http", proxy + base + "&kind=Pod&port=80&scheme=file",
		proxy + base + "&kind=Service&port=80&scheme=http&path=/secret",
		proxy + base + "&kind=Pod&port=80&scheme=http&host=internal",
		proxy + "context=test&namespace=..&name=p&kind=Pod&port=80&scheme=http",
		proxy + "context=test&namespace=shop&name=..%2Fp&kind=Pod&port=80&scheme=http",
	} {
		w := request(a, "GET", path)
		if w.Code != 400 || !strings.Contains(w.Body.String(), `"error"`) {
			t.Errorf("%s: %d %s", path, w.Code, w.Body.String())
		}
	}
	for _, method := range []string{"POST", "HEAD", "PUT", "DELETE"} {
		if w := request(a, method, logs+base+"&container=api"); w.Code != 405 {
			t.Errorf("allowed %s", method)
		}
	}
}

// Verify the whole opt-in HTTP path with a private test CA and kubeconfig
// credentials. Browser headers must not become credentials for Kubernetes.
func TestMonitorHandlerTransportAndNoCache(t *testing.T) {
	const secret = "sensitive-upstream-marker"
	var logs atomic.Int32
	kube := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Authorization") != "Bearer fixture-token" || r.Header.Get("Cookie") != "" || r.Header.Get("X-Browser-Test") != "" {
			t.Error("wrong Kubernetes transport identity or forwarded browser header")
		}
		switch r.URL.Path {
		case "/prefix/api/v1/namespaces/shop/pods/p/log":
			if r.URL.Query().Get("previous") == "true" {
				http.Error(w, secret, 403)
				return
			}
			fmt.Fprintf(w, "log sample %d", logs.Add(1))
		case "/prefix/api/v1/namespaces/shop/services/web":
			fmt.Fprint(w, `{"apiVersion":"v1","kind":"Service","metadata":{"name":"web","namespace":"shop"},"spec":{"ports":[{"name":"web","port":80}]}}`)
		case "/prefix/api/v1/namespaces/shop/services/http:web:web/proxy/":
			w.Header().Set("Set-Cookie", secret)
			w.Header().Set("Content-Type", "text/html; private="+secret)
			fmt.Fprint(w, "<h1>example</h1>")
		default:
			t.Errorf("unexpected Kubernetes request %s", r.URL)
			w.WriteHeader(404)
		}
	}))
	defer kube.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: kube.Certificate().Raw})
	cfg := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters: [{name: lab, cluster: {server: "%s/prefix", certificate-authority-data: "%s"}}]
contexts: [{name: local-fixture, context: {cluster: lab, user: test, namespace: other}}]
current-context: local-fixture
users: [{name: test, user: {token: fixture-token}}]
`, kube.URL, base64.StdEncoding.EncodeToString(ca))
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(cfg), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	a := app(t, nil)
	call := func(path string, code int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest("GET", "http://localhost"+path, nil)
		r.Header.Set("Authorization", "Bearer browser-token")
		r.Header.Set("Cookie", "browser-cookie=v")
		r.Header.Set("X-Browser-Test", "private")
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != code || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Content-Type") != "application/json" ||
			strings.Contains(w.Body.String()+fmt.Sprint(w.Header()), secret) || w.Header().Get("Set-Cookie") != "" {
			t.Fatalf("%s: %d %s; headers=%v", path, w.Code, w.Body.String(), w.Header())
		}
		return w
	}
	const logPath = "/api/pod-logs?context=local-fixture&namespace=shop&name=p&container=api"
	for i := 1; i <= 2; i++ {
		var got cluster.LogPreview
		if err := json.Unmarshal(call(logPath, 200).Body.Bytes(), &got); err != nil || got.Text != fmt.Sprintf("log sample %d", i) || got.Truncated {
			t.Fatalf("cached or unexpected log response: %#v %v", got, err)
		}
	}
	if !strings.Contains(call(logPath+"&previous=true", 403).Body.String(), "pods/log: HTTP 403 Forbidden") {
		t.Fatal("RBAC denial lost")
	}
	var response cluster.ResponsePreview
	body := call("/api/workload-response?context=local-fixture&namespace=shop&name=web&kind=Service&scheme=http&port=80", 200).Body
	if err := json.Unmarshal(body.Bytes(), &response); err != nil || response.Status != 200 || response.Text != "<h1>example</h1>" || response.ContentType != "text/html" || response.Truncated {
		t.Fatalf("unexpected JSON preview: %#v %v", response, err)
	}
	if len(a.cache) != 0 {
		t.Fatal("monitor reads populated the inventory cache")
	}
}
