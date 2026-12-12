package topology

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"reflect"
	"sort"
	"strings"
	"testing"
)

type m = map[string]any

func resource(api, kind, ns, name string) m {
	return m{"apiVersion": api, "kind": kind, "metadata": m{"name": name, "namespace": ns}}
}

func stableID(api, kind, ns, name string) string {
	return key{groupOf(api), kind, ns, name}.id()
}

func requireEdge(t *testing.T, edges []Edge, source, relation, target, evidence string) {
	t.Helper()
	for _, e := range edges {
		if e.Source == source && e.Relation == relation && e.Target == target && strings.Contains(e.Evidence, evidence) {
			return
		}
	}
	t.Fatalf("missing %s -[%s]-> %s with evidence %q", source, relation, target, evidence)
}

func TestDemoPathAndOwnership(t *testing.T) {
	objs := Demo()
	nodes, edges, missing := BuildWithUnresolved(objs)
	if len(nodes) != len(objs) || len(missing) != 0 {
		t.Fatalf("%d nodes for %d objects, unresolved: %+v", len(nodes), len(objs), missing)
	}
	ids := map[string]Node{}
	for _, n := range nodes {
		ids[n.ID] = n
		if n.Labels == nil || n.Manifest == nil || n.Status == "" {
			t.Fatalf("incomplete node %+v", n)
		}
	}
	for _, e := range edges {
		if ids[e.Source].ID == "" || ids[e.Target].ID == "" || e.Evidence == "" {
			t.Fatalf("dangling or unexplained edge: %+v", e)
		}
	}
	ns := "storefront"
	core := func(kind, name string) string { return stableID("v1", kind, ns, name) }
	ingress := stableID("networking.k8s.io/v1", "Ingress", ns, "public")
	slice := stableID("discovery.k8s.io/v1", "EndpointSlice", ns, "catalog-hfd27")
	svc := core("Service", "catalog")
	ready, bad := core("Pod", "catalog-69d7dc8b7b-jz4wp"), core("Pod", "catalog-69d7dc8b7b-8nt2f")
	rs := stableID("apps/v1", "ReplicaSet", ns, "catalog-69d7dc8b7b")
	requireEdge(t, edges, ingress, "routes-to", svc, "spec.rules[0].http.paths[0].backend.service.name")
	requireEdge(t, edges, svc, "has-endpoint-slice", slice, "kubernetes.io/service-name")
	requireEdge(t, edges, slice, "ready-endpoint", ready, "conditions.ready=true")
	requireEdge(t, edges, slice, "not-ready-endpoint", bad, "conditions.ready=false")
	requireEdge(t, edges, svc, "selects", bad, "app=catalog, tier=api")
	requireEdge(t, edges, stableID("apps/v1", "Deployment", ns, "catalog"), "owns", rs, "ownerReferences")
	requireEdge(t, edges, rs, "owns", ready, "ownerReferences")
	requireEdge(t, edges, rs, "owns", bad, "ownerReferences")
	requireEdge(t, edges, stableID("events.k8s.io/v1", "Event", ns, "catalog-69d7dc8b7b-8nt2f.18f2cfa0"), "related-to", bad, "regarding")
	requireEdge(t, edges, ready, "scheduled-on", stableID("v1", "Node", "", "worker-east-1"), "spec.nodeName")
	claim, pv := core("PersistentVolumeClaim", "catalog-index"), stableID("v1", "PersistentVolume", "", "pv-catalog-index")
	requireEdge(t, edges, ready, "uses-claim", claim, "persistentVolumeClaim.claimName")
	requireEdge(t, edges, claim, "claims-volume", pv, "spec.volumeName")
	requireEdge(t, edges, pv, "reserved-for", claim, "spec.claimRef")
	requireEdge(t, edges, pv, "uses-storage-class", stableID("storage.k8s.io/v1", "StorageClass", "", "standard"), "storageClassName")
	requireEdge(t, edges, ready, "reads-config", core("ConfigMap", "catalog-settings"), "configMapRef")
	rb := stableID("rbac.authorization.k8s.io/v1", "RoleBinding", ns, "catalog-settings-reader")
	sa := core("ServiceAccount", "catalog-reader")
	requireEdge(t, edges, ready, "uses-service-account", sa, "serviceAccountName")
	requireEdge(t, edges, rb, "binds-subject", sa, "subjects")
	requireEdge(t, edges, rb, "binds-role", stableID("rbac.authorization.k8s.io/v1", "Role", ns, "read-catalog-settings"), "roleRef")
	if ids[ready].Status != "Ready" || ids[bad].Status != "CrashLoopBackOff" {
		t.Fatalf("incorrect health: ready=%q bad=%q", ids[ready].Status, ids[bad].Status)
	}
	t.Logf("demo: %d resources, %d verified edges, %d unresolved references", len(nodes), len(edges), len(missing))
}

