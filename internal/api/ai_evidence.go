package api

import (
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
	"time"

	"cluster-atlas/internal/topology"
)

// Bound actual JSON bytes, not just object counts or a token estimate.
const aiEvidenceMaxBytes = 16 * 1024

type aiEvidenceDoc struct {
	SnapshotTime          time.Time        `json:"snapshotTime"`
	Demo                  bool             `json:"demo"`
	Namespace             string           `json:"namespace"` // "" means all namespaces.
	View                  string           `json:"view"`
	InventoryWarningCount int              `json:"inventoryWarningCount"`
	ResourceCount         int              `json:"resourceCount"`
	RelationshipCount     int              `json:"relationshipCount"`
	KindTotals            []aiKindTotal    `json:"kindTotals"`
	AttentionStatusTotals map[string]int   `json:"attentionStatusTotals"`
	Resources             []aiResourceFact `json:"resources"`
	Relationships         []aiRelationFact `json:"relationships"`
	Truncated             bool             `json:"truncated"`
}

type aiKindTotal struct {
	Kind  string `json:"kind"`
	Count int    `json:"count"`
}

type aiResourceFact struct {
	ID                     string            `json:"id"`
	Kind                   string            `json:"kind"`
	Name                   string            `json:"name"`
	Namespace              string            `json:"namespace"`
	Status                 string            `json:"status"`
	Target                 bool              `json:"target,omitempty"`
	Reasons                []string          `json:"reasonCodes,omitempty"`
	LastTerminationReasons []string          `json:"lastTerminationReasonCodes,omitempty"`
	Conditions             map[string]string `json:"conditions,omitempty"`
	Restarts               *int64            `json:"restarts,omitempty"`
	ReadyReplicas          *int64            `json:"readyReplicas,omitempty"`
	DesiredReplicas        *int64            `json:"desiredReplicas,omitempty"`
}

type aiRelationFact struct {
	Source   string `json:"source"`
	Relation string `json:"relation"`
	Target   string `json:"target"`
}

