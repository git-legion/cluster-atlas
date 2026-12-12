package cluster

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCopilotStrictActionSchemaAndImmutableIdentity(t *testing.T) {
	const base = `{"operation":"patch","apiVersion":"v1","kind":"Pod","name":"p","namespace":"shop","patch":{"metadata":{"labels":{"note":"private-canary"}}}}`
	for _, bad := range []string{
		`[]`, `null`, base + `{}`, base + strings.Repeat(" ", proposalLimit), strings.Replace(base, "patch", "apply", 1),
		strings.Replace(base, "operation", "Operation", 1), strings.Replace(base, `"name":"p"`, `"name":"p","name":"p"`, 1),
		strings.Replace(base, `"patch":`, `"object":null,"patch":`, 1), strings.Replace(base, `"patch":`, `"uid":"u","patch":`, 1),
		strings.Replace(base, `"patch":`, `"context":"other","patch":`, 1), strings.Replace(base, `"namespace":"shop",`, "", 1),
		strings.Replace(base, `"shop"`, `null`, 1), strings.Replace(base, `"shop"`, `"other"`, 1),
		strings.Replace(base, `"name":"p"`, `"name":"../foo"`, 1), strings.Replace(base, `"Pod"`, `"Pod/exec"`, 1),
		strings.Replace(base, `"v1"`, `"v1?watch=true"`, 1), strings.Replace(base, `"v1"`, `"../api/v1"`, 1),
		strings.Replace(base, `"note":`, `"note":null,"note":`, 1),
		strings.Replace(base, `"metadata":`, `"metadata":null,"Metadata":`, 1),
		strings.Replace(base, `"metadata":`, `"metadata":null,"spec":`, 1),
		strings.Replace(base, `"metadata":`, `"apiVersion":"apps/v1","metadata":`, 1),
		strings.Replace(base, `"metadata":`, `"kind":"Service","metadata":`, 1),
		strings.Replace(base, `"labels":`, `"name":null,"labels":`, 1),
		strings.Replace(base, `"labels":`, `"namespace":"other","labels":`, 1),
		strings.Replace(base, `"labels":`, `"UID":"forged","labels":`, 1),
		strings.Replace(base, `"labels":`, `"resourceVersion":null,"labels":`, 1),
		strings.Replace(base, `"labels":`, `"generateName":"prefix-","labels":`, 1),
		strings.Replace(base, `"patch":`, `"patch":null,"ignore":`, 1),
		strings.Replace(base, `"operation":"patch"`, `"operation":"delete"`, 1),
		strings.ReplaceAll(base, `"patch"`, `"create"`),
		`{"operation":"create","apiVersion":"v1","kind":"Pod","name":"p","namespace":"shop","object":{"apiVersion":"v1","kind":"Pod","metadata":{"generateName":"p-"}}}`,
		`{"operation":"create","apiVersion":"v1","kind":"Pod","name":"p","namespace":"shop","object":{"apiVersion":"v1","kind":"Pod","metadata":{"name":"q"}}}`,
		`{"operation":"delete","apiVersion":"v1","kind":"Pod","name":"p","namespace":"shop","patch":null}`,
		`{"operation":"patch","apiVersion":"v1","kind":"Pod","name":"p","namespace":"shop","patch":[{"op":"replace"}]}`,
	} {
		if _, _, err := parseProposal("shop", json.RawMessage(bad)); err == nil || strings.Contains(err.Error(), "private-canary") {
			t.Errorf("accepted invalid proposal or echoed nested fields: %s", bad[:min(200, len(bad))])
		}
	}
	if _, _, err := parseProposal("shop", json.RawMessage(base)); err != nil {
		t.Fatal(err)
	}
}
