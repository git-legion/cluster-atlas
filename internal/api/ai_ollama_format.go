package api

import "strings"

// Ollama can constrain generation natively for downloaded models. In
// particular, do not let a small model reinterpret a patch request as create.
// The server still validates everything: this format is generation guidance,
// not the write boundary. A null proposal lets the model ask for clarification.
func ollamaActionFormat(op, question string) map[string]any {
	type schema = map[string]any
	text := schema{"type": "string"}
	fields := schema{"operation": schema{"type": "string", "enum": []string{op}}, "apiVersion": text, "kind": text, "namespace": text, "name": text}
	required := []string{"operation", "apiVersion", "kind", "namespace", "name"}
	switch op {
	case "create":
		fields["object"] = schema{"type": "object", "properties": schema{"apiVersion": text, "kind": text,
			"metadata": schema{"type": "object", "properties": schema{"name": text}, "required": []string{"name"}, "additionalProperties": true}},
			"required": []string{"apiVersion", "kind", "metadata"}, "additionalProperties": true}
		required = append(required, "object")
	case "patch":
		payload := schema{"type": "object", "additionalProperties": true}
		if m := mutationRequest.FindStringSubmatch(strings.TrimSpace(question)); m != nil && strings.EqualFold(m[1], "scale") {
			payload = schema{"type": "object", "properties": schema{"spec": schema{"type": "object",
				"properties": schema{"replicas": schema{"type": "integer", "minimum": 0}}, "required": []string{"replicas"}, "additionalProperties": false}},
				"required": []string{"spec"}, "additionalProperties": false}
		}
		fields["patch"] = payload
		required = append(required, "patch")
	}
	proposal := schema{"type": "object", "properties": fields, "required": required, "additionalProperties": false}
	return schema{"type": "object", "properties": schema{"reply": text, "proposal": schema{"anyOf": []schema{proposal, {"type": "null"}}}},
		"required": []string{"reply", "proposal"}, "additionalProperties": false}
}
