// Package changes uses optional metadata-only watches as refresh hints. Lists
// remain authoritative, including when watch verbs are forbidden or expire.
package changes

import (
	"context"
	"sync"
	"time"

	"cluster-atlas/internal/cluster/configfiles"
	"cluster-atlas/internal/transport"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/tools/clientcmd"
)

func Watch(ctx context.Context, name, ns string, changed func()) {
	config, _, err := configfiles.Load()
	if err != nil || config.Contexts[name] == nil {
		return
	}
	cfg, err := clientcmd.NewNonInteractiveClientConfig(*config, name, &clientcmd.ConfigOverrides{}, nil).ClientConfig()
	if err != nil {
		return
	}
	transport.HostLoopback(cfg)
	cfg.AuthConfigPersister = nil
	client, err := metadata.NewForConfig(cfg)
	if err != nil {
		return
	}
	var wg sync.WaitGroup
	for _, gvr := range []schema.GroupVersionResource{
		{Version: "v1", Resource: "pods"},
		{Version: "v1", Resource: "services"},
		{Version: "v1", Resource: "events"},
		{Group: "apps", Version: "v1", Resource: "deployments"},
		{Group: "apps", Version: "v1", Resource: "statefulsets"},
		{Group: "apps", Version: "v1", Resource: "replicasets"},
		{Group: "discovery.k8s.io", Version: "v1", Resource: "endpointslices"},
		{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"},
		{Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"},
	} {
		wg.Add(1)
		go func(gvr schema.GroupVersionResource) {
			defer wg.Done()
			objects := client.Resource(gvr).Namespace(ns)
			for ctx.Err() == nil {
				timeout := int64(180)
				w, err := objects.Watch(ctx, metav1.ListOptions{TimeoutSeconds: &timeout, AllowWatchBookmarks: true})
				if err != nil && (apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) || apierrors.IsNotFound(err) || apierrors.IsMethodNotSupported(err)) {
					return
				}
				if err == nil {
					for event := range w.ResultChan() {
						if event.Type == watch.Error {
							break
						}
						if event.Type == watch.Added || event.Type == watch.Deleted || event.Type == watch.Modified {
							changed()
						}
					}
					w.Stop()
				}
				select {
				case <-ctx.Done():
					return
				case <-time.After(5 * time.Second):
				}
			}
		}(gvr)
	}
	wg.Wait()
}