// aiEvidence is the outbound boundary: none of these DTOs embeds a graph
// object, manifest, unresolved reference, warning, or edge evidence string.
func aiEvidence(s snapshot, namespace, resourceID string, demo bool) ([]byte, error) {
	if namespace != "" && (len(namespace) > 63 || !namespaceName.MatchString(namespace)) {
		return nil, errors.New("invalid evidence namespace")
	}
	scoped := make(map[string]*topology.Node)
	for i := range s.Nodes {
		n := &s.Nodes[i]
		if namespace == "" || n.Namespace == namespace {
			scoped[n.ID] = n
		}
	}
	view := "overview"
	var distance map[string]int
	if resourceID != "" {
		if scoped[resourceID] == nil {
			return nil, errors.New("resource not found in evidence scope")
		}
		view = "resource-neighborhood"
		distance = map[string]int{resourceID: 0}
		// In addition to immediate neighbors, follow a second forward step
		// down ownership/routing paths (e.g. Deployment -> ReplicaSet -> Pod).
		// Never fan out through a shared Namespace, node, or credential.
		downstream := map[string]bool{}
		for _, e := range s.Edges {
			if e.Source == e.Target || scoped[e.Source] == nil || scoped[e.Target] == nil {
				continue
			}
			switch resourceID {
			case e.Source:
				distance[e.Target] = 1
				downstream[e.Target] = downstream[e.Target] || aiDownstream(e.Relation)
			case e.Target:
				distance[e.Source] = 1
			}
		}
		for _, e := range s.Edges {
			if _, seen := distance[e.Target]; !seen && downstream[e.Source] && aiDownstream(e.Relation) && scoped[e.Target] != nil {
				distance[e.Target] = 2
			}
		}
	}

	doc := aiEvidenceDoc{
		SnapshotTime: s.UpdatedAt.UTC(), Demo: demo, Namespace: namespace, View: view,
		InventoryWarningCount: len(s.Warnings), AttentionStatusTotals: map[string]int{},
		KindTotals: []aiKindTotal{}, Resources: []aiResourceFact{}, Relationships: []aiRelationFact{},
	}
	nodes := make([]*topology.Node, 0)
	counts := make(map[string]int)
	for _, n := range scoped {
		if _, ok := distance[n.ID]; distance != nil && !ok {
			continue
		}
		nodes = append(nodes, n)
		counts[aiIdentity(n.Kind, 253)]++
		status, priority := aiStatus(n.Status)
		if priority < 2 {
			doc.AttentionStatusTotals[status]++
		}
	}
	kinds := make([]aiKindTotal, 0, len(counts))
	for k, count := range counts {
		kinds = append(kinds, aiKindTotal{k, count})
	}
	slices.SortFunc(kinds, func(a, b aiKindTotal) int {
		return cmp.Or(cmp.Compare(b.Count, a.Count), strings.Compare(a.Kind, b.Kind))
	})
	priority := func(id string) int {
		_, p := aiStatus(scoped[id].Status)
		return p
	}
	nodeRank := func(id string) int {
		if resourceID != "" && id == resourceID {
			return -1
		}
		return priority(id)
	}
	slices.SortFunc(nodes, func(a, b *topology.Node) int {
		return cmp.Or(cmp.Compare(nodeRank(a.ID), nodeRank(b.ID)), cmp.Compare(distance[a.ID], distance[b.ID]), strings.Compare(a.ID, b.ID))
	})
	var links []topology.Edge
	for _, e := range s.Edges {
		_, from := distance[e.Source]
		_, to := distance[e.Target]
		if scoped[e.Source] != nil && scoped[e.Target] != nil && (distance == nil || from && to) {
			links = append(links, e)
		}
	}
	linkRank := func(e topology.Edge) int {
		rank := min(priority(e.Source), priority(e.Target))
		if e.Source == resourceID {
			rank = priority(e.Target)
		} else if e.Target == resourceID {
			rank = priority(e.Source)
		}
		if e.Relation == "contains" {
			rank += 3 // Prefer causal or dependency relationships to membership.
		}
		if resourceID != "" && e.Source != resourceID && e.Target != resourceID {
			rank += 6
		}
		return rank
	}
	slices.SortFunc(links, func(a, b topology.Edge) int {
		return cmp.Or(cmp.Compare(linkRank(a), linkRank(b)), strings.Compare(a.Source, b.Source),
			strings.Compare(a.Target, b.Target), strings.Compare(a.Relation, b.Relation))
	})
	doc.ResourceCount, doc.RelationshipCount = len(nodes), len(links)
	header, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	// Reserve room for all three sections, even if a cluster has thousands
	// of kinds or very long identifiers. Give unused space to later sections.
	left := aiEvidenceMaxBytes - len(header)
	var used int
	doc.KindTotals, used = aiSample(kinds, left/5, func(k aiKindTotal) aiKindTotal { return k })
	left -= used
	nodeBudget := left
	if len(links) != 0 {
		nodeBudget = left * 2 / 3
	}
	doc.Resources, used = aiSample(nodes, nodeBudget, func(n *topology.Node) aiResourceFact {
		r := aiProjectNode(n)
		r.Target = resourceID != "" && n.ID == resourceID
		return r
	})
	doc.Relationships, _ = aiSample(links, left-used, func(e topology.Edge) aiRelationFact {
		return aiRelationFact{aiNodeID(scoped[e.Source]), aiRelation(e.Relation), aiNodeID(scoped[e.Target])}
	})
	doc.Truncated = len(doc.KindTotals) < len(kinds) || len(doc.Resources) < len(nodes) || len(doc.Relationships) < len(links)
	b, err := json.Marshal(doc)
	if len(b) > aiEvidenceMaxBytes {
		return nil, errors.New("evidence exceeded byte limit")
	}
	return b, err
}

