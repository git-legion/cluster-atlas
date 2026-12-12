// Package cluster reads Kubernetes inventories. It neither persists objects
// nor exposes the client configuration, raw API errors, or raw manifests.
package cluster

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"cluster-atlas/internal/cluster/configfiles"
	"cluster-atlas/internal/transport"
	kjson "k8s.io/apimachinery/pkg/util/json"
	"k8s.io/apimachinery/pkg/util/validation"
	_ "k8s.io/client-go/plugin/pkg/client/auth/oidc" // Support OIDC kubeconfigs without persisting refreshed credentials.
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

const (
	requestTimeout  = 12 * time.Second
	snapshotTimeout = 90 * time.Second
	pageSize        = "200"
	maxPageBytes    = 64 << 20
	workers         = 6
	metadataAccept  = "application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1"
)

var errContextNotFound = errors.New("Kubernetes context not found in local kubeconfig")

// Contexts returns only sorted context names. This does not connect to a
// cluster, resolve credentials, or execute an authentication plugin.
func Contexts() ([]string, error) {
	config, _, err := configfiles.Load()
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(config.Contexts))
	for name := range config.Contexts {
		names = append(names, name)
	}
	slices.Sort(names)
	return names, nil
}

// Snapshot returns sanitized unstructured objects, nonfatal coverage warnings,
// and a fatal error when no inventory could be read. An empty namespace means
// all accessible namespaces. Cluster-scoped resources remain visible in either
// scope, so a namespaced object can still resolve its cluster-scoped references.
func Snapshot(ctx context.Context, contextName, namespace string) ([]map[string]any, []string, error) {
	if namespace != "" && !validNamespace(namespace) {
		return nil, nil, errors.New("invalid Kubernetes namespace")
	}
	r, known, err := contextReader(contextName)
	if err != nil {
		return nil, nil, err
	}
	return r.inventory(ctx, namespace, known)
}

func contextReader(contextName string) (*reader, map[string]bool, error) {
	config, _, err := configfiles.Load()
	if err != nil {
		return nil, nil, err
	}
	selected := config.Contexts[contextName]
	if contextName == "" || selected == nil {
		return nil, nil, errContextNotFound
	}
	cfg, err := clientcmd.NewNonInteractiveClientConfig(*config, contextName, &clientcmd.ConfigOverrides{}, nil).ClientConfig()
	if err != nil {
		return nil, nil, errors.New("could not configure selected Kubernetes context")
	}
	cfg.AuthConfigPersister = nil // client-go substitutes its no-op persister.
	transport.HostLoopback(cfg)
	base, _, err := rest.DefaultServerUrlFor(cfg)
	if err != nil {
		return nil, nil, errors.New("invalid Kubernetes server address")
	}
	httpClient, err := rest.HTTPClientFor(cfg)
	if err != nil {
		return nil, nil, errors.New("could not configure Kubernetes API transport")
	}
	// HTTPClientFor may return http.DefaultClient. Do not mutate it or
	// forward an authenticated request to a redirect destination.
	client := *httpClient
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	known := map[string]bool{"default": true}
	for _, entry := range config.Contexts {
		if entry != nil && entry.Cluster == selected.Cluster && validNamespace(entry.Namespace) {
			known[entry.Namespace] = true
		}
	}
	return &reader{base, &client}, known, nil
}

func validNamespace(s string) bool { return len(validation.IsDNS1123Label(s)) == 0 }

type reader struct {
	base   *url.URL
	client *http.Client
}

type httpStatus int

func (s httpStatus) Error() string {
	return fmt.Sprintf("HTTP %d %s", int(s), http.StatusText(int(s)))
}

// openGET is the only network operation. Callers bound the context and close
// the body. Never echo URLs, config errors, or raw transport errors.
func (r *reader) openGET(ctx context.Context, path string, q url.Values, accept string) (*http.Response, error) {
	u := *r.base
	u.Path = strings.TrimSuffix(u.Path, "/") + path
	u.RawPath, u.RawQuery, u.Fragment = "", q.Encode(), ""
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, errors.New("invalid Kubernetes request")
	}
	req.Header.Set("Accept", accept)
	req.Header.Set("User-Agent", "cluster-atlas/read-only")
	resp, err := r.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("Kubernetes API connection or authentication failed")
	}
	return resp, nil
}

func (r *reader) get(ctx context.Context, path string, q url.Values, accept string, result any) error {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	return r.getJSON(ctx, path, q, accept, result, maxPageBytes)
}

func (r *reader) getJSON(ctx context.Context, path string, q url.Values, accept string, result any, limit int64) error {
	resp, err := r.openGET(ctx, path, q, accept)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return httpStatus(resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New("Kubernetes API response interrupted")
	}
	if int64(len(b)) > limit {
		return errors.New("Kubernetes API response exceeded page size limit")
	}
	if err := kjson.Unmarshal(b, result); err != nil {
		return errors.New("invalid Kubernetes API response")
	}
	return nil
}
