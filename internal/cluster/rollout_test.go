package cluster

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

const (
	rolloutSTSPath = "/apis/apps/v1/namespaces/shop/statefulsets/catalog"
	rolloutDep     = `{"kind":"Deployment","apiVersion":"apps/v1","metadata":{"name":"catalog","uid":"d","namespace":"shop","generation":2},"spec":{"replicas":2,"selector":{"matchExpressions":[{"key":"app","operator":"In","values":["catalog"]}]}},"status":{"observedGeneration":2,"replicas":3,"readyReplicas":2,"updatedReplicas":1,"availableReplicas":2}}`
)

// Every observation uses a real kubeconfig and HTTP reader, with only the
// upstream Kubernetes API simulated. No secrets, kubectl, or cluster needed.
func rolloutServer(t *testing.T, serve func(*http.Request) (int, string)) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("User-Agent") != "cluster-atlas/read-only" {
			t.Errorf("unexpected Kubernetes operation: %s %s", r.Method, r.URL)
		}
		code, body := serve(r)
		if code == 0 {
			t.Errorf("unexpected Kubernetes GET %s", r.URL)
			code = 500
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		fmt.Fprint(w, body)
	}))
	t.Cleanup(server.Close)
	kubeconfig(t, server.URL)
	t.Setenv("ATLAS_HOST_LOOPBACK", "0")
}

func rolloutChild(name, kind, owner, uid, revision string, pod bool) string {
	spec, status := fmt.Sprintf(`{"selector":{"matchLabels":{"app":"catalog","revision":%q}}}`, revision), `{}`
	if pod {
		spec = `{"nodeName":"worker-a","containers":[{"name":"web","env":[{"name":"PASSWORD","value":"private-canary"}]}]}`
		status = `{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]}`
	}
	return fmt.Sprintf(`{"metadata":{"namespace":"shop","uid":%q,"name":%q,"labels":{"app":"catalog","revision":%q},"ownerReferences":[{"apiVersion":"apps/v1","kind":%q,"name":%q,"uid":%q,"controller":true}]},"spec":%s,"status":%s}`, name, name, revision, kind, owner, uid, spec, status)
}

