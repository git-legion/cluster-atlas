package cluster

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
)

type version struct{ group, v string }

func (v version) apiVersion() string {
	if v.group == "" {
		return v.v
	}
	return v.group + "/" + v.v
}

func (v version) path() string {
	if v.group == "" {
		return "/api/" + v.v
	}
	return "/apis/" + v.apiVersion()
}

type resource struct {
	version
	plural, kind string
	namespaced   bool
}

func (r resource) label() string {
	if r.group == "" {
		return r.plural
	}
	return r.plural + "." + r.group
}

// orderedWork bounds concurrent discovery/list requests, keeps response order
// independent of scheduling, and does not start one goroutine per API or ns.
func orderedWork[T, R any](ctx context.Context, tasks []T, work func(T) R) []R {
	results := make([]R, len(tasks))
	jobs := make(chan int)
	var wg sync.WaitGroup
	for range min(workers, len(tasks)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				results[i] = work(tasks[i])
			}
		}()
	}
send:
	for i := range tasks {
		select {
		case <-ctx.Done():
			break send
		case jobs <- i:
		}
	}
	close(jobs)
	wg.Wait()
	return results
}

// Ask for unaggregated discovery (supported by old and new servers). Check
// all served versions so resources absent from a group's preferred version
// are not lost. Choose at most one version per group/resource.
func (r *reader) discover(ctx context.Context) ([]resource, []string) {
	var versions []version
	var warnings []string
	seen := map[version]bool{}
	add := func(group, v string) {
		gv := version{group, v}
		if !seen[gv] && len(validation.IsDNS1035Label(v)) == 0 {
			versions = append(versions, gv)
			seen[gv] = true
		}
	}
	var core metav1.APIVersions
	if err := r.get(ctx, "/api", nil, "application/json", &core); err != nil {
		warnings = append(warnings, fmt.Sprintf("Core API discovery: %v; trying v1.", err))
	}
	for _, v := range core.Versions {
		add("", v)
	}
	if len(versions) == 0 {
		add("", "v1")
	}
	var groups metav1.APIGroupList
	if err := r.get(ctx, "/apis", nil, "application/json", &groups); err != nil {
		warnings = append(warnings, fmt.Sprintf("API group discovery incomplete: %v.", err))
	}
	for _, g := range groups.Groups {
		if len(validation.IsDNS1123Subdomain(g.Name)) != 0 {
			continue
		}
		add(g.Name, g.PreferredVersion.Version)
		for _, v := range g.Versions {
			add(g.Name, v.Version)
		}
	}
	type found struct {
		list metav1.APIResourceList
		err  error
	}
	lists := orderedWork(ctx, versions, func(v version) found {
		var f found
		f.err = r.get(ctx, v.path(), nil, "application/json", &f.list)
		if f.err == nil && f.list.GroupVersion != v.apiVersion() {
			f.err = errors.New("invalid discovery group/version")
		}
		return f
	})
	var result []resource
	selected := map[string]bool{}
	for i, f := range lists {
		v := versions[i]
		if f.err != nil {
			warnings = append(warnings, fmt.Sprintf("Discovery for %s incomplete: %v.", v.apiVersion(), f.err))
			continue
		}
		for _, a := range f.list.APIResources {
			// A subresource such as pods/proxy or pods/log is not a
			// collection of independent objects. Never request it.
			if strings.Contains(a.Name, "/") || len(validation.IsDNS1035Label(a.Name)) != 0 ||
				len(validation.IsDNS1035Label(strings.ToLower(a.Kind))) != 0 || !slices.Contains(a.Verbs, "list") {
				continue
			}
			x := resource{v, a.Name, a.Kind, a.Namespaced}
			if !selected[x.label()] {
				selected[x.label()] = true
				result = append(result, x)
			}
		}
	}
	return result, warnings
}
