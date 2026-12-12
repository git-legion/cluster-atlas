package cluster

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestCommandEndpointOnlyTrustedLoopbackOverrides(t *testing.T) {
	t.Setenv("ATLAS_HOST_LOOPBACK", "1")
	path := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", path)
	for _, tt := range []struct {
		server, tlsName, expected string
		flags                     []string
	}{
		{"https://127.0.0.1:6443/prefix", "", "https://host.docker.internal:6443/prefix", []string{"--server=https://host.docker.internal:6443/prefix", "--tls-server-name=127.0.0.1"}},
		{"https://localhost:6443", "kube.internal", "https://host.docker.internal:6443", []string{"--server=https://host.docker.internal:6443", "--tls-server-name=kube.internal"}},
		{"https://example.test", "", "https://example.test", nil},
		{"https://x:pass@example.test", "", "", nil},
		{"https://example.test?token=x", "", "", nil},
		{"file:///tmp/test", "", "", nil},
	} {
		data := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters: [{name: lab, cluster: {server: %q, tls-server-name: %q}}]
contexts: [{name: test, context: {cluster: lab, user: test}}]
users: [{name: test, user: {token: private-canary}}]
`, tt.server, tt.tlsName)
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		target, err := CommandEndpoint("test")
		if tt.expected == "" {
			if err == nil {
				t.Error("unsafe server accepted")
			}
			continue
		}
		if err != nil || target.Base.String() != tt.expected || !slices.Equal(target.Overrides, tt.flags) || target.Kubeconfig != path {
			t.Fatalf("server=%s base=%v flags=%v err=%v", tt.server, target.Base, target.Overrides, err)
		}
		after, err := os.ReadFile(path)
		if err != nil || string(after) != data {
			t.Fatal("modified trusted kubeconfig")
		}
	}
}
