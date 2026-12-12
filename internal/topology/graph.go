// Package topology builds an observed Kubernetes graph from unstructured API
// objects. It never needs a discovery client or network access.
package topology

import (
	"bytes"
	"encoding/json"
	"net/url"
	"sort"
	"strings"
)

type Node struct {
	ID         string            `json:"id"`
	Kind       string            `json:"kind"`
	APIVersion string            `json:"apiVersion"`
	Name       string            `json:"name"`
	Namespace  string            `json:"namespace"`
	Status     string            `json:"status"`
	Labels     map[string]string `json:"labels"`
	Manifest   map[string]any    `json:"manifest"`
}

type Edge struct {
	ID       string `json:"id"`
	Source   string `json:"source"`
	Target   string `json:"target"`
	Relation string `json:"relation"`
	Evidence string `json:"evidence"`
}

// UnresolvedRef reports an explicit reference without asserting a graph edge.
// "not-observed" includes inaccessible, deleted, and simply unlisted targets;
// an inventory alone cannot distinguish them. From is the referring object,
// even for relations such as "owns" whose edge direction is reversed.
type UnresolvedRef struct {
	From      string `json:"from"`
	Group     string `json:"group"`
	Kind      string `json:"kind"`
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	UID       string `json:"uid,omitempty"`
	Relation  string `json:"relation"`
	Evidence  string `json:"evidence"`
	Reason    string `json:"reason"`
}

type key struct{ group, kind, ns, name string }

func (k key) id() string {
	prefix := "core"
	if k.group != "" {
		prefix = "apis/" + url.PathEscape(k.group)
	}
	return prefix + "/" + url.PathEscape(k.kind) + "/" + url.PathEscape(k.ns) + "/" + url.PathEscape(k.name)
}

func groupOf(apiVersion string) string {
	if i := strings.IndexByte(apiVersion, '/'); i >= 0 {
		return apiVersion[:i]
	}
	return ""
}

func obj(v any) map[string]any { m, _ := v.(map[string]any); return m }
func str(v any) string         { s, _ := v.(string); return s }
func field(m map[string]any, keys ...string) any {
	for i, k := range keys {
		v := m[k]
		if i == len(keys)-1 {
			return v
		}
		m = obj(v)
	}
	return nil
}

func list(v any) []any {
	switch a := v.(type) {
	case []any:
		return a
	case []map[string]any:
		out := make([]any, len(a))
		for i, m := range a {
			out[i] = m
		}
		return out
	}
	return nil
}

func stringMap(v any) map[string]string {
	out := map[string]string{}
	switch m := v.(type) {
	case map[string]string:
		for k, s := range m {
			out[k] = s
		}
	case map[string]any:
		for k, v := range m {
			if s, ok := v.(string); ok {
				out[k] = s
			}
		}
	}
	return out
}

type edgeKey struct{ source, target, relation string }
type labelKey struct{ ns, label, value string }

type builder struct {
	nodes    map[key]Node
	byUID    map[string][]key
	pods     map[labelKey][]Node
	edges    map[edgeKey]map[string]struct{}
	missing  []UnresolvedRef
	diagnose bool
}

// Build returns deterministically ordered nodes and directed, evidence-bearing
// edges. Manifests are the input objects (treat them as read-only); the caller
// controls inventory permissions and any redaction before calling Build.
func Build(objects []map[string]any) ([]Node, []Edge) {
	nodes, edges, _ := build(objects, false)
	return nodes, edges
}

// BuildWithUnresolved is Build with optional diagnostics for explicit targets
// that could not be verified. Selector misses do not create diagnostics.
func BuildWithUnresolved(objects []map[string]any) ([]Node, []Edge, []UnresolvedRef) {
	return build(objects, true)
}

func build(objects []map[string]any, diagnose bool) ([]Node, []Edge, []UnresolvedRef) {
	b := builder{
		nodes: make(map[key]Node, len(objects)), byUID: map[string][]key{}, pods: map[labelKey][]Node{},
		edges: map[edgeKey]map[string]struct{}{}, diagnose: diagnose,
	}
	for _, m := range objects {
		meta := obj(m["metadata"])
		api, kind, name := str(m["apiVersion"]), str(m["kind"]), str(meta["name"])
		if api == "" || kind == "" || name == "" {
			continue
		}
		k := key{groupOf(api), kind, str(meta["namespace"]), name}
		if old, ok := b.nodes[k]; ok {
			// Multiple served versions can describe one identity. Choose a
			// deterministic representative independent of discovery/list order.
			if old.APIVersion > api {
				continue
			}
			if old.APIVersion == api {
				a, _ := json.Marshal(old.Manifest)
				c, _ := json.Marshal(m)
				if bytes.Compare(a, c) >= 0 {
					continue
				}
			}
		}
		b.nodes[k] = Node{
			ID: k.id(), Kind: kind, APIVersion: api, Name: name, Namespace: k.ns,
			Status: nodeStatus(k, m), Labels: stringMap(meta["labels"]), Manifest: m,
		}
	}

	nodes := make([]Node, 0, len(b.nodes))
	for k, n := range b.nodes {
		nodes = append(nodes, n)
		if uid := str(field(n.Manifest, "metadata", "uid")); uid != "" {
			b.byUID[uid] = append(b.byUID[uid], k)
		}
		if k.group == "" && k.kind == "Pod" {
			for label, value := range n.Labels {
				lk := labelKey{k.ns, label, value}
				b.pods[lk] = append(b.pods[lk], n)
			}
		}
	}
	sort.Slice(nodes, func(i, j int) bool { return nodes[i].ID < nodes[j].ID })
	for _, n := range nodes {
		b.relate(n)
	}
	edges := make([]Edge, 0, len(b.edges))
	for k, evidence := range b.edges {
		lines := make([]string, 0, len(evidence))
		for s := range evidence {
			lines = append(lines, s)
		}
		sort.Strings(lines)
		edges = append(edges, Edge{
			ID:     url.PathEscape(k.source) + "/" + k.relation + "/" + url.PathEscape(k.target),
			Source: k.source, Target: k.target, Relation: k.relation, Evidence: strings.Join(lines, "; "),
		})
	}
	sort.Slice(edges, func(i, j int) bool { return edges[i].ID < edges[j].ID })
	// References are visited in sorted node order, then API-field/array order.
	if diagnose && b.missing == nil {
		b.missing = []UnresolvedRef{}
	}
	return nodes, edges, b.missing
}

func (b *builder) add(from, to Node, relation, evidence string) {
	k := edgeKey{from.ID, to.ID, relation}
	if b.edges[k] == nil {
		b.edges[k] = map[string]struct{}{}
	}
	b.edges[k][evidence] = struct{}{}
}

func (b *builder) reference(n Node, k key, uid, relation, evidence string, reverse bool) {
	if k.kind == "" || k.name == "" {
		return
	}
	target, ok := b.nodes[k]
	reason := "not-observed"
	if ok {
		if uid == "" || uid == str(field(target.Manifest, "metadata", "uid")) {
			if reverse {
				b.add(target, n, relation, evidence)
			} else {
				b.add(n, target, relation, evidence)
			}
			return
		}
		reason = "uid-mismatch"
	}
	if b.diagnose {
		b.missing = append(b.missing, UnresolvedRef{n.ID, k.group, k.kind, k.ns, k.name, uid, relation, evidence, reason})
	}
}

func (b *builder) local(n Node, kind string, name any, relation, evidence string) {
	b.reference(n, key{"", kind, n.Namespace, str(name)}, "", relation, evidence, false)
}