func TestRolloutDeploymentRollingMembership(t *testing.T) {
	rsOld := rolloutChild("old", "Deployment", "catalog", "d", "old", false)
	rsNew := rolloutChild("new", "Deployment", "catalog", "d", "new", false)
	pOld := rolloutChild("old-pod", "ReplicaSet", "old", "old", "old", true)
	pNew := rolloutChild("new-pod", "ReplicaSet", "new", "new", "new", true)
	pNew = strings.ReplaceAll(pNew, `"nodeName":"worker-a",`, "")
	pNew = strings.Replace(pNew, `"phase":"Running","conditions":[{"type":"Ready","status":"True"}`, `"phase":"Pending","conditions":[{"type":"PodScheduled","status":"False","reason":"Unschedulable","message":"private-canary"}`, 1)
	const selector = "app in (catalog)"
	rolloutServer(t, func(r *http.Request) (int, string) {
		q := r.URL.Query()
		if (r.URL.Path == tRSPath || r.URL.Path == tPodPath) && (q.Get("labelSelector") != selector || q.Get("limit") != "50") {
			t.Errorf("unscoped list %s", r.URL)
		}
		switch r.URL.Path {
		case tDepPath:
			return 200, rolloutDep
		case tRSPath:
			if q.Get("continue") == "" {
				return 200, listFixture("apps/v1", "ReplicaSet", "page2", rsNew,
					rolloutChild("same-name-old-uid", "Deployment", "catalog", "prior", "bad", false),
					strings.ReplaceAll(rolloutChild("wrong-label", "Deployment", "catalog", "d", "bad", false), `"app":"catalog"`, `"app":"other"`))
			}
			return 200, listFixture("apps/v1", "ReplicaSet", "", rsOld)
		case tPodPath:
			return 200, listFixture("v1", "Pod", "", pOld, pNew,
				rolloutChild("not-owned", "ReplicaSet", "new", "previous-uid", "new", true),
				rolloutChild("wrong-name", "ReplicaSet", "other", "new", "new", true),
				rolloutChild("wrong-revision", "ReplicaSet", "new", "new", "old", true),
				strings.ReplaceAll(rolloutChild("not-controller", "ReplicaSet", "new", "new", "new", true), `"controller":true`, `"controller":false`),
				strings.ReplaceAll(rolloutChild("cross-ns", "ReplicaSet", "new", "new", "new", true), `"shop"`, `"other"`),
				strings.ReplaceAll(rolloutChild("custom", "ReplicaSet", "new", "new", "new", true), `"apps/v1"`, `"custom.example/v1"`))
		case tEvtPath:
			if !slices.Contains([]string{"involvedObject.uid=d", "involvedObject.uid=new", "involvedObject.uid=old", "involvedObject.uid=new-pod", "involvedObject.uid=old-pod"}, q.Get("fieldSelector")) {
				t.Error("event query outside verified membership", r.URL)
			}
			return 200, listFixture("v1", "Event", "", eventFixture("keep", "Pod", "old-pod"), eventFixture("discard", "Pod", "not-owned"))
		}
		return 0, ""
	})
	v, err := ReadRollout(context.Background(), "a-context", "shop", "Deployment", "catalog", "d")
	if err != nil || v.UID != "d" || v.Phase != "Progressing" || v.Desired != 2 || v.Ready != 2 || v.ObservedAt.IsZero() || len(v.Warnings) != 0 ||
		!slices.Equal(v.ReplicaSets, []RolloutReplicaSet{{UID: "new", Name: "new"}, {UID: "old", Name: "old"}}) || len(v.Pods) != 2 || len(v.Events) != 1 || v.Events[0].UID != "keep" {
		t.Fatalf("wrong rollout: %+v, %v", v, err)
	}
	newPod, oldPod := v.Pods[0], v.Pods[1]
	if newPod.UID != "new-pod" || newPod.OwnerUID != "new" || newPod.NodeName != "" || newPod.Ready || newPod.Phase != "Pending" || newPod.Reason != "Unschedulable" ||
		oldPod.UID != "old-pod" || oldPod.OwnerUID != "old" || oldPod.NodeName != "worker-a" || !oldPod.Ready || !slices.Equal(oldPod.Containers, []string{"web"}) {
		t.Fatal("wrong placement or pod status", v.Pods)
	}
	data, _ := json.Marshal(v)
	if strings.Contains(string(data), "private-canary") || strings.Contains(string(data), "secret in event message") {
		t.Fatal("raw workload or event data reached client")
	}
}

func TestRolloutStatefulSetDirectMembershipAndRevisions(t *testing.T) {
	const root = `{"apiVersion":"apps/v1","kind":"StatefulSet","metadata":{"name":"catalog","uid":"db","namespace":"shop","generation":4},"spec":{"replicas":2,"selector":{"matchLabels":{"app":"catalog"}}},"status":{"observedGeneration":4,"replicas":2,"readyReplicas":2,"updatedReplicas":2,"currentRevision":"rev2","updateRevision":"rev2"}}`
	for _, tc := range []struct{ name, from, to, phase string }{
		{"complete", "", "", "Complete"},
		{"old revision still ready", `"updatedReplicas":2,"currentRevision":"rev2"`, `"updatedReplicas":1,"currentRevision":"rev1"`, "Progressing"},
		{"stale status", `"observedGeneration":4`, `"observedGeneration":3`, "WaitingForController"},
		{"missing revision", `"updateRevision":"rev2"`, `"updateRevision":""`, "Progressing"},
		{"OnDelete", `"spec":{`, `"spec":{"updateStrategy":{"type":"OnDelete"},`, "OnDelete"},
		{"partition", `"spec":{`, `"spec":{"updateStrategy":{"type":"RollingUpdate","rollingUpdate":{"partition":1}},`, "Partitioned"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := root
			if tc.from != "" {
				body = strings.Replace(body, tc.from, tc.to, 1)
			}
			if tc.phase == "Partitioned" || tc.phase == "OnDelete" {
				body = strings.Replace(body, `"updatedReplicas":2,"currentRevision":"rev2"`, `"updatedReplicas":1,"currentRevision":"rev1"`, 1)
			}
			rolloutServer(t, func(r *http.Request) (int, string) {
				switch r.URL.Path {
				case rolloutSTSPath:
					return 200, body
				case tPodPath:
					if r.URL.Query().Get("labelSelector") != "app=catalog" {
						t.Error("missing StatefulSet selector")
					}
					return 200, listFixture("v1", "Pod", "",
						rolloutChild("catalog-1", "StatefulSet", "catalog", "db", "new", true),
						rolloutChild("catalog-0", "StatefulSet", "catalog", "db", "old", true),
						rolloutChild("wrong", "StatefulSet", "catalog", "old-db", "old", true),
						rolloutChild("wrong-kind", "ReplicaSet", "catalog", "db", "old", true))
				case tEvtPath:
					return 200, listFixture("v1", "Event", "")
				}
				return 0, ""
			})
			v, err := ReadRollout(context.Background(), "a-context", "shop", "StatefulSet", "catalog", "db")
			if err != nil || v.Phase != tc.phase || v.Desired != 2 || v.Ready != 2 || len(v.ReplicaSets) != 0 || len(v.Pods) != 2 || v.Pods[0].UID != "catalog-0" || v.Pods[0].OwnerUID != "db" {
				t.Fatal(v, err)
			}
		})
	}
}

