package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	kjson "sigs.k8s.io/json"
)

// Recognize only a complete imperative, not a quoted example, hypothetical,
// negation, bulk command, or arbitrary kubectl output. Other language goes
// through the selected model and the same structured plan validator.
var namedPodDelete = regexp.MustCompile(`(?i)^(?:please\s+)?(?:delete|remove)\s+(?:(?:the|a)\s+)?pod(?:/|\s+(?:(?:named|called)\s+)?)([a-z0-9][a-z0-9.-]*)(?:\s+(?:from|in)\s+(?:the\s+)?(?:(?:namespace\s+)([a-z0-9-]+)|([a-z0-9-]+)\s+(?:namespace|name\s*space|name\s+sapce)))?[.!]?$`)
var plainContext = regexp.MustCompile(`^[\w.@:/+-]+$`)
var mutationRequest = regexp.MustCompile(`(?i)^(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(create|deploy|delete|remove|modify|patch|scale|label|annotate|update|set|change)\b`)

func requestedOperation(question string) string {
	m := mutationRequest.FindStringSubmatch(strings.TrimSpace(question))
	if m == nil {
		return ""
	}
	switch strings.ToLower(m[1]) {
	case "create":
		return "create"
	case "delete", "remove":
		return "delete"
	case "deploy":
		return "" // Can mean creating a new workload or updating an existing one.
	default:
		return "patch"
	}
}

const reviewOnly = "Review the proposed resource change. No action has been executed."

// Small models sometimes return an entire typed JSON object instead of using
// the requested fence. Only consider that alternative for a direct change
// request. This does not turn a kubectl example or a Kubernetes manifest into
// an action. Preserve raw payload bytes and reject ambiguous wrapper fields.
func plainProposal(source string) json.RawMessage {
	var envelope struct {
		Action json.RawMessage `json:"atlas-action"`
	}
	data := []byte(strings.TrimSpace(source))
	if !json.Valid(data) {
		return nil
	}
	if strict, err := kjson.UnmarshalStrict(data, &envelope); err == nil && len(strict) == 0 && len(envelope.Action) > 0 {
		return envelope.Action
	}
	var shape struct {
		Operation string `json:"operation"`
		Kind      string `json:"kind"`
	}
	if json.Unmarshal(data, &shape) == nil && shape.Kind != "" && (shape.Operation == "create" || shape.Operation == "delete" || shape.Operation == "patch") {
		return data // All keys (including duplicates) are checked in prepare.
	}
	return nil
}

func explicitPodDelete(question string, k key) (json.RawMessage, string) {
	m := namedPodDelete.FindStringSubmatch(strings.TrimSpace(question))
	if m == nil {
		return nil, ""
	}
	ns := m[2] + m[3]
	if ns == "" {
		ns = k.ns
	}
	if ns == "" {
		return nil, "" // All namespaces is never a default write destination.
	}
	name := strings.TrimSuffix(m[1], ".")
	raw, _ := json.Marshal(map[string]string{"operation": "delete", "kind": "Pod", "apiVersion": "v1", "name": name, "namespace": ns})
	contextFlag := "'<your-context>'"
	if k.cluster != Demo && plainContext.MatchString(k.cluster) {
		contextFlag = k.cluster
	}
	hint := fmt.Sprintf("Inspect the Pod first: `kubectl --context=%s --namespace=%s get pod/%s -o wide`. Deleting a Pod stops its containers; a Deployment or other controller may create a replacement.", contextFlag, ns, name)
	return raw, hint
}

// Only a standalone, complete, top-level trailing atlas-action fence is a
// proposal. Shell snippets and YAML for Deploy remain plain chat content.
func splitCopilotReply(reply string, allowPlain bool) (string, json.RawMessage, string) {
	if allowPlain {
		var native struct {
			Reply    string          `json:"reply"`
			Proposal json.RawMessage `json:"proposal"`
		}
		if strict, err := kjson.UnmarshalStrict([]byte(reply), &native); err == nil && len(strict) == 0 && native.Proposal != nil {
			text := strings.TrimSpace(native.Reply)
			if text == "" {
				text = reviewOnly
			}
			if string(native.Proposal) == "null" {
				return text, nil, ""
			}
			return text, native.Proposal, ""
		}
		if raw := plainProposal(reply); raw != nil {
			return reviewOnly, raw, ""
		}
	}
	if !strings.Contains(reply, "```atlas-action") && !(allowPlain && strings.Contains(reply, "```json")) {
		return reply, nil, ""
	}
	lines := strings.Split(strings.ReplaceAll(reply, "\r\n", "\n"), "\n")
	start, end, fenceLen := -1, -1, 0
	jsonStart := -1
	var marker byte
	for i, line := range lines {
		s := strings.TrimRight(line, " \t")
		trimmed := strings.TrimLeft(s, " ")
		if len(s)-len(trimmed) > 3 || len(trimmed) < 3 || (trimmed[0] != '`' && trimmed[0] != '~') {
			continue
		}
		n := len(trimmed) - len(strings.TrimLeft(trimmed, string(trimmed[0])))
		if n < 3 {
			continue
		}
		if fenceLen != 0 {
			if trimmed[0] == marker && n >= fenceLen && n == len(trimmed) {
				if start >= 0 && end < 0 {
					end = i
				}
				if jsonStart >= 0 && start < 0 && strings.TrimSpace(strings.Join(lines[i+1:], "\n")) == "" {
					if raw := plainProposal(strings.Join(lines[jsonStart+1:i], "\n")); raw != nil {
						text := strings.TrimSpace(strings.Join(lines[:jsonStart], "\n"))
						if text == "" {
							text = reviewOnly
						}
						return text, raw, ""
					}
				}
				jsonStart = -1
				fenceLen = 0
			}
			continue
		}
		if start < 0 && s == "```atlas-action" {
			start = i
		}
		if allowPlain && s == "```json" {
			jsonStart = i
		}
		fenceLen, marker = n, trimmed[0]
	}
	if start < 0 {
		return reply, nil, ""
	}
	text := strings.TrimSpace(strings.Join(lines[:start], "\n"))
	if text == "" {
		text = reviewOnly
	}
	if end < 0 || strings.TrimSpace(strings.Join(lines[end+1:], "\n")) != "" {
		return text, nil, "No action prepared: the reply did not end with one complete proposal. Ask for a single named resource change."
	}
	return text, json.RawMessage(strings.Join(lines[start+1:end], "\n")), ""
}

func (a *App) replyWithCopilotPlan(w http.ResponseWriter, r *http.Request, k key, text string, raw json.RawMessage) {
	plan, err := a.prepareCopilotAction(r.Context(), k, raw)
	if err != nil {
		respond(w, 200, map[string]string{"reply": text, "actionError": "No action prepared: " + err.Error()})
		return
	}
	// Preserve exact integer literals in the displayed/downloadable manifest or
	// merge patch rather than round-tripping payload numbers through JavaScript.
	payload := plan.Object
	if plan.Operation == "patch" {
		payload = plan.Patch
	}
	var pretty bytes.Buffer
	if len(payload) > 0 {
		_ = json.Indent(&pretty, payload, "", "  ") // already validated by prepare
	}
	respond(w, 200, map[string]any{"reply": text, "action": struct {
		*copilotActionPlan
		PayloadText string `json:"payloadText,omitempty"`
	}{plan, pretty.String()}})
}
