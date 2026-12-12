package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func streamCommandRequest(ctx context.Context, endpoint, body string) *http.Request {
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+"/api/playground/command", strings.NewReader(body))
	if err != nil {
		panic(err)
	}
	r.Header.Set("Accept", commandMediaType)
	r.Header.Set("Origin", endpoint)
	r.Header.Set("X-Atlas-Action", "playground")
	r.Header.Set("Content-Type", "application/json")
	return r
}

func receiveCommandFrame(t *testing.T, d *json.Decoder) commandFrame {
	t.Helper()
	var raw json.RawMessage
	if err := d.Decode(&raw); err != nil {
		t.Fatal("reading command frame:", err)
	}
	if strings.Contains(string(raw), "private-canary") || strings.Contains(string(raw), "test.invalid") {
		t.Fatalf("private diagnostics reached stream: %s", raw)
	}
	var f commandFrame
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestCommandStreamPublishesBeforeExit(t *testing.T) {
	mockBinary(t)
	release := make(chan struct{})
	gate := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer gate.Close()
	t.Setenv("ATLAS_TEST_READY_SERVER", gate.URL)
	t.Setenv("ATLAS_TEST_KUBECTL_CHILD", "stream")
	server := httptest.NewServer(testCommandApp())
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	req := streamCommandRequest(ctx, server.URL, `{"context":"test","namespace":"shop","command":"kubectl get pods"}`)
	res, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.Header.Get("Content-Type") != commandMediaType {
		t.Fatal("did not negotiate NDJSON", res.Header)
	}
	d := json.NewDecoder(res.Body)
	for _, want := range []string{"Command selection", "Client dispatch", "kubectl process started"} {
		f := receiveCommandFrame(t, d)
		if f.Type != "step" || f.Step.Label != want || f.Step.At == nil || f.Step.At.IsZero() {
			t.Fatalf("expected timed %s: %#v", want, f)
		}
	}
	var first, stderr, trace bool
	for !(first && stderr && trace) {
		f := receiveCommandFrame(t, d)
		switch f.Type {
		case "step":
			trace = f.Step.Label == "PATCH /apis/shop.example/v1alpha1/namespaces/shop/widgets/one" &&
				f.Step.Detail == "HTTP 409" && f.Step.Status == "error" && *f.Step.DurationMs == 31
		case "output":
			first = first || f.Stream == "stdout" && f.Text == "first line\n"
			stderr = stderr || f.Stream == "stderr" && strings.Contains(f.Text, `"one" already exists`)
		default:
			t.Fatal("result before child was released")
		}
	}
	close(release) // no result is possible until the client has seen live observations
	var last bool
	for {
		f := receiveCommandFrame(t, d)
		if f.Type == "output" && f.Text == "final unterminated line" {
			last = true
		}
		if f.Type == "result" {
			v := f.Result
			if !last || v.OK || v.Simulated || v.ExitCode == nil || *v.ExitCode != 7 || !strings.Contains(v.Output, "final unterminated line") ||
				len(v.Steps) != 5 || v.Steps[len(v.Steps)-1].Status != "error" {
				t.Fatalf("incomplete final result: %#v", v)
			}
			break
		}
	}
	if err := d.Decode(&struct{}{}); err != io.EOF {
		t.Fatal("frames after result:", err)
	}
}

func TestCommandStreamDisconnectTerminatesChild(t *testing.T) {
	mockBinary(t)
	entered, gone, cleanup := make(chan struct{}), make(chan struct{}), make(chan struct{})
	gate := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		close(entered)
		select {
		case <-r.Context().Done():
			close(gone) // the child process lost its open TCP connection
		case <-cleanup:
		}
	}))
	defer gate.Close()
	defer close(cleanup)
	t.Setenv("ATLAS_TEST_READY_SERVER", gate.URL)
	t.Setenv("ATLAS_TEST_KUBECTL_CHILD", "block")
	server := httptest.NewServer(testCommandApp())
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	res, err := server.Client().Do(streamCommandRequest(ctx, server.URL, `{"context":"test","namespace":"shop","command":"kubectl get pods"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("child did not start")
	}
	res.Body.Close()
	select {
	case <-gone:
	case <-time.After(5 * time.Second):
		t.Fatal("disconnect did not terminate active kubectl")
	}
}

func TestCommandBoundedManifestStdin(t *testing.T) {
	mockBinary(t)
	t.Setenv("ATLAS_TEST_KUBECTL_CHILD", "stdin")
	a := testCommandApp()
	for _, tc := range []struct {
		stdin string
		want  int
	}{
		{strings.Repeat("x", commandInputLimit-1) + "\n", 200},
		{strings.Repeat("x", commandInputLimit+1), 400},
	} {
		body, _ := json.Marshal(map[string]string{"context": "test", "namespace": "shop", "command": "kubectl apply -f -", "stdin": tc.stdin})
		w := httptest.NewRecorder()
		a.ServeHTTP(w, streamCommandRequest(context.Background(), "http://localhost", string(body)))
		if w.Code != tc.want || tc.want == 200 && !strings.Contains(w.Body.String(), "received all manifest bytes") {
			t.Fatalf("stdin size %d: %d %s", len(tc.stdin), w.Code, w.Body)
		}
	}
	for _, raw := range []string{`null`, `false`, `{}`} {
		w := httptest.NewRecorder()
		req := streamCommandRequest(context.Background(), "http://localhost", `{"context":"test","namespace":"shop","command":"kubectl get pods","stdin":`+raw+`}`)
		a.ServeHTTP(w, req)
		if w.Code != 400 {
			t.Error("accepted non-string stdin", raw, w.Code)
		}
	}
}

func TestCommandTraceMethodsAndRoutes(t *testing.T) {
	base, _ := url.Parse("https://test.invalid/prefix")
	for _, verb := range []string{"POST", "PUT", "PATCH", "DELETE"} {
		for _, path := range []string{"/api/v1/namespaces/shop/pods", "/apis/shop.example/v2beta3/namespaces/shop/widgets/red/status"} {
			const format = `I1210 19:47:16.855437   14996 round_trippers.go:632] "Response" verb="%s" url="%s%s?token=private-canary" status="201 Created" milliseconds=2`
			step, code, ok := commandTraceLine(fmt.Sprintf(format, verb, base, path), base)
			if !ok || code != 201 || step.Label != verb+" "+path {
				t.Fatalf("unexpected trace for %s %s: %#v", verb, path, step)
			}
		}
	}
	for _, path := range []string{"/api/v1/namespaces/shop/secrets/private-canary", "/api/v1/nodes/n/proxy", "/api/v1/namespaces/shop/pods/p/proxy/private-canary", "/api/v1/pods%2Fprivate-canary", "/api/v1/../private-canary"} {
		if safeCommandRoute(path) {
			t.Fatalf("exposed private/invalid route: %s", path)
		}
	}
}

func TestCommandPipeRedactsAcrossWriteBoundaries(t *testing.T) {
	gate := make(chan struct{})
	close(gate)
	run := commandObservation{}
	p := commandPipe{run: &run, channel: "stdout", remaining: commandOutputLimit, started: gate}
	for _, s := range []string{"normal\r", "\nAuthor", "ization: Bear", "er\npri", "vate-canary\n",
		"-----BE", "GIN CERTIFICATE-----\nprivate-canary\n-----END CERTIFICATE-----\n",
		"stringData:\n  x: private-canary\n", "rest"} {
		p.Write([]byte(s))
	}
	p.flushTail()
	out := run.output.String()
	if !strings.HasPrefix(out, "normal\n") || !strings.HasSuffix(out, "rest") || strings.Contains(out, "private-canary") {
		t.Fatalf("unsafe or incomplete output: %q", out)
	}
}

func TestCommandResultRetainsBoundedTrace(t *testing.T) {
	run := commandObservation{}
	run.step(commandStep{Label: "start"})
	for i := range commandMaxTrace * 3 {
		run.trace(commandStep{Label: fmt.Sprint(i)}, 200)
	}
	if len(run.steps) != commandMaxTrace+1 || run.steps[0].Label != "start" || run.steps[1].Label != fmt.Sprint(2*commandMaxTrace) ||
		run.count != 3*commandMaxTrace || run.lastStatus != 200 {
		t.Fatal("request trace lost its bound or the start of the command", run.steps)
	}
}

func TestCommandStreamFixtureAndNegotiation(t *testing.T) {
	a := testCommandApp()
	req := func(accept string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := streamCommandRequest(context.Background(), "http://localhost", `{"context":"__demo__","namespace":"shop","command":"kubectl get pods"}`)
		r.Header.Set("Accept", accept)
		a.ServeHTTP(w, r)
		return w
	}
	for _, accept := range []string{"application/json", "*/*", commandMediaType + ";q=0"} {
		w := req(accept)
		if w.Code != 200 || w.Header().Get("Content-Type") != "application/json" || strings.Contains(w.Body.String(), `"type":"result"`) {
			t.Fatalf("changed non-streaming response for %q: %s", accept, w.Body)
		}
	}
	w := req("application/json, " + commandMediaType + ";q=0.9")
	d := json.NewDecoder(w.Body)
	for {
		f := receiveCommandFrame(t, d)
		if f.Type == "step" && (f.Step.At != nil || strings.Contains(f.Step.Label, "process started")) {
			t.Fatal("fixture claimed a live process measurement", f.Step)
		}
		if f.Type == "result" {
			if !f.Result.Simulated || f.Result.ExitCode != nil {
				t.Fatal("fixture must be clearly simulated without process exit code")
			}
			break
		}
	}
}

func TestCommandWatchRequestDeadline(t *testing.T) {
	for _, tc := range []struct {
		cmd  string
		want string
	}{
		{"get pods", "--request-timeout=8s"},
		{"get pods --watch", "--request-timeout=0"},
		{"logs p --follow", "--request-timeout=0"},
		{"wait --for=condition=Ready pod/p", "--request-timeout=0"},
		{"rollout status deploy/red", "--request-timeout=0"},
		{"run red --image=example -- printf --watch=true", "--request-timeout=8s"},
	} {
		req := commandRequest{"test", "shop", "kubectl " + tc.cmd}
		spec, err := parseCommand(req)
		if err != nil {
			t.Fatal(tc.cmd, err)
		}
		if got := commandProcessArgs(req, spec)[1]; got != tc.want {
			t.Errorf("%s timeout: %s", tc.cmd, got)
		}
	}
}

func TestCommandOpaqueSecretProjection(t *testing.T) {
	for _, tc := range []struct {
		cmd   string
		input string
		want  bool
	}{
		{"get secrets/red -o jsonpath={.data.x}", "", true},
		{"get pods,secret -o yaml", "", true},
		{"apply -f - -o json", "apiVersion: v1\nkind: Secret\n", true},
		{"get pods -o jsonpath={.metadata.name}", "", false},
		{"get secret red -o name", "", false},
	} {
		req := commandRequest{"test", "shop", "kubectl " + tc.cmd}
		spec, err := parseCommand(req)
		if err != nil {
			t.Fatal(tc.cmd, err)
		}
		if got := commandSecretOutput(spec, tc.input); got != tc.want {
			t.Fatalf("incorrect redaction for %s", tc.cmd)
		}
	}
}