func TestRolloutPodPhases(t *testing.T) {
	for _, tc := range []struct {
		name, status, phase, reason string
		ready                       int
	}{
		{"unscheduled", `"phase":"Pending","hostIP":"10.1.1.1"`, "Pending", "", 0},
		{"running not ready", `"phase":"Running","containerStatuses":[{"ready":true}],"conditions":[{"type":"Ready","status":"False","reason":"ReadinessGatesNotReady"}]`, "Running", "ReadinessGatesNotReady", 0},
		{"ready", `"phase":"Running","conditions":[{"type":"Ready","status":"True"}]`, "Ready", "", 1},
		{"succeeded", `"phase":"Succeeded","containerStatuses":[{"state":{"terminated":{"exitCode":0,"reason":"Completed"}}}]`, "Succeeded", "Completed", 0},
		{"failed", `"phase":"Failed","reason":"Evicted","conditions":[{"type":"Ready","status":"True"}]`, "Failed", "Evicted", 0},
		{"crash loop", `"phase":"Running","containerStatuses":[{"state":{"waiting":{"reason":"CrashLoopBackOff","message":"private-canary"}}}]`, "Running", "CrashLoopBackOff", 0},
		{"unreported", `"reason":"private canary with spaces"`, "Unknown", "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rolloutServer(t, func(r *http.Request) (int, string) {
				switch r.URL.Path {
				case tPodPath + "/a":
					return 200, strings.TrimSuffix(tPod, "}") + `,"status":{` + tc.status + `}}`
				case tEvtPath:
					return 200, listFixture("v1", "Event", "")
				}
				return 0, ""
			})
			v, err := ReadRollout(context.Background(), "a-context", "shop", "Pod", "a", "a")
			if err != nil || v.Phase != tc.phase || v.Ready != tc.ready || v.Desired != 1 || len(v.Pods) != 1 || v.Pods[0].Ready != (tc.ready == 1) ||
				v.Pods[0].Reason != tc.reason || v.Pods[0].NodeName != "" || v.Pods[0].OwnerUID != "" || !slices.Equal(v.Pods[0].Containers, []string{"web"}) ||
				v.Events == nil || v.Warnings == nil || v.ReplicaSets == nil {
				t.Fatal(v, err)
			}
		})
	}
}

