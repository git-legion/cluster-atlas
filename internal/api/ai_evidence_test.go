package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"cluster-atlas/internal/topology"
)

func aiDemoSnapshot() snapshot {
	nodes, edges := topology.Build(topology.Demo())
	return snapshot{Nodes: nodes, Edges: edges, UpdatedAt: time.Date(2026, 12, 10, 8, 6, 0, 0, time.UTC)}
}

func readAIEvidence(t *testing.T, s snapshot, ns, id string, demo bool) (aiEvidenceDoc, []byte) {
	t.Helper()
	b, err := aiEvidence(s, ns, id, demo)
	if err != nil {
		t.Fatal(err)
	}
	if len(b) > aiEvidenceMaxBytes {
		t.Fatalf("evidence too large: %d bytes", len(b))
	}
	var d aiEvidenceDoc
	if err := json.Unmarshal(b, &d); err != nil {
		t.Fatal(err)
	}
	return d, b
}

func TestAIEvidenceTargetAndRealStatus(t *testing.T) {
	s := aiDemoSnapshot()
	const target = "apis/apps/Deployment/storefront/catalog"
	const rs = "apis/apps/ReplicaSet/storefront/catalog-69d7dc8b7b"
	const pod = "core/Pod/storefront/catalog-69d7dc8b7b-8nt2f"
	d, raw := readAIEvidence(t, s, "storefront", target, true)
	if d.Truncated || d.View != "resource-neighborhood" || len(d.Resources) == 0 || !d.Resources[0].Target || d.Resources[0].ID != target {
		t.Fatalf("missing focus: %s", raw)
	}
	byID := map[string]aiResourceFact{}
	for _, n := range d.Resources {
		byID[n.ID] = n
	}
	dep := byID[target]
	if dep.Status != "Unavailable" || dep.ReadyReplicas == nil || *dep.ReadyReplicas != 1 || dep.DesiredReplicas == nil || *dep.DesiredReplicas != 2 ||
		dep.Conditions["Available"] != "False" || !slices.Contains(dep.Reasons, "MinimumReplicasUnavailable") {
		t.Fatalf("unexpected deployment evidence: %+v", dep)
	}
	p := byID[pod]
	if p.Status != "CrashLoopBackOff" || p.Restarts == nil || *p.Restarts != 6 || !slices.Contains(p.Reasons, "CrashLoopBackOff") ||
		!slices.Contains(p.LastTerminationReasons, "Error") || slices.Contains(p.Reasons, "Error") {
		t.Fatalf("missing actual pod state two steps downstream: %+v", p)
	}
	if !slices.Contains(d.Relationships, aiRelationFact{target, "owns", rs}) || !slices.Contains(d.Relationships, aiRelationFact{rs, "owns", pod}) {
		t.Fatalf("missing ownership path: %+v", d.Relationships)
	}
	if bytes.Contains(raw, []byte("NetworkPolicy")) || bytes.Contains(raw, []byte("/Service/storefront/catalog")) {
		t.Fatal("focused evidence included unrelated objects")
	}
	d, _ = readAIEvidence(t, s, "storefront", pod, false)
	if d.Demo {
		t.Fatal("live inventory marked demo")
	}
	if !slices.ContainsFunc(d.Resources, func(n aiResourceFact) bool {
		return n.Kind == "Event" && n.Status == "Warning" && slices.Contains(n.Reasons, "BackOff")
	}) {
		t.Fatal("missing connected warning Event's structured reason")
	}
}

