package cluster

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
)

func TestMain(m *testing.M) {
	// Tests supply their own files. Do not discover the developer's mounted
	// directory or default to a host config when a fixture expects no entries.
	os.Unsetenv("ATLAS_KUBECONFIG_DIR")
	os.Setenv("KUBECONFIG", string(os.PathListSeparator))
	os.Exit(m.Run())
}

func kubeconfig(t *testing.T, server string) {
	t.Helper()
	// No AuthInfo, token, or credentials, even dummy ones, in this file.
	data := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: test
  cluster:
    server: %s
contexts:
- name: z-context
  context: {cluster: test, namespace: restricted}
- name: a-context
  context: {cluster: test}
current-context: a-context
`, server)
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
}

func TestContextsOffline(t *testing.T) {
	kubeconfig(t, "http://127.0.0.1:1")
	got, err := Contexts()
	if err != nil || !slices.Equal(got, []string{"a-context", "z-context"}) {
		t.Fatalf("contexts: %v %v", got, err)
	}
	if _, _, err := Snapshot(context.Background(), "absent", ""); !errors.Is(err, errContextNotFound) {
		t.Fatalf("expected unknown context, got %v", err)
	}
	if _, _, err := Snapshot(context.Background(), "a-context", "../default"); err == nil {
		t.Fatal("invalid namespace accepted")
	}
}

func TestReadingConfigNeverMigratesFiles(t *testing.T) {
	kubeconfig(t, "http://127.0.0.1:1")
	home := t.TempDir()
	t.Setenv("HOME", home)
	legacy := ".kubeconfig"
	if runtime.GOOS == "windows" {
		legacy = "config"
	}
	dir := filepath.Join(home, ".kube")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, legacy), []byte("kind: Config\napiVersion: v1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	old := clientcmd.RecommendedHomeFile
	t.Cleanup(func() { clientcmd.RecommendedHomeFile = old })
	clientcmd.RecommendedHomeFile = filepath.Join(home, "must-not-be-created")
	if _, err := Contexts(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(clientcmd.RecommendedHomeFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("reading context names must not copy a kubeconfig")
	}
}

func TestDiscoveryPaginationFallbackAndSanitization(t *testing.T) {
	var preferred, secrets, pages atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Errorf("unexpected method %s", r.Method)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/prefix/api":
			fmt.Fprint(w, `{"versions":["v1"]}`)
		case "/prefix/apis":
			fmt.Fprint(w, `{"groups":[{"name":"example.test","versions":[{"version":"v1beta1"},{"version":"v1"}],"preferredVersion":{"version":"v1"}}]}`)
		case "/prefix/api/v1":
			fmt.Fprint(w, `{"groupVersion":"v1","resources":[
				{"name":"namespaces","kind":"Namespace","verbs":["list"]},
				{"name":"pods","kind":"Pod","namespaced":true,"verbs":["list"]},
				{"name":"pods/proxy","kind":"PodProxyOptions","verbs":["list"]},
				{"name":"secrets","kind":"Secret","namespaced":true,"verbs":["list"]},
				{"name":"bindings","kind":"Binding","verbs":["create"]}]}`)
		case "/prefix/apis/example.test/v1", "/prefix/apis/example.test/v1beta1":
			v := strings.TrimPrefix(r.URL.Path, "/prefix/apis/")
			fmt.Fprintf(w, `{"groupVersion":%q,"resources":[{"name":"widgets","kind":"Widget","namespaced":true,"verbs":["list"]}]}`, v)
		case "/prefix/apis/example.test/v1/widgets":
			preferred.Add(1)
			fmt.Fprint(w, `{"apiVersion":"example.test/v1","kind":"WidgetList","items":[{"metadata":{"name":"w","uid":"w1","namespace":"observed"},"spec":{"result":"MUST-NOT-ESCAPE"}}]}`)
		case "/prefix/api/v1/namespaces":
			fmt.Fprint(w, `{"apiVersion":"v1","kind":"NamespaceList","items":[{"metadata":{"name":"listed","uid":"n1"}}]}`)
		case "/prefix/api/v1/secrets":
			secrets.Add(1)
			if r.Header.Get("Accept") != metadataAccept {
				t.Error("secret payload representation was requested")
				w.WriteHeader(406)
				return
			}
			fmt.Fprint(w, `{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadataList","items":[{"metadata":{"name":"key","uid":"s1","namespace":"listed","annotations":{"kubectl.kubernetes.io/last-applied-configuration":"MUST-NOT-ESCAPE"}}}]}`)
		case "/prefix/api/v1/pods", "/prefix/api/v1/namespaces/default/pods":
			http.Error(w, "MUST-NOT-ESCAPE", http.StatusForbidden)
		case "/prefix/api/v1/namespaces/observed/pods", "/prefix/api/v1/namespaces/restricted/pods":
			ns := strings.Split(r.URL.Path, "/")[5]
			fmt.Fprintf(w, `{"apiVersion":"v1","kind":"PodList","items":[{"metadata":{"name":"p","namespace":%q,"uid":%q}}]}`, ns, ns)
		case "/prefix/api/v1/namespaces/listed/pods":
			pages.Add(1)
			if r.URL.Query().Get("limit") == "" {
				t.Error("unbounded collection request")
			}
			switch r.URL.Query().Get("continue") {
			case "":
				fmt.Fprint(w, `{"apiVersion":"v1","kind":"PodList","metadata":{"continue":"next+page=="},"items":[
					{"metadata":{"name":"p1","uid":"p1","namespace":"listed","labels":{"app":"web","api-key":"MUST-NOT-ESCAPE"},
					 "annotations":{"anything":"MUST-NOT-ESCAPE"},"managedFields":[{"fieldsV1":{"MUST-NOT-ESCAPE":{}}}]},
					 "spec":{"containers":[{"name":"c","args":["MUST-NOT-ESCAPE"],"env":[{"name":"KEY","value":"MUST-NOT-ESCAPE"},{"name":"OTHER","valueFrom":{"secretKeyRef":{"name":"key","key":"field"}}}]}]}}]}`)
			case "next+page==":
				fmt.Fprint(w, `{"apiVersion":"v1","kind":"PodList","items":[{"metadata":{"name":"p2","uid":"p2","namespace":"listed"}},{"metadata":{"namespace":"listed"}}]}`)
			default:
				t.Error("corrupt continuation token")
			}
		default:
			t.Errorf("unexpected API request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	kubeconfig(t, server.URL+"/prefix")
	objects, warnings, err := Snapshot(context.Background(), "a-context", "")
	if err != nil || len(objects) != 7 || len(warnings) != 2 {
		t.Fatalf("got %d objects, warnings=%v, error=%v", len(objects), warnings, err)
	}
	if secrets.Load() != 1 || preferred.Load() != 1 || pages.Load() != 2 {
		t.Fatal("did not see the expected metadata-only, preferred-version and paginated reads")
	}
	if got := strings.Join(warnings, "\n"); !strings.Contains(got, "1 failed namespace reads") || !strings.Contains(got, "1 invalid") {
		t.Fatalf("incomplete coverage not reported: %s", got)
	}
	for _, m := range objects {
		if metaString(m, "uid") == "" || m["apiVersion"] == nil || m["kind"] == nil {
			t.Fatal("object missing identity")
		}
	}
	encoded, err := json.Marshal(objects)
	if err != nil {
		t.Fatal(err)
	}
	s := string(encoded)
	if strings.Contains(s, "MUST-NOT-ESCAPE") || strings.Contains(strings.Join(warnings, ""), "MUST-NOT-ESCAPE") {
		t.Fatal("sensitive field escaped redaction")
	}
	for _, want := range []string{`"value":"[REDACTED]"`, `"secretKeyRef":{"key":"field","name":"key"}`, `"kind":"Secret"`, `"kind":"Widget"`, `"app":"web"`} {
		if !strings.Contains(s, want) {
			t.Errorf("expected preserved manifest field: %s", want)
		}
	}
}

func TestExplicitNamespaceAndFailures(t *testing.T) {
	for _, tc := range []struct {
		name        string
		status      int
		payload     string
		wantFailure bool
	}{
		{"empty", 200, `{"kind":"PartialObjectMetadataList","apiVersion":"meta.k8s.io/v1","items":[]}`, false},
		{"empty-metadata-null", 200, `{"kind":"PartialObjectMetadataList","apiVersion":"meta.k8s.io/v1","metadata":{"resourceVersion":"42"},"items":null}`, false},
		{"denied", 403, "MUST-NOT-ESCAPE", true},
		{"no-metadata-support", 406, "MUST-NOT-ESCAPE", true},
		{"ignored-metadata-negotiation", 200, `{"kind":"SecretList","apiVersion":"v1","items":[{"data":{"key":"MUST-NOT-ESCAPE"}}]}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api":
					fmt.Fprint(w, `{"versions":["v1"]}`)
				case "/apis":
					fmt.Fprint(w, `{"groups":[]}`)
				case "/api/v1":
					fmt.Fprint(w, `{"groupVersion":"v1","resources":[{"name":"secrets","kind":"Secret","namespaced":true,"verbs":["list"]}]}`)
				case "/api/v1/namespaces/private/secrets":
					if r.Header.Get("Accept") != metadataAccept || r.Method != "GET" {
						t.Error("unsafe Secret request")
					}
					requests.Add(1)
					w.WriteHeader(tc.status)
					fmt.Fprint(w, tc.payload)
				default:
					t.Errorf("unexpected access to %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			kubeconfig(t, server.URL)
			got, warnings, err := Snapshot(context.Background(), "a-context", "private")
			if len(got) != 0 || requests.Load() != 1 || (err != nil) != tc.wantFailure {
				t.Fatalf("objects=%d requests=%d error=%v", len(got), requests.Load(), err)
			}
			if strings.Contains(fmt.Sprint(err, warnings), "MUST-NOT-ESCAPE") {
				t.Fatal("API response body leaked")
			}
		})
	}
}