// Measure encoded rows, including punctuation. Only the closed DTOs above
// are serialized; even the first oversized candidate cannot grow the prompt.
func aiSample[A any, B aiKindTotal | aiResourceFact | aiRelationFact](items []A, budget int, project func(A) B) ([]B, int) {
	out := []B{}
	used := 0
	for _, item := range items {
		row := project(item)
		b, _ := json.Marshal(row)
		size := len(b)
		if len(out) > 0 {
			size++ // separating comma; header already included []
		}
		if used+size > budget {
			break
		}
		out = append(out, row)
		used += size
	}
	return out, used
}

var aiIdentityChars = regexp.MustCompile(`^[a-zA-Z0-9._:/+-]+$`)

func aiIdentity(s string, limit int) string {
	if s != "" && (len(s) > limit || !aiIdentityChars.MatchString(s)) {
		return "[omitted]"
	}
	return s
}

func aiNodeID(n *topology.Node) string {
	if id := aiIdentity(n.ID, 768); id == n.ID {
		return id
	}
	// Never splice text or collapse distinct endpoints into the same placeholder.
	sum := sha256.Sum256([]byte(n.ID))
	return fmt.Sprintf("omitted:%x", sum[:12])
}

// These fields can originate in CRs, controllers, or Event payloads. Merely
// looking like a "reason code" does not make an arbitrary string safe to send.
func aiStatus(s string) (string, int) {
	switch s {
	case "CrashLoopBackOff", "ErrImagePull", "ImagePullBackOff", "InvalidImageName", "ErrImageNeverPull", "CreateContainerConfigError",
		"CreateContainerError", "RunContainerError", "ContainerCannotRun", "Failed", "Error", "OOMKilled", "Evicted", "NodeLost",
		"ProgressDeadlineExceeded", "ReplicaFailure", "ReplicaSetCreateError", "FailedCreate", "Unavailable", "NotReady", "Unhealthy", "Degraded", "Warning", "Lost", "Unschedulable":
		return s, 0
	case "Pending", "Progressing", "Terminating", "Unknown", "ContainerCreating", "PodInitializing", "Released":
		return s, 1
	case "Ready", "Healthy", "Active", "Available", "Observed", "Running", "Succeeded", "Completed", "Complete", "Bound", "Normal", "ScaledDown":
		return s, 2
	default:
		return "Unclassified", 2
	}
}

func aiReason(s string) bool {
	if _, p := aiStatus(s); p == 0 {
		return true
	}
	switch s {
	case "BackOff", "FailedScheduling", "FailedMount", "FailedAttachVolume", "FailedDelete",
		"FailedBinding", "FailedCreatePodSandBox", "FailedKillPod", "FailedPostStartHook", "FailedPreStopHook", "FailedSync",
		"DeadlineExceeded", "BackoffLimitExceeded", "MinimumReplicasUnavailable", "MinimumReplicasAvailable", "NewReplicaSetAvailable",
		"ReplicaSetUpdated", "ScalingReplicaSet", "ContainersNotReady", "PodCompleted", "PodInitializing", "ContainerCreating",
		"KubeletReady", "KubeletNotReady", "SchedulingGated", "PodScheduled", "Pulled", "Pulling", "Created", "Started", "Killing", "Completed":
		return true
	}
	return false
}

func aiDownstream(s string) bool {
	switch s {
	case "owns", "selects", "routes-to", "has-endpoint-slice", "has-endpoints", "ready-endpoint", "not-ready-endpoint", "terminating-endpoint", "unknown-readiness-endpoint":
		return true
	}
	return false
}

func aiRelation(s string) string {
	switch s {
	case "contains", "pulls-with", "references-secret", "claims-volume", "reserved-for", "related-to", "terminates-tls-with", "uses-storage-class",
		"binds-role", "binds-subject", "uses-service-account", "requests-node", "scheduled-on", "uses-claim", "reads-config", "reads-secret":
		return s
	}
	if aiDownstream(s) {
		return s
	}
	return "unclassified"
}

func aiObject(v any) map[string]any { m, _ := v.(map[string]any); return m }
func aiString(v any) string         { s, _ := v.(string); return s }

