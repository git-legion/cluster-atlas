package api

import (
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"slices"
	"testing"
)

// Verify the installed native CLI interprets our delimiter the same way as the
// parser. All discovery uses a private loopback fixture that rejects writes.
func TestNativeKubectlRunClientPreview(t *testing.T) {
	bin, err := exec.LookPath("kubectl")
	if err != nil {
		t.Skip("kubectl is optional; parser and process-double tests run everywhere")
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("unexpected write: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api":
			fmt.Fprint(w, `{"kind":"APIVersions","apiVersion":"v1","versions":["v1"]}`)
		case "/apis":
			fmt.Fprint(w, `{"kind":"APIGroupList","apiVersion":"v1","groups":[]}`)
		case "/api/v1":
			fmt.Fprint(w, `{"kind":"APIResourceList","apiVersion":"v1","groupVersion":"v1","resources":[{"name":"pods","singularName":"pod","namespaced":true,"kind":"Pod","verbs":["create","get","list"]}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	testKubeconfig(t, server.URL, base64.StdEncoding.EncodeToString(cert))
	t.Setenv("ATLAS_KUBECTL_PATH", bin)
	r := commandRequest{"test", "shop", `kubectl run example --image=example --dry-run=client -o json --command -- echo '' 'a | b' --namespace=other --image=override`}
	v := readCommand(t, testCommandApp(), r)
	var pod struct {
		Spec struct {
			Containers []struct {
				Image   string
				Command []string
			}
		}
	}
	if !v.OK || json.Unmarshal([]byte(v.Output), &pod) != nil || len(pod.Spec.Containers) != 1 {
		t.Fatalf("expected a client-side Pod preview: %#v", v)
	}
	c := pod.Spec.Containers[0]
	if c.Image != "example" || !slices.Equal(c.Command, []string{"echo", "", "a | b", "--namespace=other", "--image=override"}) {
		t.Fatalf("kubectl changed remote argv or used it as local options: %#v", c)
	}
}
