package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

// Use the Go test executable as a portable process double. It must receive
// the same canonical argv as production; no shell or real cluster is needed.
func TestMain(m *testing.M) {
	if mode := os.Getenv("ATLAS_TEST_KUBECTL_CHILD"); mode != "" && len(os.Args) >= 2 && strings.HasPrefix(os.Args[1], "--cache-dir=") {
		if os.Getenv("KUBECTL_KUBERC") != "false" || os.Getenv("KUBERC") != "off" {
			os.Exit(2)
		}
		if want := os.Getenv("ATLAS_TEST_EXPECTED_KUBECONFIG"); want != "" && os.Getenv("KUBECONFIG") != want {
			os.Exit(2)
		}
		fmt.Fprintln(os.Stderr, "Authorization: Bearer private-canary")
		const prefix = `I1210 19:47:16.855437   14996 round_trippers.go:632] "Response" verb="GET" url="https://test.invalid/prefix/api/v1/namespaces/shop/pods`
		switch mode {
		case "get", "logs":
			want := []string{"--context=test", "--request-timeout=8s", "--v=6", "--namespace=shop"}
			if mode == "get" {
				want = append(want, "get", "pods", "--output=wide")
			} else {
				want = append(want, "logs", "p", "--tail=200", "--limit-bytes=65536", "--container=web")
			}
			if !slices.Equal(os.Args[2:], want) {
				os.Exit(2)
			}
			path := ""
			if mode == "logs" {
				path = "/p/log"
			}
			fmt.Fprintln(os.Stderr, prefix+path+`?token=private-canary" status="200 OK" milliseconds=2`)
			fmt.Fprint(os.Stdout, "expected output\nAuthorization: Bearer private-canary\n")
		case "forbidden":
			fmt.Fprintln(os.Stderr, prefix+`" status="403 Forbidden" milliseconds=0`)
			fmt.Fprint(os.Stdout, "private-canary partial result")
			os.Exit(1)
		case "stdout-limit":
			fmt.Fprint(os.Stdout, strings.Repeat("x", commandOutputLimit+1))
		case "stderr-limit":
			fmt.Fprint(os.Stderr, strings.Repeat("x", commandTraceLimit+1))
		case "pause":
			time.Sleep(45 * time.Second)
		case "stream":
			fmt.Fprintln(os.Stderr, `I1210 19:47:16.855437   14996 round_trippers.go:632] "Response" verb="PATCH" url="https://test.invalid/prefix/apis/shop.example/v1alpha1/namespaces/shop/widgets/one?token=private-canary" status="409 Conflict" milliseconds=31`)
			fmt.Fprintln(os.Stderr, `I1210 19:47:16.855437   14996 auth.go:23] opaque private-canary`)
			fmt.Fprintln(os.Stderr, "credential plugin says private-canary")
			fmt.Fprintln(os.Stderr, `Error from server (AlreadyExists): widgets.shop.example "one" already exists`)
			fmt.Fprintln(os.Stdout, "first line")
			res, err := http.Get(os.Getenv("ATLAS_TEST_READY_SERVER"))
			if err != nil {
				os.Exit(2)
			}
			res.Body.Close()
			fmt.Fprint(os.Stdout, "final unterminated line")
			os.Exit(7)
		case "stdin":
			data, err := io.ReadAll(os.Stdin)
			if err != nil || len(data) != commandInputLimit || data[len(data)-1] != '\n' {
				os.Exit(2)
			}
			fmt.Fprintln(os.Stdout, "received all manifest bytes")
		case "block":
			res, err := http.Get(os.Getenv("ATLAS_TEST_READY_SERVER"))
			if err != nil {
				os.Exit(2)
			}
			res.Body.Close()
		default:
			os.Exit(2)
		}
		os.Exit(0)
	}
	// Outside the child process, fixture tests must not discover real host
	// credentials from either an exported directory or the default kubeconfig.
	os.Unsetenv("ATLAS_KUBECONFIG_DIR")
	os.Setenv("KUBECONFIG", string(os.PathListSeparator))
	os.Exit(m.Run())
}

func testCommandApp() *App {
	return New(context.Background(), fstest.MapFS{}, nil, nil, time.Minute)
}