func aiEachObject(v any, visit func(map[string]any)) {
	switch rows := v.(type) {
	case []any:
		for _, row := range rows {
			visit(aiObject(row))
		}
	case []map[string]any:
		for _, row := range rows {
			visit(row)
		}
	}
}

func aiCount(v any) *int64 {
	var i int64
	switch n := v.(type) {
	case int:
		i = int64(n)
	case int32:
		i = int64(n)
	case int64:
		i = n
	case float64:
		if n != math.Trunc(n) || n < 0 || n > math.MaxInt32 {
			return nil
		}
		i = int64(n)
	case json.Number:
		var err error
		if i, err = n.Int64(); err != nil {
			return nil
		}
	default:
		return nil
	}
	if i < 0 || i > math.MaxInt32 {
		return nil
	}
	return &i
}

func aiAddReason(codes *[]string, v any) {
	if code := aiString(v); aiReason(code) && !slices.Contains(*codes, code) {
		*codes = append(*codes, code)
	}
}

func aiProjectNode(n *topology.Node) aiResourceFact {
	status, _ := aiStatus(n.Status)
	r := aiResourceFact{ID: aiNodeID(n), Kind: aiIdentity(n.Kind, 253), Name: aiIdentity(n.Name, 253), Namespace: aiIdentity(n.Namespace, 63), Status: status}
	spec, st := aiObject(n.Manifest["spec"]), aiObject(n.Manifest["status"])
	group, _, grouped := strings.Cut(n.APIVersion, "/")
	if !grouped {
		group = ""
	}
	switch group + "/" + n.Kind {
	case "/Pod":
		aiAddReason(&r.Reasons, st["reason"])
		for _, key := range []string{"initContainerStatuses", "containerStatuses", "ephemeralContainerStatuses"} {
			aiEachObject(st[key], func(c map[string]any) {
				if count := aiCount(c["restartCount"]); count != nil {
					if r.Restarts == nil {
						r.Restarts = new(int64)
					}
					*r.Restarts += *count
				}
				state := aiObject(c["state"])
				aiAddReason(&r.Reasons, aiObject(state["waiting"])["reason"])
				aiAddReason(&r.Reasons, aiObject(state["terminated"])["reason"])
				last := aiObject(c["lastState"])
				aiAddReason(&r.LastTerminationReasons, aiObject(last["terminated"])["reason"])
			})
		}
	case "apps/Deployment", "apps/StatefulSet", "apps/ReplicaSet", "/ReplicationController":
		r.ReadyReplicas, r.DesiredReplicas = aiCount(st["readyReplicas"]), aiCount(spec["replicas"])
	case "apps/DaemonSet":
		r.ReadyReplicas, r.DesiredReplicas = aiCount(st["numberReady"]), aiCount(st["desiredNumberScheduled"])
	case "/Event", "events.k8s.io/Event":
		aiAddReason(&r.Reasons, n.Manifest["reason"]) // never note, message, action or reportingInstance
	case "/ComponentStatus":
		st = n.Manifest // its conditions are top level
	}
	aiEachObject(st["conditions"], func(c map[string]any) {
		t, value := aiString(c["type"]), aiString(c["status"])
		if value != "True" && value != "False" && value != "Unknown" {
			return
		}
		switch t {
		case "Ready", "Available", "Healthy", "Progressing", "Complete", "Failed", "Degraded", "ReplicaFailure",
			"ContainersReady", "PodScheduled", "Initialized", "PodReadyToStartContainers", "DiskPressure", "MemoryPressure",
			"PIDPressure", "NetworkUnavailable", "Established", "Accepted", "Programmed", "ResolvedRefs":
			if r.Conditions == nil {
				r.Conditions = map[string]string{}
			}
			r.Conditions[t] = value
			aiAddReason(&r.Reasons, c["reason"])
		}
	})
	slices.Sort(r.Reasons)
	slices.Sort(r.LastTerminationReasons)
	return r
}