func TestMisleadingNameAndKindCollisions(t *testing.T) {
	const ns = "shop"
	pod := resource("v1", "Pod", ns, "same")
	obj(pod["metadata"])["labels"] = m{"app": "same"}
	obj(pod["metadata"])["uid"] = "new-uid"
	fakePod := resource("impostor.example/v1", "Pod", ns, "same")
	obj(fakePod["metadata"])["labels"] = m{"app": "same"}
	obj(fakePod["metadata"])["uid"] = "other-uid"
	otherPod := resource("v1", "Pod", "other", "same")
	obj(otherPod["metadata"])["labels"] = m{"app": "same"}
	svc := resource("v1", "Service", ns, "same")
	svc["spec"] = m{"selector": m{"app": "same"}}
	fakeSvc := resource("impostor.example/v1", "Service", ns, "same")
	fakeSvc["spec"] = svc["spec"]
	cr := resource("impostor.example/v1", "Pipeline", ns, "same")
	cr["spec"] = m{"secretName": "same", "selector": m{"app": "same"}, "service": m{"name": "same"}, "targetRef": m{"apiVersion": "v1", "kind": "Pod", "name": "same"}}
	obj(cr["metadata"])["ownerReferences"] = []any{
		m{"apiVersion": "impostor.example/v1beta2", "kind": "Pod", "name": "same", "uid": "other-uid"},
		m{"apiVersion": "v1", "kind": "Pod", "name": "same", "uid": "stale-uid"},
		m{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "missing", "uid": "inaccessible"},
	}
	ev := resource("v1", "Event", ns, "same")
	ev["involvedObject"] = m{"kind": "Pod", "name": "same", "namespace": ns, "uid": "other-uid"}
	ev["related"] = m{"kind": "Pod", "name": "same", "namespace": ns} // no UID or group
	objects := []m{cr, fakePod, svc, pod, fakeSvc, otherPod, ev, resource("v1", "Secret", ns, "same")}
	nodes, edges, missing := BuildWithUnresolved(objects)
	if len(nodes) != len(objects) || len(edges) != 3 || len(missing) != 3 {
		t.Fatalf("%d nodes, edges=%+v, missing=%+v", len(nodes), edges, missing)
	}
	fakeID := stableID("impostor.example/v1", "Pod", ns, "same")
	requireEdge(t, edges, stableID("v1", "Service", ns, "same"), "selects", stableID("v1", "Pod", ns, "same"), "selector")
	requireEdge(t, edges, fakeID, "owns", stableID("impostor.example/v1", "Pipeline", ns, "same"), "ownerReferences[0]")
	requireEdge(t, edges, stableID("v1", "Event", ns, "same"), "related-to", fakeID, "involvedObject")
	reasons := map[string]int{}
	for _, r := range missing {
		reasons[r.Reason]++
	}
	if reasons["uid-mismatch"] != 1 || reasons["not-observed"] != 1 || reasons["undetermined-api-group"] != 1 {
		t.Fatalf("misclassified missing references: %+v", missing)
	}
}

func TestScopeAndStableWireOutput(t *testing.T) {
	objs := Demo()
	existing := resource("example.test/v1", "Project", "", "same")
	old := resource("example.test/v1beta1", "Project", "", "same")
	child := resource("example.test/v1", "ProjectChild", "one", "same")
	obj(child["metadata"])["ownerReferences"] = []map[string]any{{"apiVersion": "example.test/v1", "kind": "Project", "name": "same"}}
	objs = append(objs, nil, m{}, child, old, existing, child)
	nodes, edges := Build(objs)
	requireEdge(t, edges, stableID("example.test/v1", "Project", "", "same"), "owns", stableID("example.test/v1", "ProjectChild", "one", "same"), "ownerReferences")
	if len(nodes) != len(Demo())+2 {
		t.Fatalf("versioned duplicates or invalid input surfaced: %d", len(nodes))
	}
	if !sort.SliceIsSorted(nodes, func(i, j int) bool { return nodes[i].ID < nodes[j].ID }) ||
		!sort.SliceIsSorted(edges, func(i, j int) bool { return edges[i].ID < edges[j].ID }) {
		t.Fatal("wire order must be stable")
	}
	for seed := int64(0); seed < 10; seed++ {
		rand.New(rand.NewSource(seed)).Shuffle(len(objs), func(i, j int) { objs[i], objs[j] = objs[j], objs[i] })
		n2, e2 := Build(objs)
		if !reflect.DeepEqual(nodes, n2) || !reflect.DeepEqual(edges, e2) {
			t.Fatalf("permutation %d changed graph", seed)
		}
	}
	if n, e := Build(nil); n == nil || e == nil {
		t.Fatal("empty inventory must serialize as arrays")
	}
	checkJSONKeys := func(v any, want ...string) {
		t.Helper()
		data, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		decoded := m{}
		if err := json.Unmarshal(data, &decoded); err != nil {
			t.Fatal(err)
		}
		for _, k := range want {
			if _, ok := decoded[k]; !ok {
				t.Fatalf("missing JSON field %q", k)
			}
		}
	}
	checkJSONKeys(nodes[0], "id", "kind", "apiVersion", "name", "namespace", "status", "labels", "manifest")
	checkJSONKeys(edges[0], "id", "source", "target", "relation", "evidence")
}

