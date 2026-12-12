package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"cluster-atlas/internal/cluster"
	"github.com/gorilla/websocket"
	"k8s.io/client-go/tools/remotecommand"
)

const terminalURL = "/api/playground/terminal?context=test&namespace=storefront&pod=pod&container=api&shell=sh"

func wsTerminal(t *testing.T, run terminalRunner) *httptest.Server {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	a := &App{ctx: ctx}
	s := httptest.NewServer(a.terminalHandler(run))
	t.Cleanup(func() { cancel(); s.Close() })
	return s
}

func terminalDial(t *testing.T, server *httptest.Server, path string) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+path, http.Header{"Origin": {server.URL}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	if err = c.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	return c
}
func readTerminalEvent(t *testing.T, c *websocket.Conn) terminalEvent {
	t.Helper()
	var v terminalEvent
	if err := c.ReadJSON(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestTerminalOriginAndScope(t *testing.T) {
	run := func(context.Context, cluster.TerminalTarget, remotecommand.StreamOptions) (int, error) {
		t.Error("rejected handshake reached executor")
		return 0, nil
	}
	s := wsTerminal(t, run)
	for _, origins := range [][]string{nil, {""}, {"null"}, {"https" + strings.TrimPrefix(s.URL, "http")}, {s.URL + "/"}, {s.URL + "?q"}, {s.URL + "#x"}, {"http://other.example"}, {s.URL, s.URL}} {
		_, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.URL, "http")+terminalURL, http.Header{"Origin": origins})
		if err == nil || resp == nil || resp.StatusCode != 403 {
			t.Fatalf("unexpected result for origin %q: %#v %v", origins, resp, err)
		}
		resp.Body.Close()
	}
	for _, target := range []string{terminalURL + "&cmd=id", terminalURL + "&uid=u&cmd=id", terminalURL + "&uid=", terminalURL + "&uid=a&uid=b", terminalURL + "&uid=" + strings.Repeat("x", 129), terminalURL + "&shell=bash", strings.Replace(terminalURL, "namespace=storefront", "namespace=", 1), strings.Replace(terminalURL, "shell=sh", "shell=fish", 1), strings.Replace(terminalURL, "pod=pod", "pod=pod%2Flog", 1)} {
		_, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.URL, "http")+target, http.Header{"Origin": {s.URL}})
		if err == nil || resp == nil || resp.StatusCode != 400 {
			t.Fatalf("unexpected result for invalid query: %#v %v", resp, err)
		}
		resp.Body.Close()
	}
	req := httptest.NewRequest("GET", "http://attacker.example"+terminalURL, nil)
	req.Header.Set("Origin", "http://attacker.example")
	if playgroundOrigin(req) {
		t.Fatal("allowed non-loopback origin")
	}
	req = httptest.NewRequest("GET", "https://[::1]:8000"+terminalURL, nil)
	req.Header.Set("Origin", "https://[::1]:8000")
	if !playgroundOrigin(req) {
		t.Fatal("rejected matching IPv6 TLS origin")
	}
	req.Header.Set("Origin", "http://[::1]:8000")
	if playgroundOrigin(req) {
		t.Fatal("allowed mixed-scheme origin")
	}
	r, err := http.NewRequest("GET", s.URL+terminalURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Origin", s.URL)
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 400 {
		t.Fatal("ordinary GET was not rejected")
	}
}