func TestAIEvidenceStrictScopeAndOverview(t *testing.T) {
	s := aiDemoSnapshot()
	s.Warnings = []string{"sensitive inventory warning", "another raw warning"}
	d, b := readAIEvidence(t, s, "storefront", "", true)
	if d.View != "overview" || d.Namespace != "storefront" || !d.Demo || !d.SnapshotTime.Equal(s.UpdatedAt) || d.InventoryWarningCount != 2 || d.Truncated {
		t.Fatalf("incorrect provenance/completeness: %s", b)
	}
	if !slices.Contains(d.KindTotals, aiKindTotal{"Pod", 2}) || d.AttentionStatusTotals["CrashLoopBackOff"] != 1 || len(d.Relationships) == 0 {
		t.Fatalf("missing overview facts: %s", b)
	}
	for _, n := range d.Resources {
		if n.Namespace != "storefront" || n.Target {
			t.Fatalf("out-of-scope or focused resource: %+v", n)
		}
	}
	for _, word := range []string{"operations", "staging", "worker-east-1", "pv-catalog-index", "sensitive inventory warning", "another raw warning"} {
		if bytes.Contains(b, []byte(word)) {
			t.Fatalf("scoped evidence leaked %q", word)
		}
	}
	for _, id := range []string{"core/Node//worker-east-1", "core/Pod/staging/catalog-canary", "no-such-object"} {
		if out, err := aiEvidence(s, "storefront", id, false); err == nil || len(out) != 0 {
			t.Fatalf("did not reject out-of-scope target %s", id)
		}
	}
	empty, _ := readAIEvidence(t, s, "absent", "", false)
	if empty.ResourceCount != 0 || empty.RelationshipCount != 0 || len(empty.KindTotals) != 0 {
		t.Fatalf("nonempty missing namespace: %+v", empty)
	}
	all, _ := readAIEvidence(t, s, "", "", false)
	if all.ResourceCount != len(s.Nodes) || all.RelationshipCount != len(s.Edges) || all.Truncated {
		t.Fatal("empty namespace should include the entire demo snapshot")
	}
	cr, _ := readAIEvidence(t, s, "operations", "apis/ops.example.test/ReleaseCheck/operations/catalog", true)
	if len(cr.Resources) != 1 || cr.Resources[0].Kind != "ReleaseCheck" || cr.Resources[0].Conditions["Ready"] != "True" {
		t.Fatalf("CR not represented: %+v", cr)
	}
}

func TestAIEvidenceOutboundAllowlist(t *testing.T) {
	const private = "PrivateCredentialCanary"
	s := aiDemoSnapshot()
	s.Unresolved = []topology.UnresolvedRef{{Name: private + "Unresolved"}}
	s.Warnings = []string{private + "Warning"}
	s.Nodes = append(s.Nodes, topology.Node{
		ID: "core/Secret/storefront/merchant", Kind: "Secret", Name: "merchant", Namespace: "storefront", APIVersion: "v1",
		Status: private + "Phase", Manifest: map[string]any{"stringData": map[string]any{"password": private}},
	})
	for _, n := range s.Nodes {
		m := n.Manifest
		m["metadata"] = map[string]any{"annotations": map[string]any{"note": private}, "labels": map[string]any{"tier": private}}
		m["data"], m["logs"], m["note"], m["message"] = private, private, private, private
		if n.Kind == "Event" {
			m["reason"] = private + "EventReason"
		}
		m["status"] = map[string]any{
			"phase": private, "reason": private, "conditions": []any{
				map[string]any{"type": "Ready", "status": "True", "reason": private, "message": private},
				map[string]any{"type": private, "status": "False"},
				map[string]any{"type": "Available", "status": private}},
			"containerStatuses": []any{map[string]any{
				"containerID": private, "name": private, "image": private,
				"state": map[string]any{"waiting": map[string]any{"reason": private, "message": private}}}},
		}
	}
	for i := range s.Nodes {
		s.Nodes[i].Labels = map[string]string{"app": private}
	}
	for i := range s.Edges {
		s.Edges[i].ID, s.Edges[i].Evidence, s.Edges[i].Relation = private+"ID", private+"Selector", private+"Relation"
	}
	d, b := readAIEvidence(t, s, "", "", true)
	if d.Truncated || d.ResourceCount != len(d.Resources) || d.RelationshipCount != len(d.Relationships) {
		t.Fatal("redaction test must exercise all rows")
	}
	for _, forbidden := range []string{private, `"manifest"`, `"labels"`, `"annotations"`, `"logs"`, `"message"`, `"data"`, `"spec"`, `"evidence"`} {
		if bytes.Contains(b, []byte(forbidden)) {
			t.Fatalf("prohibited value or field %q appeared in evidence", forbidden)
		}
	}
}