func postCommand(a *App, req commandRequest) *httptest.ResponseRecorder {
	b, _ := json.Marshal(req)
	r := httptest.NewRequest("POST", "http://localhost/api/playground/command", strings.NewReader(string(b)))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", "http://localhost")
	r.Header.Set("X-Atlas-Action", "playground")
	w := httptest.NewRecorder()
	a.ServeHTTP(w, r)
	return w
}

func readCommand(t *testing.T, a *App, req commandRequest) commandResult {
	t.Helper()
	w := postCommand(a, req)
	var v commandResult
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &v) != nil || len(v.Steps) == 0 {
		t.Fatalf("%s: invalid result %d %s", req.Command, w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), "private-canary") || strings.Contains(w.Body.String(), "://") {
		t.Fatalf("private diagnostics reached the client: %s", w.Body)
	}
	return v
}

func testKubeconfig(t *testing.T, server string, ca string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config")
	if ca != "" {
		ca = fmt.Sprintf(", certificate-authority-data: %q", ca)
	}
	data := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters: [{name: lab, cluster: {server: %q%s}}]
contexts: [{name: test, context: {cluster: lab, user: test, namespace: other}}]
current-context: test
users: [{name: test, user: {token: private-canary}}]
`, server, ca)
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	t.Setenv("ATLAS_HOST_LOOPBACK", "0")
}

func TestCommandRejectsUnsupportedSyntax(t *testing.T) {
	a := testCommandApp()
	for _, cmd := range []string{
		"get pods", "kubectl exec p whoami", "kubectl edit pods/p", "kubectl config view --raw", "kubectl port-forward svc/web 8080:80",
		"kubectl -A get pods -n shop", "kubectl get pods --namespace=other",
		"kubectl get pods -n shop -n shop", "kubectl get pods --server=http://other", "kubectl get pods -o jsonpath-file=/tmp/k",
		"kubectl get pods --token=foo", "kubectl get pods --kubeconfig=/tmp/k", "kubectl get pods -f local",
		"kubectl get pods --raw /api", "kubectl get pods -wvn=other", "kubectl logs pod -fc=other",
		"kubectl get pods\nkubectl get secrets", "kubectl get pods | cat", "kubectl get pods --kuberc=local",
		"kubectl get pods -o wide -o wide", "kubectl create mystery-plugin p", "kubectl apply -k .",
		"kubectl logs -c invalid/name p", "kubectl get pods -c web", "kubectl logs p -o wide",
		"kubectl patch pod/p --patch-file ./secret", "kubectl get pods --", "kubectl get pods $(id)", strings.Repeat("x", 8193),
	} {
		if w := postCommand(a, commandRequest{Demo, "shop", cmd}); w.Code != 400 {
			t.Errorf("accepted %q: %d %s", cmd, w.Code, w.Body)
		}
	}
	for _, req := range []commandRequest{{"", "shop", "kubectl get pods"}, {Demo, "bad ns", "kubectl get pods"},
		{Demo, "", "kubectl logs p"}, {Demo, "", "kubectl get pods"}, {"test\nbad", "", "kubectl get ns"}} {
		if w := postCommand(a, req); w.Code != 400 {
			t.Errorf("accepted invalid scope %#v", req)
		}
	}
}

func TestCommandRejectsUnexpectedJSONAndQuery(t *testing.T) {
	a := testCommandApp()
	valid := `{"context":"__demo__","namespace":"shop","command":"kubectl get pods"}`
	for _, c := range []struct{ query, body string }{
		{"?server=private-canary", valid}, {"", valid + valid}, {"", valid[:len(valid)-1] + `,"server":"private-canary"}`},
		{"", `{"context":false}`}, {"", strings.Repeat(" ", 9<<10) + valid}, {"", `null`},
	} {
		r := httptest.NewRequest("POST", "http://localhost/api/playground/command"+c.query, strings.NewReader(c.body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", "http://localhost")
		r.Header.Set("X-Atlas-Action", "playground")
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != 400 || strings.Contains(w.Body.String(), "private-canary") {
			t.Errorf("unsafe JSON/query handling: %d %s", w.Code, w.Body)
		}
	}
}

func TestCommandDemoNeverStartsAProcess(t *testing.T) {
	t.Setenv("ATLAS_KUBECTL_PATH", "no-executable")
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "absent"))
	a := testCommandApp()
	for _, c := range []struct {
		ns, cmd, has, missing string
		ok                    bool
	}{
		{"storefront", "kubectl get pods -o wide", demoReadyPod, "catalog-canary", true},
		{"staging", "kubectl -n staging get po", "catalog-canary", demoReadyPod, true},
		{"staging", "kubectl get svc catalog", "catalog", "", true},
		{"staging", "kubectl get deploy", "no matching", "", true},
		{"", "kubectl get namespaces", "operations", "", true},
		{"storefront", "kubectl get nodes worker-east-1", "worker-east-1", "", true},
		{"storefront", "kubectl get events", "catalog-", "", true},
		{"storefront", "kubectl logs " + demoReadyPod, "catalog ready", "", true},
		{"storefront", "kubectl logs " + demoBackoffPod + " -c api", "waiting for index", "", true},
		{"storefront", "kubectl logs " + demoReadyPod + " -c wrong", "container not found", "", false},
		{"staging", "kubectl logs " + demoReadyPod, "Pod not found", "", false},
		{"storefront", "kubectl get pods imaginary", "resource not found", "", false},
	} {
		v := readCommand(t, a, commandRequest{Demo, c.ns, c.cmd})
		if !v.Simulated || v.OK != c.ok || !strings.Contains(v.Output, c.has) || c.missing != "" && strings.Contains(v.Output, c.missing) {
			t.Errorf("%s: %#v", c.cmd, v)
		}
		for _, step := range v.Steps {
			if strings.Contains(step.Label, "GET") || strings.Contains(step.Detail, "HTTP") {
				t.Fatal("fixture claimed a live call", step)
			}
		}
	}
}

func mockBinary(t *testing.T) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("ATLAS_KUBECTL_PATH", self)
	testKubeconfig(t, "https://test.invalid/prefix", "")
}

func TestCommandProcessBoundary(t *testing.T) {
	mockBinary(t)
	a := testCommandApp()
	for _, c := range []struct {
		mode, cmd, has string
		ok             bool
	}{
		{"get", "kubectl get po --namespace=shop -o wide", "expected output", true},
		{"logs", "kubectl logs p -c web", "expected output", true},
		{"forbidden", "kubectl get pods", "403", false},
		{"stdout-limit", "kubectl get pods", "limit", false},
		{"stderr-limit", "kubectl get pods", "limit", false},
	} {
		t.Setenv("ATLAS_TEST_KUBECTL_CHILD", c.mode)
		v := readCommand(t, a, commandRequest{"test", "shop", c.cmd})
		if v.Simulated || v.OK != c.ok || !strings.Contains(v.Output, c.has) {
			t.Errorf("%s: %#v", c.mode, v)
		}
		if c.ok {
			path := "GET /api/v1/namespaces/shop/pods"
			if c.mode == "logs" {
				path += "/p/log"
			}
			if len(v.Steps) != 3 || v.Steps[1].Label != path || v.Steps[1].Detail != "HTTP 200" || v.Steps[1].DurationMs == nil || *v.Steps[1].DurationMs != 2 {
				t.Errorf("missing observed HTTP trace: %#v", v)
			}
		}
	}
	t.Setenv("ATLAS_KUBECTL_PATH", "kubectl")
	if v := readCommand(t, a, commandRequest{"test", "shop", "kubectl get pods"}); v.Simulated || v.OK || !strings.Contains(v.Output, "absolute") {
		t.Fatal("relative executable accepted or fixture fallback", v)
	}
	if v := readCommand(t, a, commandRequest{"unknown", "shop", "kubectl get pods"}); v.OK || v.Simulated || !strings.Contains(v.Output, "context") {
		t.Fatal("invalid context selected", v)
	}
}

func TestCommandProcessUsesDiscoveredPathList(t *testing.T) {
	mockBinary(t)
	dir := filepath.Dir(os.Getenv("KUBECONFIG")) // private fixture created by mockBinary
	primary := filepath.Join(dir, "absent")
	t.Setenv("KUBECONFIG", primary)
	t.Setenv("ATLAS_KUBECONFIG_DIR", dir)
	t.Setenv("ATLAS_TEST_EXPECTED_KUBECONFIG", primary+string(os.PathListSeparator)+filepath.Join(dir, "config"))
	t.Setenv("ATLAS_TEST_KUBECTL_CHILD", "get")
	v := readCommand(t, testCommandApp(), commandRequest{"test", "shop", "kubectl get pods -o wide"})
	if !v.OK || !strings.Contains(v.Output, "expected output") || os.Getenv("KUBECONFIG") != primary {
		t.Fatal("kubectl did not receive the resolved sources in its private environment")
	}
}

func TestCommandCancellation(t *testing.T) {
	mockBinary(t)
	t.Setenv("ATLAS_TEST_KUBECTL_CHILD", "pause")
	req := commandRequest{"test", "shop", "kubectl get pods"}
	s, _ := parseCommand(req)
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()
	start := time.Now()
	if v := runKubectl(ctx, req, s); v.OK || !strings.Contains(v.Output, "timed out") || time.Since(start) > 5*time.Second {
		t.Fatalf("did not terminate on request cancellation: %#v", v)
	}
}

func TestCommandTraceFormatsAndPrivacy(t *testing.T) {
	base, _ := url.Parse("https://test.invalid/prefix")
	req := commandRequest{"test", "shop", "kubectl get pods"}
	s, _ := parseCommand(req)
	const line = "I1210 19:47:16.855437   14996 round_trippers.go:632] "
	raw := line + `GET https://test.invalid/prefix/api/v1?private-canary 200 OK in 10 milliseconds` + "\r\n" +
		line + `"Response" verb="GET" url="https://test.invalid/prefix/api/v1/namespaces/shop/pods?continue=private-canary" status="200 OK" milliseconds=0` + "\n" +
		line + `"Response" verb="GET" url="https://test.invalid/prefix/private-canary" status="" milliseconds=3` + "\n" +
		line + `"Response" verb="GET" url="https://private-canary/else" status="200 OK" milliseconds=1`
	var v commandResult
	appendCommandTrace(&v, raw, base, req, s)
	if len(v.Steps) != 3 || v.Steps[0].Detail != "HTTP 200" || *v.Steps[0].DurationMs != 10 ||
		v.Steps[1].Label != "GET /api/v1/namespaces/shop/pods" || *v.Steps[1].DurationMs != 0 ||
		v.Steps[2].Detail != "No HTTP response observed." || v.Steps[2].Status != "error" {
		t.Fatalf("bad trace: %#v", v)
	}
	b, _ := json.Marshal(v)
	if strings.Contains(string(b), "private-canary") || strings.Contains(string(b), "test.invalid") || strings.Contains(string(b), "?") {
		t.Fatal("URL, parameters or diagnostics leaked", string(b))
	}
	if got := commandText("normal\r\nAuthorization: Bearer private-canary\nhttps://private-canary/api\nfoo?password=private-canary\nAuthorization: Bearer\nprivate-canary\nBe\x1b[0marer private-canary\n"); strings.Contains(got, "private-canary") || !strings.HasPrefix(got, "normal\n") {
		t.Fatal("unsafe stdout", got)
	}
}