func TestRolloutPodRunningContainers(t *testing.T) {
	const body = `{
	  "metadata":{},
	  "spec":{
	    "containers":[{"name":"web"},{"name":"waiting"},{"name":"stopped"},{"name":"wrong-type"}],
	    "initContainers":[{"name":"bootstrap"},{"name":"sidecar"}],
	    "ephemeralContainers":[{"name":"debug"},{"name":"old-debug"}]
	  },
	  "status":{
	    "phase":"Running",
	    "containerStatuses":[{"name":"web","state":{"running":{}}},{"name":"waiting","state":{"waiting":{}},"lastState":{"running":{}}},{"name":"stopped","state":{"terminated":{}}},{"name":"undeclared","state":{"running":{}}}],
	    "initContainerStatuses":[{"name":"bootstrap","state":{"terminated":{}}},{"name":"sidecar","state":{"running":{}}},{"name":"wrong-type","state":{"running":{}}}],
	    "ephemeralContainerStatuses":[{"name":"debug","state":{"running":{}}},{"name":"old-debug","lastState":{"running":{}}}]
	  }
	}`
	for _, tc := range []struct {
		name, body string
		running    []string
	}{
		{"running despite readiness unknown", body, []string{"web", "sidecar", "debug"}},
		{"terminating", strings.Replace(body, `"metadata":{}`, `"metadata":{"deletionTimestamp":"2026-01-02T03:04:05Z"}`, 1), []string{}},
		{"pending", strings.Replace(body, `"Running"`, `"Pending"`, 1), []string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var o rolloutObject
			if err := json.Unmarshal([]byte(tc.body), &o); err != nil {
				t.Fatal(err)
			}
			p := o.pod()
			if p.RunningContainers == nil || !slices.Equal(p.RunningContainers, tc.running) || !slices.Equal(p.Containers, []string{"web", "waiting", "stopped", "wrong-type", "bootstrap", "sidecar", "debug", "old-debug"}) {
				t.Fatalf("declared=%v running=%v", p.Containers, p.RunningContainers)
			}
		})
	}
}

func TestRolloutDeploymentConditionsAndIncompleteCoverage(t *testing.T) {
	for _, tc := range []struct{ name, from, to, phase string }{
		{"complete", `"replicas":3,"readyReplicas":2,"updatedReplicas":1`, `"replicas":2,"readyReplicas":2,"updatedReplicas":2`, "Complete"},
		{"waiting for availability", `"replicas":3,"readyReplicas":2,"updatedReplicas":1,"availableReplicas":2`, `"replicas":2,"readyReplicas":2,"updatedReplicas":2,"availableReplicas":1`, "Progressing"},
		{"scaled to zero", `"replicas":2,"selector"`, `"replicas":0,"selector"`, "Complete"},
		{"paused", `"spec":{`, `"spec":{"paused":true,`, "Paused"},
		{"deadline", `"status":{`, `"status":{"conditions":[{"type":"Progressing","status":"False","reason":"ProgressDeadlineExceeded"}],`, "Failed"},
		{"replica failure", `"status":{`, `"status":{"conditions":[{"type":"ReplicaFailure","status":"True","reason":"FailedCreate"}],`, "Failed"},
		{"stale condition and counts", `"observedGeneration":2`, `"observedGeneration":1,"conditions":[{"type":"Progressing","status":"False","reason":"ProgressDeadlineExceeded"}]`, "WaitingForController"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := strings.Replace(rolloutDep, tc.from, tc.to, 1)
			ready := 2
			if tc.name == "scaled to zero" {
				body = strings.Replace(body, `,"replicas":3,"readyReplicas":2,"updatedReplicas":1,"availableReplicas":2`, "", 1)
				ready = 0
			}
			rolloutServer(t, func(r *http.Request) (int, string) {
				switch r.URL.Path {
				case tDepPath:
					return 200, body
				case tRSPath, tEvtPath:
					return 403, "private-canary"
				}
				return 0, ""
			})
			v, err := ReadRollout(context.Background(), "a-context", "shop", "Deployment", "catalog", "d")
			w := strings.Join(v.Warnings, " ")
			if err != nil || v.Phase != tc.phase || v.Ready != ready || v.Desired != ready || !strings.Contains(w, "ReplicaSet list incomplete: HTTP 403") ||
				!strings.Contains(w, "event list incomplete: HTTP 403") || strings.Contains(w, "private-canary") || len(v.Pods)+len(v.Events)+len(v.ReplicaSets) != 0 {
				t.Fatal(v, err)
			}
		})
	}
}

