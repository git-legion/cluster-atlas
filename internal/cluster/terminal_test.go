package cluster

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/util/httpstream"
	"k8s.io/apimachinery/pkg/util/httpstream/spdy"
	kstream "k8s.io/apimachinery/pkg/util/remotecommand"
	"k8s.io/client-go/tools/remotecommand"
)

const runningPod = `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"pod","namespace":"shop","uid":"pod-uid"},"spec":{"containers":[{"name":"app"}]},"status":{"phase":"Running","containerStatuses":[{"name":"app","state":{"running":{}}}]}}`

var terminalTarget = TerminalTarget{Context: "a-context", Namespace: "shop", Pod: "pod", Container: "app", Shell: "bash"}

func TestPodTerminalMissingCredentialProvider(t *testing.T) {
	s := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("unauthenticated request reached the API server")
	}))
	defer s.Close()
	config := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters: [{name: c, cluster: {server: %s}}]
contexts: [{name: a-context, context: {cluster: c, user: u}}]
users:
- name: u
  user:
    exec: {apiVersion: client.authentication.k8s.io/v1, command: unused-test-executable, interactiveMode: Never}
`, s.URL)
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	if _, err := PodTerminal(context.Background(), terminalTarget, remotecommand.StreamOptions{}); err == nil || strings.Contains(err.Error(), "unused-test-executable") {
		t.Fatal("missing credential provider did not produce a sanitized failure", err)
	}
}

func TestPodTerminalValidatesObjectAndRBAC(t *testing.T) {
	const private = "private-upstream-body"
	for _, tc := range []struct {
		name, body string
		get, post  int
		want       string
		allowPost  bool
	}{
		{"get forbidden", private, 403, 0, "get pods", false},
		{"get not found", private, 404, 0, "not found", false},
		{"identity", strings.Replace(runningPod, `"shop"`, `"other"`, 1), 200, 0, "identity", false},
		{"kind", strings.Replace(runningPod, `"Pod"`, `"Secret"`, 1), 200, 0, "identity", false},
		{"phase", strings.Replace(runningPod, `"Running"`, `"Pending"`, 1), 200, 0, "must be running", false},
		{"terminating", strings.Replace(runningPod, `"namespace":"shop"`, `"namespace":"shop","deletionTimestamp":"2026-01-02T03:04:05Z"`, 1), 200, 0, "must be running", false},
		{"undeclared", strings.Replace(runningPod, `"name":"app"`, `"name":"different"`, 1), 200, 0, "must be running", false},
		{"waiting", strings.Replace(runningPod, `"running":{}`, `"waiting":{}`, 1), 200, 0, "must be running", false},
		{"not current", strings.Replace(runningPod, `"state"`, `"lastState"`, 1), 200, 0, "must be running", false},
		{"exec forbidden", runningPod, 200, 403, "create pods/exec", true},
		{"running init", strings.NewReplacer(`"containers"`, `"initContainers"`, `"containerStatuses"`, `"initContainerStatuses"`).Replace(runningPod), 200, 403, "create pods/exec", true},
		{"running ephemeral", strings.NewReplacer(`"containers"`, `"ephemeralContainers"`, `"containerStatuses"`, `"ephemeralContainerStatuses"`).Replace(runningPod), 200, 403, "create pods/exec", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var exec atomic.Bool
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == "GET" && r.URL.Path == "/prefix/api/v1/namespaces/shop/pods/pod" && r.URL.RawQuery == "":
					w.WriteHeader(tc.get)
					io.WriteString(w, tc.body)
				case r.Method == "POST" && r.URL.Path == "/prefix/api/v1/namespaces/shop/pods/pod/exec" && tc.allowPost:
					exec.Store(true)
					want := url.Values{"command": {"/bin/bash"}, "container": {"app"}, "tty": {"true"}, "stdin": {"true"}, "stdout": {"true"}}
					if !reflect.DeepEqual(r.URL.Query(), want) {
						t.Error("wrong exec parameters", r.URL.RawQuery)
					}
					w.WriteHeader(tc.post)
					io.WriteString(w, private)
				default:
					t.Errorf("unexpected request %s %s", r.Method, r.URL)
					w.WriteHeader(404)
				}
			}))
			defer s.Close()
			kubeconfig(t, s.URL+"/prefix")
			_, err := PodTerminal(context.Background(), terminalTarget, remotecommand.StreamOptions{})
			if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), private) || tc.allowPost != exec.Load() {
				t.Fatalf("exec=%v err=%v", exec.Load(), err)
			}
		})
	}
}

func TestPodTerminalNoRedirectOrHungUpgrade(t *testing.T) {
	sink := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("followed exec redirect"); w.WriteHeader(403) }))
	defer sink.Close()
	for _, hang := range []bool{false, true} {
		t.Run(fmt.Sprint("hang=", hang), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "GET" {
					io.WriteString(w, runningPod)
					return
				}
				if !hang {
					http.Redirect(w, r, sink.URL, http.StatusTemporaryRedirect)
					return
				}
				cancel()
				select {
				case <-r.Context().Done():
				case <-time.After(2 * time.Second):
					t.Error("stalled upgrade wasn't canceled")
				}
			}))
			defer s.Close()
			kubeconfig(t, s.URL)
			if _, err := PodTerminal(ctx, terminalTarget, remotecommand.StreamOptions{}); err == nil {
				t.Fatal("expected exec failure")
			}
		})
	}
}

type terminalTestSize bool

func (s *terminalTestSize) Next() *remotecommand.TerminalSize {
	if *s {
		return nil
	}
	*s = true
	return &remotecommand.TerminalSize{Width: 99, Height: 30}
}

// Exercise the real client-go remotecommand/SPDY negotiation against a local
// in-process protocol peer, including TTY channel framing and nonzero exit.
func TestPodTerminalKubernetesStreams(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer local-fixture" {
			t.Error("selected identity was not used")
			w.WriteHeader(403)
			return
		}
		if r.Method == "GET" {
			io.WriteString(w, runningPod)
			return
		}
		if r.Method != "POST" {
			t.Error("unexpected method")
			w.WriteHeader(405)
			return
		}
		if _, err := httpstream.Handshake(r, w, []string{kstream.StreamProtocolV4Name}); err != nil {
			t.Error(err)
			return
		}
		type pending struct {
			stream httpstream.Stream
			reply  <-chan struct{}
		}
		accepted := make(chan pending, 4)
		conn := spdy.NewResponseUpgrader().UpgradeResponse(w, r, func(s httpstream.Stream, reply <-chan struct{}) error { accepted <- pending{s, reply}; return nil })
		if conn == nil {
			t.Error("upgrade failed")
			return
		}
		defer conn.Close()
		stop := context.AfterFunc(ctx, func() { conn.Close() })
		defer stop()
		streams := map[string]httpstream.Stream{}
		for len(streams) < 4 {
			select {
			case st := <-accepted:
				select {
				case <-st.reply:
				case <-ctx.Done():
					return
				}
				streams[st.stream.Headers().Get("streamType")] = st.stream
			case <-ctx.Done():
				return
			}
		}
		for _, name := range []string{"stdin", "stdout", "error", "resize"} {
			if streams[name] == nil {
				t.Errorf("missing stream %s", name)
				return
			}
		}
		var resize remotecommand.TerminalSize
		if err := json.NewDecoder(streams["resize"]).Decode(&resize); err != nil || resize.Width != 99 || resize.Height != 30 {
			t.Errorf("bad size %v %v", resize, err)
			return
		}
		p := make([]byte, 5)
		if _, err := io.ReadFull(streams["stdin"], p); err != nil || string(p) != "hello" {
			t.Errorf("bad stdin %q %v", p, err)
			return
		}
		io.WriteString(streams["stdout"], "remote output")
		streams["stdout"].Close()
		io.WriteString(streams["error"], `{"metadata":{},"status":"Failure","reason":"NonZeroExitCode","details":{"causes":[{"reason":"ExitCode","message":"9"}]}}`)
		streams["error"].Close()
		select {
		case <-conn.CloseChan():
		case <-ctx.Done():
		}
	}))
	defer s.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.Certificate().Raw})
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "ca.crt"), ca, 0600); err != nil {
		t.Fatal(err)
	}
	config := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters: [{name: c, cluster: {server: %s, certificate-authority: ca.crt}}]
contexts: [{name: a-context, context: {cluster: c, user: u}}]
users: [{name: u, user: {token: local-fixture}}]
`, s.URL)
	path := filepath.Join(dir, "terminal.yaml")
	if err := os.WriteFile(path, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", filepath.Join(dir, "absent"))
	t.Setenv("ATLAS_KUBECONFIG_DIR", dir)
	t.Setenv("ATLAS_HOST_LOOPBACK", "0")
	var out bytes.Buffer
	var size terminalTestSize
	target := terminalTarget
	target.UID = "pod-uid"
	code, err := PodTerminal(ctx, target, remotecommand.StreamOptions{Stdin: strings.NewReader("hello"), Stdout: &out, TerminalSizeQueue: &size})
	if err != nil || code != 9 || out.String() != "remote output" {
		t.Fatalf("code=%d output=%q error=%v", code, out.String(), err)
	}
}