func TestTerminalUIDHandshake(t *testing.T) {
	const pod = `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"pod","namespace":"storefront","uid":"current"},"spec":{"containers":[{"name":"api"}]},"status":{"phase":"Running","containerStatuses":[{"name":"api","state":{"running":{}}}]}}`
	for _, tc := range []struct {
		name, query, body, message string
		posts                      int32
	}{
		{"replaced", "&uid=previous", pod, "identity no longer matches", 0},
		{"missing upstream UID", "&uid=previous", strings.Replace(pod, `,"uid":"current"`, "", 1), "identity no longer matches", 0},
		{"matching", "&uid=current", pod, "create pods/exec", 1},
		{"legacy", "", pod, "create pods/exec", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var gets, posts atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == "GET" && r.URL.RequestURI() == "/api/v1/namespaces/storefront/pods/pod":
					gets.Add(1)
					io.WriteString(w, tc.body)
				case r.Method == "POST" && r.URL.Path == "/api/v1/namespaces/storefront/pods/pod/exec" && !r.URL.Query().Has("uid"):
					posts.Add(1)
					http.Error(w, "private upstream denial", http.StatusForbidden)
				default:
					t.Errorf("unexpected request %s %s", r.Method, r.URL)
					w.WriteHeader(404)
				}
			}))
			defer upstream.Close()
			testKubeconfig(t, upstream.URL, "")
			c := terminalDial(t, wsTerminal(t, cluster.PodTerminal), terminalURL+tc.query)
			e := readTerminalEvent(t, c)
			if e.Type != "error" || !strings.Contains(e.Message, tc.message) || strings.Contains(e.Message, "private") || gets.Load() != 1 || posts.Load() != tc.posts {
				t.Fatalf("got %+v after %d GETs, %d exec POSTs", e, gets.Load(), posts.Load())
			}
		})
	}
}

func TestTerminalInteractiveProtocol(t *testing.T) {
	s := wsTerminal(t, func(ctx context.Context, target cluster.TerminalTarget, ioSet remotecommand.StreamOptions) (int, error) {
		if target.Pod != "pod" || ioSet.Stderr != nil || !ioSet.Tty {
			t.Error("wrong target/TTY options")
		}
		// Quiet process: turn ready on stdin polling, without waiting for output.
		b := make([]byte, len("hello\r"))
		if _, err := io.ReadFull(ioSet.Stdin, b); err != nil || string(b) != "hello\r" {
			t.Errorf("wrong stdin %q %v", b, err)
		}
		size := ioSet.TerminalSizeQueue.Next()
		if size == nil || size.Width != 101 || size.Height != 40 {
			t.Errorf("unexpected resize: %v", size)
		}
		for _, p := range [][]byte{{'x', 0xf0}, {0x9f, 0x98}, {0x80, 'z', 0xff, 0xe2}} {
			if _, err := ioSet.Stdout.Write(p); err != nil {
				return 0, err
			}
		}
		return 17, nil
	})
	c := terminalDial(t, s, terminalURL)
	if e := readTerminalEvent(t, c); e.Type != "ready" {
		t.Fatal(e)
	}
	if err := c.WriteJSON(map[string]any{"type": "input", "data": "hello\r"}); err != nil {
		t.Fatal(err)
	}
	if err := c.WriteJSON(map[string]any{"type": "resize", "cols": 101, "rows": 40}); err != nil {
		t.Fatal(err)
	}
	var text strings.Builder
	for {
		e := readTerminalEvent(t, c)
		switch e.Type {
		case "output":
			text.WriteString(e.Data)
		case "exit":
			if e.Code == nil || *e.Code != 17 || text.String() != "x😀z��" {
				t.Fatalf("bad exit/output: %v %q", e, text.String())
			}
			return
		default:
			t.Fatal(e)
		}
	}
}

func TestTerminalNeverReadyOnSetupFailure(t *testing.T) {
	for _, tc := range []struct {
		err     error
		message string
	}{
		{errors.New("secret token or private address"), "The terminal connection failed."},
		{cluster.TerminalError("Kubernetes denied this terminal (create pods/exec)."), "Kubernetes denied this terminal (create pods/exec)."},
	} {
		s := wsTerminal(t, func(context.Context, cluster.TerminalTarget, remotecommand.StreamOptions) (int, error) {
			return 0, tc.err
		})
		c := terminalDial(t, s, terminalURL)
		if e := readTerminalEvent(t, c); e.Type != "error" || e.Message != tc.message {
			t.Fatal(e)
		}
		c.Close()
	}
}

func TestTerminalDisconnectUnblocksStreams(t *testing.T) {
	done := make(chan struct{})
	s := wsTerminal(t, func(ctx context.Context, _ cluster.TerminalTarget, streams remotecommand.StreamOptions) (int, error) {
		results := make(chan bool, 2)
		go func() { b := make([]byte, 1); _, err := streams.Stdin.Read(b); results <- errors.Is(err, io.EOF) }()
		go func() { results <- streams.TerminalSizeQueue.Next() == nil }()
		<-ctx.Done()
		if !<-results || !<-results {
			t.Error("stdin/resize not closed")
		}
		close(done)
		return 0, ctx.Err()
	})
	c := terminalDial(t, s, terminalURL)
	if e := readTerminalEvent(t, c); e.Type != "ready" {
		t.Fatal(e)
	}
	c.Close()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("disconnect did not cancel executor")
	}
}

