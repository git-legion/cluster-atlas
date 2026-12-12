package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Optional real-CLI integration. All kubeconfig entries point only to the
// ephemeral TLS fixture, including the CA, identity and API path prefix.
// The portable process/trace tests still run where kubectl isn't installed.
func TestCommandKubectlTLSFixture(t *testing.T) {
	bin, err := exec.LookPath("kubectl")
	if err != nil {
		t.Skip("kubectl not installed; process double is covered separately")
	}
	var lists, logs atomic.Int32
	kube := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Authorization") != "Bearer private-canary" {
			t.Errorf("unexpected request identity/method for %s", r.URL.Path)
			w.WriteHeader(403)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/prefix/api":
			fmt.Fprint(w, `{"kind":"APIVersions","apiVersion":"v1","versions":["v1"]}`)
		case "/prefix/apis":
			fmt.Fprint(w, `{"kind":"APIGroupList","apiVersion":"v1","groups":[]}`)
		case "/prefix/api/v1":
			fmt.Fprint(w, `{"kind":"APIResourceList","apiVersion":"v1","groupVersion":"v1","resources":[{"name":"pods","singularName":"pod","namespaced":true,"kind":"Pod","verbs":["get","list"]}]}`)
		case "/prefix/api/v1/namespaces/shop/pods":
			lists.Add(1)
			meta, name := `{}`, "second-pod"
			switch r.URL.Query().Get("continue") {
			case "":
				meta, name = `{"continue":"private-canary"}`, "first-pod"
			case "private-canary":
			default:
				t.Error("unexpected page token")
			}
			fmt.Fprintf(w, `{"kind":"PodList","apiVersion":"v1","metadata":%s,"items":[{"kind":"Pod","apiVersion":"v1","metadata":{"name":%q,"namespace":"shop"}}]}`, meta, name)
		case "/prefix/api/v1/namespaces/shop/pods/p":
			fmt.Fprint(w, `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"p","namespace":"shop"},"spec":{"containers":[{"name":"web","image":"image"}]},"status":{"phase":"Running"}}`)
		case "/prefix/api/v1/namespaces/shop/pods/p/log":
			logs.Add(1)
			q := r.URL.Query()
			if q.Get("container") != "web" || q.Get("tailLines") != "200" || q.Get("limitBytes") != "65536" || q.Get("follow") == "true" {
				t.Error("unexpected log scope")
				w.WriteHeader(400)
				return
			}
			w.Header().Set("Content-Type", "text/plain")
			fmt.Fprint(w, "application ready\nAuthorization: Bearer private-canary\n")
		case "/prefix/api/v1/namespaces/shop/pods/denied":
			w.WriteHeader(403)
			fmt.Fprint(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","message":"private-canary","reason":"Forbidden","code":403}`)
		default:
			t.Errorf("unexpected URL path: %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer kube.Close()
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: kube.Certificate().Raw})
	// The selected context and its CA exist only in the discovery directory;
	// kubectl must merge them with the identity in the explicit path.
	dir := t.TempDir()
	for file, data := range map[string]string{
		"fixture.crt": string(cert),
		"broken.yml":  "users: [malformed",
		"test.yaml": fmt.Sprintf(`apiVersion: v1
kind: Config
clusters: [{name: lab, cluster: {server: %q, certificate-authority: fixture.crt}}]
contexts: [{name: test, context: {cluster: lab, user: test}}]
`, kube.URL+"/prefix"),
	} {
		if err := os.WriteFile(filepath.Join(dir, file), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	id := filepath.Join(t.TempDir(), "credentials")
	if err := os.WriteFile(id, []byte("apiVersion: v1\nkind: Config\nusers: [{name: test, user: {token: private-canary}}]\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", id)
	t.Setenv("ATLAS_KUBECONFIG_DIR", dir)
	t.Setenv("ATLAS_HOST_LOOPBACK", "0")
	t.Setenv("ATLAS_KUBECTL_PATH", bin)
	a := testCommandApp()
	req := commandRequest{"test", "shop", "kubectl get pods -o wide"}
	v := readCommand(t, a, req)
	requestCount := func(v commandResult, path, detail string) int {
		n := 0
		for _, x := range v.Steps {
			if x.Label == "GET "+path && x.Detail == detail && x.DurationMs != nil {
				n++
			}
		}
		return n
	}
	const pods = "/api/v1/namespaces/shop/pods"
	if !v.OK || v.Simulated || !strings.Contains(v.Output, "first-pod") || !strings.Contains(v.Output, "second-pod") ||
		lists.Load() != 2 || requestCount(v, pods, "HTTP 200") != 2 {
		t.Fatalf("paginated get: %#v / calls %d", v, lists.Load())
	}
	req.Command = "kubectl logs p -c web"
	v = readCommand(t, a, req)
	if !v.OK || v.Simulated || !strings.Contains(v.Output, "application ready") || logs.Load() != 1 ||
		requestCount(v, pods+"/p/log", "HTTP 200") != 1 || requestCount(v, pods, "HTTP 200") != 0 {
		t.Fatalf("logs: %#v / calls %d", v, logs.Load())
	}
	req.Command = "kubectl get pods denied"
	v = readCommand(t, a, req)
	if v.OK || v.Simulated || !strings.Contains(v.Output, "403") || requestCount(v, pods+"/denied", "HTTP 403") != 1 {
		t.Fatalf("denied: %#v", v)
	}
	w := httptest.NewRecorder()
	body, _ := json.Marshal(req)
	a.ServeHTTP(w, streamCommandRequest(context.Background(), "http://localhost", string(body)))
	d := json.NewDecoder(w.Body)
	var stderr bool
	for {
		f := receiveCommandFrame(t, d)
		if f.Type == "output" && f.Stream == "stderr" && strings.Contains(f.Text, "Error from server (Forbidden)") {
			stderr = true
		}
		if f.Type == "result" {
			if f.Result.OK || f.Result.ExitCode == nil || *f.Result.ExitCode == 0 || !stderr {
				t.Fatalf("real kubectl denial was not streamed safely: %#v", f.Result)
			}
			break
		}
	}
}

func TestCommandKubectlRunStreamsRealPost(t *testing.T) {
	bin, err := exec.LookPath("kubectl")
	if err != nil {
		t.Skip("kubectl not installed; process double is covered separately")
	}
	var posts atomic.Int32
	kube := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer private-canary" {
			t.Error("kubectl did not use fixture kubeconfig identity")
			w.WriteHeader(403)
			return
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /prefix/api":
			fmt.Fprint(w, `{"kind":"APIVersions","apiVersion":"v1","versions":["v1"]}`)
		case "GET /prefix/apis":
			fmt.Fprint(w, `{"kind":"APIGroupList","apiVersion":"v1","groups":[]}`)
		case "GET /prefix/api/v1":
			fmt.Fprint(w, `{"kind":"APIResourceList","apiVersion":"v1","groupVersion":"v1","resources":[{"name":"pods","singularName":"pod","namespaced":true,"kind":"Pod","verbs":["get","create"]}]}`)
		case "POST /prefix/api/v1/namespaces/shop/pods":
			posts.Add(1)
			var pod struct {
				Kind     string `json:"kind"`
				Metadata struct {
					Name string `json:"name"`
				} `json:"metadata"`
				Spec struct {
					Containers []struct {
						Image string `json:"image"`
					} `json:"containers"`
				} `json:"spec"`
			}
			if err := json.NewDecoder(r.Body).Decode(&pod); err != nil || pod.Kind != "Pod" || pod.Metadata.Name != "demo-pod" ||
				len(pod.Spec.Containers) != 1 || pod.Spec.Containers[0].Image != "nginx" {
				t.Error("unexpected Pod creation payload", pod, err)
			}
			w.WriteHeader(http.StatusCreated)
			fmt.Fprint(w, `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"demo-pod","namespace":"shop","uid":"example"}}`)
		default:
			t.Errorf("unexpected fixture request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer kube.Close()
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: kube.Certificate().Raw})
	testKubeconfig(t, kube.URL+"/prefix", base64.StdEncoding.EncodeToString(cert))
	t.Setenv("ATLAS_KUBECTL_PATH", bin)
	w := httptest.NewRecorder()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	testCommandApp().ServeHTTP(w, streamCommandRequest(ctx, "http://localhost", `{"context":"test","namespace":"shop","command":"kubectl run demo-pod --image=nginx"}`))
	if w.Code != http.StatusOK {
		t.Fatalf("run command rejected: %d %s", w.Code, w.Body)
	}
	d := json.NewDecoder(w.Body)
	var observed, printed bool
	for {
		f := receiveCommandFrame(t, d)
		if f.Type == "step" && f.Step.Label == "POST /api/v1/namespaces/shop/pods" {
			observed = f.Step.Status == "ok" && f.Step.Detail == "HTTP 201" && f.Step.DurationMs != nil && f.Step.At != nil
		}
		if f.Type == "output" && f.Stream == "stdout" && strings.Contains(f.Text, "pod/demo-pod created") {
			printed = true
		}
		if f.Type == "result" {
			if !observed || !printed || posts.Load() != 1 || !f.Result.OK || f.Result.Simulated || f.Result.ExitCode == nil ||
				*f.Result.ExitCode != 0 || !strings.Contains(f.Result.Output, "pod/demo-pod created") {
				t.Fatalf("missing actual command output/POST (observed=%v printed=%v posts=%d): %#v", observed, printed, posts.Load(), f.Result)
			}
			return
		}
	}
}
