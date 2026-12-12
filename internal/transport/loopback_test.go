package transport

import (
	"testing"

	"k8s.io/client-go/rest"
)

func TestDockerAPIEndpointKeepsTLSIdentity(t *testing.T) {
	for _, tt := range []struct{ on, host, sni, wantHost, wantSNI string }{
		{"1", "https://127.0.0.1:6443", "", "https://host.docker.internal:6443", "127.0.0.1"},
		{"1", "https://[::1]:6443/prefix", "", "https://host.docker.internal:6443/prefix", "::1"},
		{"1", "https://localhost", "api.internal", "https://host.docker.internal", "api.internal"},
		{"1", "https://example.test:6443", "", "https://example.test:6443", ""},
		{"0", "https://localhost:7443", "", "https://localhost:7443", ""},
	} {
		t.Setenv("ATLAS_HOST_LOOPBACK", tt.on)
		cfg := &rest.Config{Host: tt.host, TLSClientConfig: rest.TLSClientConfig{ServerName: tt.sni, CAData: []byte("existing CA")}}
		HostLoopback(cfg)
		if cfg.Host != tt.wantHost || cfg.ServerName != tt.wantSNI || cfg.Insecure || string(cfg.CAData) != "existing CA" {
			t.Errorf("%s -> %s (%s)", tt.host, cfg.Host, cfg.ServerName)
		}
	}
}