func TestEndpointConditionsAreNotSelectors(t *testing.T) {
	s := resource("v1", "Service", "ns", "web")
	s["spec"] = m{"selector": m{}} // no implicit match-all selector
	p := resource("v1", "Pod", "ns", "web")
	obj(p["metadata"])["uid"] = "pod-uid"
	p["status"] = m{"phase": "Running", "podIP": "10.1.1.5"}
	ref := m{"kind": "Pod", "name": "web", "namespace": "ns", "uid": "pod-uid"}
	sl := resource("discovery.k8s.io/v1", "EndpointSlice", "ns", "web")
	sl["endpoints"] = []m{
		{"addresses": []any{"10.1.1.5"}, "conditions": m{"ready": true}}, // no targetRef
		{"targetRef": ref, "conditions": m{}},
		{"targetRef": ref, "conditions": m{"ready": false, "terminating": true}},
	}
	ep := resource("v1", "Endpoints", "ns", "web")
	ep["subsets"] = []m{{"notReadyAddresses": []m{{"targetRef": ref}}}}
	_, edges := Build([]m{p, sl, s, ep})
	if len(edges) != 4 {
		t.Fatalf("unexpected edges, including any from same-name or IP alone: %+v", edges)
	}
	pod := stableID("v1", "Pod", "ns", "web")
	slice := stableID("discovery.k8s.io/v1", "EndpointSlice", "ns", "web")
	requireEdge(t, edges, slice, "unknown-readiness-endpoint", pod, "unspecified")
	requireEdge(t, edges, slice, "terminating-endpoint", pod, "terminating=true")
	requireEdge(t, edges, stableID("v1", "Endpoints", "ns", "web"), "not-ready-endpoint", pod, "notReadyAddresses")
	requireEdge(t, edges, stableID("v1", "Service", "ns", "web"), "has-endpoints", stableID("v1", "Endpoints", "ns", "web"), "core Endpoints")
}

func TestConfigEvidenceAndRBACSubjectScope(t *testing.T) {
	pod := resource("v1", "Pod", "x", "pod")
	pod["spec"] = m{
		"initContainers":      []m{{"envFrom": []m{{"secretRef": m{"name": "creds"}}}}},
		"ephemeralContainers": []m{{"env": []m{{"name": "MODE", "valueFrom": m{"secretKeyRef": m{"name": "creds", "key": "mode"}}}}}},
		"volumes":             []m{{"projected": m{"sources": []m{{"secret": m{"name": "creds"}}}}}},
	}
	const rbac = "rbac.authorization.k8s.io/v1"
	binding := resource(rbac, "ClusterRoleBinding", "", "auditors")
	binding["roleRef"] = m{"apiGroup": "rbac.authorization.k8s.io", "kind": "ClusterRole", "name": "auditors"}
	binding["subjects"] = []m{
		{"kind": "ServiceAccount", "name": "bot", "namespace": "y"},
		{"kind": "User", "name": "bot", "namespace": "x"},
	}
	_, edges := Build([]m{pod, resource("v1", "Secret", "x", "creds"), resource("v1", "Secret", "y", "creds"),
		binding, resource(rbac, "ClusterRole", "", "auditors"), resource("v1", "ServiceAccount", "x", "bot"), resource("v1", "ServiceAccount", "y", "bot")})
	if len(edges) != 3 {
		t.Fatalf("unexpected edges: %+v", edges)
	}
	for _, evidence := range []string{"spec.initContainers", "spec.ephemeralContainers", "spec.volumes"} {
		requireEdge(t, edges, stableID("v1", "Pod", "x", "pod"), "reads-secret", stableID("v1", "Secret", "x", "creds"), evidence)
	}
	b := stableID(rbac, "ClusterRoleBinding", "", "auditors")
	requireEdge(t, edges, b, "binds-subject", stableID("v1", "ServiceAccount", "y", "bot"), "subjects[0]")
	requireEdge(t, edges, b, "binds-role", stableID(rbac, "ClusterRole", "", "auditors"), "roleRef")
}

func TestLargeInventory(t *testing.T) {
	const pairs = 5000
	objs := make([]m, 0, pairs*2)
	for i := 0; i < pairs; i++ {
		name := fmt.Sprintf("app-%05d", i)
		p, s := resource("v1", "Pod", "shared", name), resource("v1", "Service", "shared", name)
		labels := map[string]string{"common": "all", "app": name}
		obj(p["metadata"])["labels"] = labels
		s["spec"] = m{"selector": labels}
		objs = append(objs, p, s)
	}
	nodes, edges := Build(objs)
	if len(nodes) != pairs*2 || len(edges) != pairs {
		t.Fatalf("large graph truncated or overconnected: %d nodes, %d edges", len(nodes), len(edges))
	}
	for _, e := range edges {
		if e.Relation != "selects" || strings.TrimPrefix(e.Source, "core/Service/shared/") != strings.TrimPrefix(e.Target, "core/Pod/shared/") {
			t.Fatalf("false match: %+v", e)
		}
	}
	t.Logf("large inventory: %d nodes, %d selective matches", len(nodes), len(edges))
}