func TestAIEvidenceCountsAreObservedAndKindSpecific(t *testing.T) {
	m := map[string]any{"status": map[string]any{"numberReady": float64(0), "desiredNumberScheduled": json.Number("3")}}
	s := snapshot{Nodes: []topology.Node{
		{ID: "daemon", Kind: "DaemonSet", APIVersion: "apps/v1", Manifest: m},
		{ID: "custom", Kind: "DaemonSet", APIVersion: "custom.test/v1", Manifest: m},
		{ID: "missing", Kind: "Deployment", APIVersion: "apps/v1", Manifest: map[string]any{"status": map[string]any{"readyReplicas": "3"}}},
	}}
	for _, id := range []string{"daemon", "custom", "missing"} {
		d, _ := readAIEvidence(t, s, "", id, true)
		n := d.Resources[0]
		if id == "daemon" {
			if n.ReadyReplicas == nil || *n.ReadyReplicas != 0 || n.DesiredReplicas == nil || *n.DesiredReplicas != 3 {
				t.Fatalf("lost reported zero or desired count: %+v", n)
			}
		} else if n.DesiredReplicas != nil || n.ReadyReplicas != nil {
			t.Fatalf("invented counts on %s: %+v", id, n)
		}
	}
}

func TestAIEvidenceBudgetAndPriority(t *testing.T) {
	s := aiDemoSnapshot()
	const count = 1500
	target := "core/Service/storefront/zz-target"
	s.Nodes = append(s.Nodes, topology.Node{ID: target, Kind: "Service", Name: "zz-target", Namespace: "storefront", Status: "Observed"})
	noisy := strings.Repeat("<&\n credential bytes >", 8000)
	s.Warnings = []string{noisy}
	for i := 0; i < count; i++ {
		kind := fmt.Sprintf("DiscoveredKind%d", i)
		name := strings.Repeat("x", 220) + fmt.Sprint(i)
		n := topology.Node{ID: "apis/test/" + kind + "/storefront/" + name, Kind: kind, Name: name, Namespace: "storefront", Status: "Ready"}
		if i == count-1 {
			n.Status = "ImagePullBackOff"
		}
		s.Nodes = append(s.Nodes, n)
		s.Edges = append(s.Edges, topology.Edge{Source: target, Target: n.ID, Relation: "selects", Evidence: noisy})
	}
	for _, id := range []string{target, ""} {
		d, b := readAIEvidence(t, s, "storefront", id, false)
		if !d.Truncated || d.ResourceCount <= len(d.Resources) || d.RelationshipCount <= len(d.Relationships) ||
			len(d.KindTotals) >= count || len(d.KindTotals) == 0 || d.AttentionStatusTotals["ImagePullBackOff"] != 1 {
			t.Fatalf("truncation or aggregate counts incorrect: %d/%d resources, %d/%d edges, %d kinds",
				len(d.Resources), d.ResourceCount, len(d.Relationships), d.RelationshipCount, len(d.KindTotals))
		}
		if !slices.ContainsFunc(d.Resources, func(n aiResourceFact) bool { return n.Status == "ImagePullBackOff" }) || len(d.Relationships) == 0 {
			t.Fatal("healthy noise displaced problem or relationship evidence")
		}
		if id != "" && (!d.Resources[0].Target || d.Resources[0].ID != id || d.Relationships[0].Target != s.Nodes[len(s.Nodes)-1].ID) {
			t.Fatal("missing focused target or highest-priority neighbor link")
		}
		reversed := s
		reversed.Nodes, reversed.Edges = slices.Clone(s.Nodes), slices.Clone(s.Edges)
		slices.Reverse(reversed.Nodes)
		slices.Reverse(reversed.Edges)
		_, again := readAIEvidence(t, reversed, "storefront", id, false)
		if !bytes.Equal(b, again) {
			t.Fatal("samples depended on discovery order")
		}
	}
	// Malformed massive scalar values must not defeat the output limit even
	// when they are on the selected object itself or repeated in its edges.
	s.Nodes = append(s.Nodes, topology.Node{ID: noisy, Kind: noisy, Name: noisy, Namespace: "storefront", Status: noisy})
	s.Edges = append(s.Edges, topology.Edge{Source: noisy, Target: target, Relation: noisy})
	d, b := readAIEvidence(t, s, "storefront", noisy, true)
	if !d.Resources[0].Target || bytes.Contains(b, []byte("credential bytes")) || d.Resources[0].ID != d.Relationships[0].Source {
		t.Fatal("unbounded target fields or ambiguous relationship reference")
	}
}
