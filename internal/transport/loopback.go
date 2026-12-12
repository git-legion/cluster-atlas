// Package transport adapts a host kubeconfig for the local Docker runtime.
package transport

import (
	"net"
	"net/url"
	"os"
	"strings"

	"k8s.io/client-go/rest"
)

// HostLoopback changes only the dial destination of a host-loopback API URL.
// The original TLS identity and CA are retained. The host file is never edited.
func HostLoopback(cfg *rest.Config) {
	if os.Getenv("ATLAS_HOST_LOOPBACK") != "1" {
		return
	}
	u, err := url.Parse(cfg.Host)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return
	}
	name := u.Hostname()
	if !strings.EqualFold(name, "localhost") && !net.ParseIP(name).IsLoopback() {
		return
	}
	port := u.Port()
	u.Host = "host.docker.internal"
	if port != "" {
		u.Host = net.JoinHostPort(u.Host, port)
	}
	if u.Scheme == "https" && cfg.TLSClientConfig.ServerName == "" {
		cfg.TLSClientConfig.ServerName = name
	}
	cfg.Host = u.String()
}