func TestCommandSlotsBoundedAndReleased(t *testing.T) {
	mockBinary(t)
	started, release := make(chan struct{}, 3), make(chan struct{})
	ready := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		started <- struct{}{}
		<-release
	}))
	defer ready.Close()
	t.Setenv("ATLAS_TEST_READY_SERVER", ready.URL)
	t.Setenv("ATLAS_TEST_KUBECTL_CHILD", "block")
	a := testCommandApp()
	req := commandRequest{"test", "shop", "kubectl get pods"}
	results := make(chan *httptest.ResponseRecorder, 3)
	var unlocked bool
	defer func() {
		if !unlocked {
			close(release)
		}
	}()
	for range 3 {
		go func() { results <- postCommand(a, req) }()
	}
	for range 3 {
		select {
		case <-started:
		case <-time.After(8 * time.Second):
			t.Fatal("command workers did not reach readiness barrier")
		}
	}
	if w := postCommand(a, req); w.Code != http.StatusTooManyRequests {
		t.Errorf("did not reject concurrent command: %d %s", w.Code, w.Body)
	}
	close(release)
	unlocked = true
	for range 3 {
		if w := <-results; w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"ok":true`) {
			t.Errorf("failed held command: %d %s", w.Code, w.Body)
		}
	}
	if w := postCommand(a, commandRequest{Demo, "shop", "kubectl get pods"}); w.Code != http.StatusOK {
		t.Fatal("slots not released")
	}
}