func TestRolloutPartialPagePreservesVerifiedMembers(t *testing.T) {
	rolloutServer(t, func(r *http.Request) (int, string) {
		switch r.URL.Path {
		case tDepPath:
			return 200, rolloutDep
		case tRSPath:
			return 200, listFixture("apps/v1", "ReplicaSet", "", rolloutChild("current", "Deployment", "catalog", "d", "rev", false))
		case tPodPath:
			if r.URL.Query().Get("continue") == "" {
				return 200, listFixture("v1", "Pod", "p2", rolloutChild("a", "ReplicaSet", "current", "current", "rev", true))
			}
			return 403, "private-canary"
		case tEvtPath:
			return 200, listFixture("v1", "Event", "", eventFixture("event-a", "Pod", "a"))
		}
		return 0, ""
	})
	v, err := ReadRollout(context.Background(), "a-context", "shop", "Deployment", "catalog", "d")
	if err != nil || v.Ready != 2 || len(v.Pods) != 1 || len(v.Events) != 1 || len(v.Warnings) != 1 || !strings.Contains(v.Warnings[0], "Pod list incomplete: HTTP 403") {
		t.Fatal(v, err)
	}
}

func TestRolloutSelectorsAndPageLimitsFailClosed(t *testing.T) {
	const rootSelector = `{"matchExpressions":[{"key":"app","operator":"In","values":["catalog"]}]}`
	for _, mode := range []string{"empty workload selector", "invalid ReplicaSet selector", "truncated Pod pages"} {
		t.Run(mode, func(t *testing.T) {
			var podReads atomic.Int32
			rolloutServer(t, func(r *http.Request) (int, string) {
				switch r.URL.Path {
				case tDepPath:
					if mode == "empty workload selector" {
						return 200, strings.Replace(rolloutDep, rootSelector, "{}", 1)
					}
					return 200, rolloutDep
				case tRSPath:
					if mode == "empty workload selector" {
						t.Error("listed ReplicaSets without a valid workload selector")
					}
					rs := rolloutChild("rs", "Deployment", "catalog", "d", "rev", false)
					if mode == "invalid ReplicaSet selector" {
						rs = strings.Replace(rs, `"matchLabels":{"app":"catalog","revision":"rev"}`, `"matchExpressions":[{"key":"app","operator":"bogus"}]`, 1)
					}
					return 200, listFixture("apps/v1", "ReplicaSet", "", rs)
				case tPodPath:
					n := podReads.Add(1)
					if mode != "truncated Pod pages" {
						t.Error("listed Pods without a valid selector")
						return 400, ""
					}
					return 200, listFixture("v1", "Pod", fmt.Sprint(n), rolloutChild(fmt.Sprintf("pod-%d", n), "ReplicaSet", "rs", "rs", "rev", true))
				case tEvtPath:
					return 200, listFixture("v1", "Event", "")
				}
				return 0, ""
			})
			v, err := ReadRollout(context.Background(), "a-context", "shop", "Deployment", "catalog", "d")
			if err != nil || len(v.Warnings) == 0 || v.Ready != 2 || len(v.Pods) != int(podReads.Load()) {
				t.Fatal(v, err)
			}
			if mode == "truncated Pod pages" && podReads.Load() != telemetryMaxPages {
				t.Fatal("Pod list page limit not enforced", podReads.Load())
			}
		})
	}
}

func TestRolloutRootErrorsDoNotReadChildren(t *testing.T) {
	for _, tc := range []struct {
		name, body, uid, message string
		code, wantStatus         int
	}{
		{"gone", "private-canary", "a", "Gone", 404, 410},
		{"gone Status", `{"apiVersion":"v1","kind":"Status","code":404,"message":"private-canary"}`, "a", "Gone", 200, 410},
		{"replaced", tPod, "predecessor", "Replaced", 200, 409},
		{"denied root", "private-canary", "a", "403", 403, 403},
		{"wrong namespace", strings.Replace(tPod, `"shop"`, `"other"`, 1), "a", "identity", 200, 502},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			rolloutServer(t, func(r *http.Request) (int, string) {
				calls.Add(1)
				if r.URL.Path != tPodPath+"/a" {
					t.Error("read descendants for unverified root", r.URL)
				}
				return tc.code, tc.body
			})
			_, err := ReadRollout(context.Background(), "a-context", "shop", "Pod", "a", tc.uid)
			if err == nil || AccessStatus(err) != tc.wantStatus || !strings.Contains(err.Error(), tc.message) || strings.Contains(err.Error(), "private-canary") || calls.Load() != 1 {
				t.Fatalf("expected sanitized %d %q and one read, got %v (%d reads)", tc.wantStatus, tc.message, err, calls.Load())
			}
		})
	}
}
