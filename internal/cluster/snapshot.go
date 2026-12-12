package cluster

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
)

type listResult struct {
	objects  []map[string]any
	skipped  int
	readable bool
	err      error
}

type listMeta struct {
	Continue string `json:"continue"`
}

func (r *reader) list(ctx context.Context, x resource, ns string) listResult {
	var out listResult
	path := x.path()
	if ns != "" && x.namespaced {
		path += "/namespaces/" + ns
	}
	path += "/" + x.plural
	q := url.Values{"limit": {pageSize}}
	tokens := map[string]bool{}
	for {
		var next string
		var items []map[string]any
		if strings.EqualFold(x.kind, "Secret") || x.plural == "secrets" {
			// No generic JSON media range, typed Secret client, or retry with
			// another representation. A nonconforming response is discarded.
			var page struct {
				Kind       string   `json:"kind"`
				APIVersion string   `json:"apiVersion"`
				Metadata   listMeta `json:"metadata"`
				Items      []struct {
					Metadata map[string]any `json:"metadata"`
				} `json:"items"`
			}
			out.err = r.get(ctx, path, q, metadataAccept, &page)
			if out.err != nil {
				return out
			}
			// A negotiated metadata list can encode its zero items as null.
			// Validate the envelope, never fall back to a SecretList.
			if page.Kind != "PartialObjectMetadataList" || page.APIVersion != "meta.k8s.io/v1" {
				out.err = errors.New("server did not return metadata-only list")
				return out
			}
			next = page.Metadata.Continue
			for _, item := range page.Items {
				items = append(items, map[string]any{"metadata": item.Metadata})
			}
		} else {
			accept := "application/json"
			metadataPreferred := manifestShapes[x.group+"/"+x.kind] == nil
			if metadataPreferred {
				// For ConfigMaps and opaque custom types, we only display
				// metadata. Non-Secret aggregated APIs can lack negotiation.
				accept = metadataAccept + ",application/json;q=0.5"
			}
			var page struct {
				Kind       string           `json:"kind"`
				APIVersion string           `json:"apiVersion"`
				Metadata   listMeta         `json:"metadata"`
				Items      []map[string]any `json:"items"`
			}
			out.err = r.get(ctx, path, q, accept, &page)
			if out.err != nil {
				return out
			}
			validGV := page.APIVersion == x.apiVersion() || (page.Kind == "List" && page.APIVersion == "v1") ||
				(metadataPreferred && page.Kind == "PartialObjectMetadataList" && page.APIVersion == "meta.k8s.io/v1")
			validEmpty := page.Kind == x.kind+"List" || (metadataPreferred && page.Kind == "PartialObjectMetadataList" && page.APIVersion == "meta.k8s.io/v1")
			if (page.Items == nil && !validEmpty) || page.Kind == "" || page.Kind == "Status" || !validGV {
				out.err = errors.New("invalid Kubernetes list envelope")
				return out
			}
			next, items = page.Metadata.Continue, page.Items
		}
		for _, raw := range items {
			m := sanitize(raw, x)
			if m == nil || (x.namespaced && ns != "" && metaString(m, "namespace") != ns) {
				out.skipped++
				continue
			}
			out.objects = append(out.objects, m)
			out.readable = true
		}
		if next == "" {
			out.readable = out.readable || out.skipped == 0
			return out
		}
		if tokens[next] {
			out.err = errors.New("repeated Kubernetes continuation token")
			return out
		}
		tokens[next] = true
		q.Set("continue", next)
	}
}

func metaString(m map[string]any, key string) string {
	meta, _ := m["metadata"].(map[string]any)
	s, _ := meta[key].(string)
	return s
}

func (r *reader) inventory(parent context.Context, ns string, known map[string]bool) ([]map[string]any, []string, error) {
	ctx, cancel := context.WithTimeout(parent, snapshotTimeout)
	defer cancel()
	resources, warnings := r.discover(ctx)
	results := orderedWork(ctx, resources, func(x resource) listResult { return r.list(ctx, x, ns) })

	objects := []map[string]any{}
	observed := map[string]bool{}
	success := false
	merge := func(x resource, rr listResult) {
		// Different API groups can represent the same underlying object.
		// Preserve both group identities; only deduplicate retries of one GVR.
		for _, object := range rr.objects {
			key := x.label() + "/" + metaString(object, "uid")
			if metaString(object, "uid") == "" {
				key = x.label() + "/by-name/" + metaString(object, "namespace") + "/" + metaString(object, "name")
			}
			if !observed[key] {
				objects = append(objects, object)
				observed[key] = true
			}
			if namespace := metaString(object, "namespace"); validNamespace(namespace) {
				known[namespace] = true
			}
			if x.group == "" && x.plural == "namespaces" && validNamespace(metaString(object, "name")) {
				known[metaString(object, "name")] = true
			}
		}
		if rr.skipped > 0 {
			warnings = append(warnings, fmt.Sprintf("%s: skipped %d invalid or out-of-scope objects.", x.label(), rr.skipped))
		}
		success = success || rr.readable
	}
	var retry []resource
	for i, rr := range results {
		x := resources[i]
		merge(x, rr)
		if ns == "" && x.namespaced && errors.Is(rr.err, httpStatus(http.StatusForbidden)) {
			retry = append(retry, x)
		} else if rr.err != nil {
			warnings = append(warnings, fmt.Sprintf("List %s incomplete: %v.", x.label(), rr.err))
		}
	}

	// All-namespaces list can be forbidden even when RoleBindings allow
	// individual namespaces. Probe only known names, using the same identity.
	names := slices.Sorted(maps.Keys(known))
	type scopedResult struct {
		all    listResult
		failed int
	}
	fallback := orderedWork(ctx, retry, func(x resource) scopedResult {
		var sr scopedResult
		for _, name := range names {
			if ctx.Err() != nil {
				break
			}
			rr := r.list(ctx, x, name)
			sr.all.objects = append(sr.all.objects, rr.objects...)
			sr.all.skipped += rr.skipped
			sr.all.readable = sr.all.readable || rr.readable
			if rr.err != nil {
				sr.failed++
			}
		}
		return sr
	})
	for i, sr := range fallback {
		x := retry[i]
		merge(x, sr.all)
		warnings = append(warnings, fmt.Sprintf("%s: cluster-wide list forbidden; coverage limited to known namespaces (%d failed namespace reads).", x.label(), sr.failed))
	}
	if err := parent.Err(); err != nil {
		return nil, nil, err
	}
	if ctx.Err() != nil {
		warnings = append(warnings, "Snapshot deadline reached; inventory is incomplete.")
	}
	slices.Sort(warnings)
	warnings = slices.Compact(warnings)
	if !success {
		reason := "no listable APIs were discovered"
		if len(resources) > 0 {
			reason = "no resource collection could be read"
		}
		if len(warnings) != 0 {
			reason += "; " + warnings[0]
		}
		return nil, warnings, fmt.Errorf("Kubernetes inventory unavailable: %s", reason)
	}
	sort.Slice(objects, func(i, j int) bool {
		a, b := objects[i], objects[j]
		for _, f := range []string{"apiVersion", "kind"} {
			if a[f] != b[f] {
				return a[f].(string) < b[f].(string)
			}
		}
		for _, f := range []string{"namespace", "name", "uid"} {
			if av, bv := metaString(a, f), metaString(b, f); av != bv {
				return av < bv
			}
		}
		return false
	})
	return objects, warnings, nil
}