func TestTerminalCapacityAndInvalidFrames(t *testing.T) {
	s := wsTerminal(t, func(ctx context.Context, _ cluster.TerminalTarget, streams remotecommand.StreamOptions) (int, error) {
		_, err := io.Copy(io.Discard, streams.Stdin)
		return 0, err
	})
	var clients []*websocket.Conn
	for i := 0; i < terminalSessions; i++ {
		c := terminalDial(t, s, terminalURL)
		if e := readTerminalEvent(t, c); e.Type != "ready" {
			t.Fatal(e)
		}
		clients = append(clients, c)
	}
	_, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.URL, "http")+terminalURL, http.Header{"Origin": {s.URL}})
	if err == nil || resp == nil || resp.StatusCode != 429 {
		t.Fatal("missing session cap")
	}
	resp.Body.Close()
	for i, frame := range []string{`{"type":"resize","cols":0,"rows":20}`, `{"type":"input"}`, `{"type":"input","data":"x"}{}`, `{"type":"cmd","data":"x"}`} {
		c := clients[i]
		if err := c.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
			t.Fatal(err)
		}
		if e := readTerminalEvent(t, c); e.Type != "error" || e.Message != errTerminalInput.Error() {
			t.Fatal(e)
		}
		if _, _, err := c.ReadMessage(); !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
			t.Fatalf("expected graceful close, got %v", err)
		}
	}
	// A rejected/closed session does not occupy a slot indefinitely.
	c := terminalDial(t, s, terminalURL)
	if e := readTerminalEvent(t, c); e.Type != "ready" {
		t.Fatal(e)
	}
	if err := c.WriteJSON(map[string]string{"type": "input", "data": strings.Repeat("x", terminalFrame)}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := c.ReadMessage(); !websocket.IsCloseError(err, websocket.CloseMessageTooBig) {
		t.Fatalf("expected frame-size close, got %v", err)
	}
}

func TestTerminalDemoSelectionAndFixture(t *testing.T) {
	t.Setenv("KUBECONFIG", t.TempDir()+"/absent")
	s := httptest.NewServer(app(t, nil))
	defer s.Close()
	path := strings.NewReplacer("context=test", "context="+Demo, "pod=pod", "pod="+demoReadyPod).Replace(terminalURL)
	for _, bad := range []string{path + "&uid=replaced", strings.Replace(path, "storefront", "staging", 1), strings.Replace(path, demoReadyPod, demoBackoffPod, 1), strings.Replace(path, "container=api", "container=other", 1)} {
		c := terminalDial(t, s, bad)
		if e := readTerminalEvent(t, c); e.Type != "error" || !strings.Contains(e.Message, "Demo fixture") {
			t.Fatal(e)
		}
		c.Close()
	}
	c := terminalDial(t, s, path+"&uid="+demoUIDPrefix+"4")
	if e := readTerminalEvent(t, c); e.Type != "ready" {
		t.Fatal(e)
	}
	if e := readTerminalEvent(t, c); e.Type != "output" || !strings.Contains(e.Data, "simulated sh") {
		t.Fatal(e)
	}
	if err := c.WriteJSON(map[string]string{"type": "input", "data": "echo hello demo\r\npwd\rnot-a-program\rwhoami\rexit\r"}); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for {
		e := readTerminalEvent(t, c)
		if e.Type == "exit" {
			if e.Code == nil || *e.Code != 0 {
				t.Fatal(e)
			}
			break
		}
		if e.Type != "output" {
			t.Fatal(e)
		}
		b.WriteString(e.Data)
	}
	for _, text := range []string{"\r\nhello demo\r\n", "\r\n/app\r\n", "unknown command", "\r\ndemo\r\n"} {
		if !strings.Contains(b.String(), text) {
			t.Fatalf("missing fixture response %q", text)
		}
	}
}
