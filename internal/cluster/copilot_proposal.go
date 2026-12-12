package cluster

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"

	"k8s.io/apimachinery/pkg/util/validation"
	kjson "sigs.k8s.io/json"
)

// CopilotProposal is the entire model-controlled part of a plan. In
// particular, the model cannot supply an HTTP path, context, ID or preconditions.
type CopilotProposal struct {
	Operation  string          `json:"operation"`
	APIVersion string          `json:"apiVersion"`
	Kind       string          `json:"kind"`
	Name       string          `json:"name"`
	Namespace  string          `json:"namespace"`
	Object     json.RawMessage `json:"object,omitempty"`
	Patch      json.RawMessage `json:"patch,omitempty"`
}

const proposalLimit = 64 << 10

var (
	copilotKind = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,62}$`)
	// Colons occur in ordinary RBAC object names, e.g. system:discovery.
	copilotName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,252}$`)
)

func parseProposal(selectedNS string, raw json.RawMessage) (CopilotProposal, version, error) {
	var p CopilotProposal
	var v version
	if len(raw) > proposalLimit || !utf8.Valid(raw) {
		return p, v, invalidSelection("The action proposal must be UTF-8 JSON within 64 KiB.")
	}
	var wire struct {
		CopilotProposal
		Namespace *string `json:"namespace"` // Distinguish "" (cluster scope) from null or missing.
	}
	strict, err := kjson.UnmarshalStrict(raw, &wire)
	if err != nil || len(strict) != 0 {
		return p, v, invalidSelection("Provide one action object with only the documented fields and no duplicates.")
	}
	if wire.Namespace == nil {
		return p, v, invalidSelection("Specify namespace explicitly (empty only for cluster-scoped resources).")
	}
	p = wire.CopilotProposal
	p.Namespace = *wire.Namespace
	if (selectedNS != "" && (!validNamespace(selectedNS) || p.Namespace != selectedNS)) ||
		(p.Namespace != "" && !validNamespace(p.Namespace)) {
		return p, v, invalidSelection("The action must target a valid namespace within the selected scope.")
	}
	v.v = p.APIVersion
	if group, ver, grouped := strings.Cut(p.APIVersion, "/"); grouped {
		if len(validation.IsDNS1123Subdomain(group)) != 0 {
			return p, v, invalidSelection("Invalid Kubernetes API group.")
		}
		v.group, v.v = group, ver
	}
	if len(validation.IsDNS1035Label(v.v)) != 0 || !copilotKind.MatchString(p.Kind) || !copilotName.MatchString(p.Name) {
		return p, v, invalidSelection("Provide a valid Kubernetes apiVersion, kind and resource name.")
	}
	var payload json.RawMessage
	switch {
	case p.Operation == "create" && p.Object != nil && p.Patch == nil:
		payload = p.Object
	case p.Operation == "patch" && p.Patch != nil && p.Object == nil:
		payload = p.Patch
	case p.Operation == "delete" && p.Object == nil && p.Patch == nil:
		return p, v, nil
	default:
		return p, v, invalidSelection("Create requires only object; patch requires only patch; delete takes neither.")
	}
	var obj map[string]any
	if strict, err := kjson.UnmarshalStrict(payload, &obj); err != nil || len(strict) != 0 || obj == nil {
		return p, v, invalidSelection("Provide a JSON object without duplicate fields.")
	}
	if p.Operation == "patch" && len(obj) == 0 {
		return p, v, invalidSelection("The proposed patch is empty. Specify which field to change.")
	}
	matches := func(obj map[string]any, field, want string, required bool) bool {
		value, ok := obj[field]
		if !ok {
			return !required
		}
		s, ok := value.(string)
		return ok && s == want
	}
	creating := p.Operation == "create"
	meta, hasMeta := obj["metadata"]
	m, isObject := meta.(map[string]any)
	if hasCaseAlias(obj, "kind", "metadata", "apiVersion") ||
		!matches(obj, "apiVersion", p.APIVersion, creating) || !matches(obj, "kind", p.Kind, creating) ||
		((hasMeta || creating) && !isObject) ||
		!matches(m, "name", p.Name, creating) || !matches(m, "namespace", p.Namespace, false) ||
		hasCaseAlias(m, "name", "namespace", "generateName", "uid", "resourceVersion") {
		return p, v, invalidSelection("Payload identity must match the named action target.")
	}
	for _, field := range []string{"generateName", "uid", "resourceVersion"} {
		if _, ok := m[field]; ok {
			return p, v, invalidSelection("Generated names and caller-supplied UID/resourceVersion are not supported.")
		}
	}
	return p, v, nil
}

func hasCaseAlias(m map[string]any, keys ...string) bool {
	for k := range m {
		for _, canonical := range keys {
			if k != canonical && strings.EqualFold(k, canonical) {
				return true
			}
		}
	}
	return false
}
