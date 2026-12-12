package cluster

import (
	"errors"
	"net/url"
	"strings"

	"cluster-atlas/internal/cluster/configfiles"
	"cluster-atlas/internal/transport"
	"k8s.io/client-go/rest"
)

// KubectlTarget is private to the server process, never an API payload.
type KubectlTarget struct {
	Base       *url.URL
	Overrides  []string
	Kubeconfig string // path list for this invocation's environment
}

// CommandEndpoint resolves an existing context from the same trusted config
// as inventory. kubectl loads its credentials itself; none are put in argv.
// The URL is private: use it only to recognize/redact paths in client traces.
func CommandEndpoint(name string) (KubectlTarget, error) {
	raw, paths, err := configfiles.Load()
	if err != nil {
		return KubectlTarget{}, err
	}
	selected := raw.Contexts[name]
	if name == "" || selected == nil || raw.Clusters[selected.Cluster] == nil {
		return KubectlTarget{}, errContextNotFound
	}
	server := raw.Clusters[selected.Cluster]
	cfg := &rest.Config{Host: server.Server, TLSClientConfig: rest.TLSClientConfig{ServerName: server.TLSServerName}}
	transport.HostLoopback(cfg)
	u, err := url.Parse(cfg.Host)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil ||
		u.RawQuery != "" || u.Fragment != "" || strings.Contains(u.Path, "\\") {
		return KubectlTarget{}, errors.New("invalid Kubernetes server address")
	}
	var args []string
	if cfg.Host != server.Server {
		args = append(args, "--server="+cfg.Host)
		if cfg.ServerName != "" {
			args = append(args, "--tls-server-name="+cfg.ServerName)
		}
	}
	return KubectlTarget{Base: u, Overrides: args, Kubeconfig: paths}, nil
}
