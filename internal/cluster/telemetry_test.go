package cluster

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	tDepPath = "/apis/apps/v1/namespaces/shop/deployments/catalog"
	tRSPath  = "/apis/apps/v1/namespaces/shop/replicasets"
	tPodPath = "/api/v1/namespaces/shop/pods"
	tMetPath = "/apis/metrics.k8s.io/v1beta1/namespaces/shop/pods"
	tEvtPath = "/api/v1/namespaces/shop/events"
	tDep     = `{"kind":"Deployment","apiVersion":"apps/v1","metadata":{"name":"catalog","namespace":"shop","uid":"d"},"spec":{"replicas":15,"selector":{"matchLabels":{"app":"catalog"},"matchExpressions":[{"key":"tier","operator":"In","values":["api","web"]}]}}}`
	tPod     = `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"a","namespace":"shop","uid":"a","creationTimestamp":"2026-01-02T03:04:00Z"},"spec":{"containers":[{"name":"web"}]}}`
)

func ownedFixture(name, ownerKind, owner string, controller bool) string {
	return fmt.Sprintf(`{"metadata":{"name":%q,"uid":%q,"namespace":"shop","creationTimestamp":"2026-01-02T03:04:00Z","ownerReferences":[{"kind":%q,"name":%q,"uid":%q,"controller":%t}]},"spec":{"containers":[{"name":"web"}],"initContainers":[{"name":"init"}],"ephemeralContainers":[{"name":"debug"}]}}`, name, name, ownerKind, owner, owner, controller)
}

func listFixture(version, kind, next string, items ...string) string {
	return fmt.Sprintf(`{"apiVersion":%q,"kind":%q,"metadata":{"continue":%q},"items":[%s]}`, version, kind+"List", next, strings.Join(items, ","))
}

func usageFixture(name, at, cpu, memory string) string {
	return fmt.Sprintf(`{"kind":"PodMetrics","apiVersion":"metrics.k8s.io/v1beta1","metadata":{"namespace":"shop","name":%q},"timestamp":%q,"window":"15s","containers":[{"name":"web","usage":{"cpu":%q,"memory":%q}}]}`, name, at, cpu, memory)
}

func eventFixture(id, kind, name string) string {
	return fmt.Sprintf(`{"metadata":{"uid":%q,"namespace":"shop"},"involvedObject":{"uid":%q,"kind":%q,"name":%q,"namespace":"shop"},"type":"Warning","reason":"BackOff","message":"secret in event message","lastTimestamp":"2026-01-01T00:00:00Z","count":1,"series":{"count":7,"lastObservedTime":"2026-01-02T03:04:45Z"}}`, id, name, kind, name)
}

func TestTelemetryDeploymentMembershipAndCoverage(t *testing.T) {
	const at = "2026-01-02T03:04:45Z"
	const selector = "app=catalog,tier in (api,web)"
	const metrics = "metrics.k8s.io/v1beta1"
	calls := atomic.Int32{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		q, path := r.URL.Query(), r.URL.Path
		if r.Method != "GET" || (path != tDepPath && q.Get("limit") != "50") ||
			(path != tDepPath && path != tEvtPath && q.Get("labelSelector") != selector) {
			t.Errorf("unscoped read: %s %s", r.Method, r.URL)
		}
		var body string
		switch path {
		case tDepPath:
			body = tDep
		case tRSPath:
			if q.Get("continue") == "" {
				body = listFixture("apps/v1", "ReplicaSet", "rs+token", ownedFixture("false", "Deployment", "catalog", false), ownedFixture("foreign", "Deployment", "foreign", true))
			} else if q.Get("continue") == "rs+token" {
				body = listFixture("apps/v1", "ReplicaSet", "", strings.Replace(ownedFixture("rs", "Deployment", "catalog", true), `"uid":"catalog"`, `"uid":"d"`, 1))
			}
		case tPodPath:
			if q.Get("continue") == "" {
				body = listFixture("v1", "Pod", "pod-token", ownedFixture("a", "ReplicaSet", "rs", true), ownedFixture("overlap", "ReplicaSet", "foreign", true))
			} else {
				body = listFixture("v1", "Pod", "", ownedFixture("b", "ReplicaSet", "rs", true), ownedFixture("not-controlled", "ReplicaSet", "rs", false))
			}
		case tMetPath:
			if q.Get("continue") == "" {
				body = listFixture(metrics, "PodMetrics", "m-token", usageFixture("overlap", at, "100", "100Gi"), usageFixture("b", "2026-01-02T03:03:00Z", "1", "1Gi"))
			} else {
				u := usageFixture("a", at, "250000n", "42Mi")
				u = strings.Replace(u, `}}]}`, `}},{"name":"debug","usage":{"cpu":"2m","memory":"1Ki"}}]}`, 1)
				body = listFixture(metrics, "PodMetrics", "", u)
			}
		case tEvtPath:
			switch q.Get("fieldSelector") {
			case "involvedObject.uid=d":
				ev := strings.Replace(eventFixture("e-d", "Deployment", "catalog"), `"uid":"catalog"`, `"uid":"d"`, 1)
				body = listFixture("v1", "Event", "", ev)
			case "involvedObject.uid=rs":
				body = listFixture("v1", "Event", "", eventFixture("e-rs", "ReplicaSet", "rs"))
			case "involvedObject.uid=a":
				if q.Get("continue") == "" {
					body = listFixture("v1", "Event", "next", eventFixture("foreign", "Pod", "overlap"))
				} else {
					body = listFixture("v1", "Event", "", eventFixture("e-a", "Pod", "a"))
				}
			case "involvedObject.uid=b":
				ev := strings.Replace(eventFixture("e-b", "Pod", "b"), "BackOff", "private string in reason", 1)
				body = listFixture("v1", "Event", "", ev)
			}
		}
		if body == "" {
			t.Error("unexpected Kubernetes request", r.URL)
			w.WriteHeader(404)
		}
		fmt.Fprint(w, body)
	}))
	defer server.Close()
	kubeconfig(t, server.URL)
	v, err := ReadTelemetry(context.Background(), "a-context", "shop", "Deployment", "catalog", "d")
	if err != nil || v.UID != "d" || v.Simulated || v.ObservedAt.IsZero() || v.PodCount != 2 || v.MeasuredPods != 1 ||
		v.CPUMilli == nil || math.Abs(*v.CPUMilli-2.25) > 1e-8 || v.MemoryBytes == nil || *v.MemoryBytes != 42*(1<<20)+1024 ||
		v.MetricAt != at || v.PodsWarning != "" || !strings.Contains(v.MetricsWarning, "1 of 2") || v.EventsWarning != "" {
		t.Fatalf("unexpected observation: %+v err=%v", v, err)
	}
	if v.Pods[0].Name != "a" || v.Pods[1].Name != "b" || !slices.Equal(v.Pods[0].Containers, []string{"web", "init", "debug"}) || len(v.Events) != 4 || calls.Load() != 12 {
		t.Fatalf("unexpected membership or request fanout: %+v, %d calls", v, calls.Load())
	}
	for _, e := range v.Events {
		if e.Count != 7 || e.At != at || (e.UID == "e-b" && e.Reason != "Unspecified") {
			t.Fatal("wrong event series", e)
		}
	}
	b, _ := json.Marshal(v)
	if strings.Contains(string(b), "private string") || strings.Contains(string(b), "secret") {
		t.Fatal("raw event text leaked")
	}
}

func TestTelemetryIndependentSources(t *testing.T) {
	const at = "2026-01-02T03:05:00Z"
	for _, tc := range []struct {
		name, kind, change                string
		rs, pod, usage, events            int
		known, measured                   int
		wantPodWarning, wantEventsWarning string
	}{
		{"unavailable metrics", "Pod", "", 0, 0, 503, 200, 1, 0, "", ""},
		{"denied metrics", "Pod", "", 0, 0, 403, 200, 1, 0, "", ""},
		{"unavailable events", "Pod", "", 0, 0, 200, 403, 1, 1, "", "403"},
		{"replicasets denied", "Deployment", "", 403, 0, 0, 200, 0, 0, "403", "confirmed"},
		{"pods denied", "Deployment", "", 200, 403, 0, 200, 0, 0, "403", "confirmed"},
		{"scaled to zero", "Deployment", "", 200, 200, 0, 200, 0, 0, "", ""},
		{"malformed quantity", "Pod", "quantity", 0, 0, 200, 200, 1, 0, "", ""},
		{"sample window predates pod", "Pod", "window", 0, 0, 200, 200, 1, 0, "", ""},
		{"metrics UID replaced", "Pod", "uid", 0, 0, 200, 200, 1, 0, "", ""},
		{"missing time", "Pod", "time", 0, 0, 200, 200, 1, 0, "", ""},
		{"partial containers", "Pod", "missing", 0, 0, 200, 200, 1, 0, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				code, body := 0, ""
				switch r.URL.Path {
				case tDepPath:
					code, body = 200, tDep
				case tRSPath:
					code, body = tc.rs, listFixture("apps/v1", "ReplicaSet", "", strings.Replace(ownedFixture("rs", "Deployment", "catalog", true), `"uid":"catalog"`, `"uid":"d"`, 1))
				case tPodPath:
					code, body = tc.pod, listFixture("v1", "Pod", "")
				case tPodPath + "/a":
					code, body = 200, tPod
					if tc.change == "missing" {
						body = strings.Replace(body, `{"name":"web"}]`, `{"name":"web"},{"name":"sidecar"}]`, 1)
					}
				case tMetPath + "/a":
					code, body = tc.usage, usageFixture("a", at, "0", "0")
					switch tc.change {
					case "quantity":
						body = strings.Replace(body, `"cpu":"0"`, `"cpu":"bad"`, 1)
					case "window":
						body = strings.Replace(body, at, "2026-01-02T03:04:10Z", 1)
					case "uid":
						body = strings.Replace(body, `"metadata":{`, `"metadata":{"uid":"old",`, 1)
					case "time":
						body = strings.Replace(body, at, "", 1)
					}
				case tEvtPath:
					code, body = tc.events, listFixture("v1", "Event", "", eventFixture("e-a", "Pod", "a"))
				}
				if code == 0 {
					t.Errorf("unexpected read %s", r.URL)
					code = 500
				}
				w.WriteHeader(code)
				if code != 200 {
					body = "sensitive upstream message"
				}
				fmt.Fprint(w, body)
			}))
			defer server.Close()
			kubeconfig(t, server.URL)
			name := "catalog"
			if tc.kind == "Pod" {
				name = "a"
			}
			v, err := ReadTelemetry(context.Background(), "a-context", "shop", tc.kind, name, "")
			hasWarning := func(got, want string) bool {
				return (got == "" && want == "") || (want != "" && strings.Contains(got, want))
			}
			if err != nil || v.PodCount != tc.known || v.MeasuredPods != tc.measured || !hasWarning(v.PodsWarning, tc.wantPodWarning) || !hasWarning(v.EventsWarning, tc.wantEventsWarning) ||
				strings.Contains(v.EventsWarning+v.MetricsWarning+v.PodsWarning, "sensitive") {
				t.Fatalf("wrong partial observation %+v, %v", v, err)
			}
			if tc.measured == 0 && (v.CPUMilli != nil || v.MemoryBytes != nil || v.MetricAt != "") {
				t.Fatal("reported usage without a sample", v)
			}
			if tc.measured > 0 && (v.CPUMilli == nil || *v.CPUMilli != 0 || v.MemoryBytes == nil || *v.MemoryBytes != 0 || v.MetricAt != at || v.MetricsWarning != "") {
				t.Fatal("lost measured zero", v)
			}
			if tc.usage >= 400 && !strings.Contains(v.MetricsWarning, fmt.Sprintf("HTTP %d", tc.usage)) ||
				tc.known > tc.measured && v.MetricsWarning == "" || tc.kind == "Pod" && tc.events == 200 && len(v.Events) != 1 {
				t.Fatal("suppressed independent source or missing coverage warning", v)
			}
		})
	}
}

func TestTelemetryVerifiesRootBeforeReads(t *testing.T) {
	for _, tc := range []struct {
		code      int
		body, uid string
		want      int
	}{
		{200, tPod, "predecessor", 404},
		{404, "sensitive upstream message", "", 404},
		{403, "sensitive upstream message", "", 403},
		{200, `{"apiVersion":"v1","kind":"Status","code":401,"message":"sensitive upstream message"}`, "", 401},
		{200, strings.Replace(tPod, `"shop"`, `"other"`, 1), "", 502},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != tPodPath+"/a" {
				t.Errorf("read subordinate source for unverified root: %s", r.URL)
			}
			w.WriteHeader(tc.code)
			fmt.Fprint(w, tc.body)
		}))
		kubeconfig(t, server.URL)
		_, err := ReadTelemetry(context.Background(), "a-context", "shop", "Pod", "a", tc.uid)
		server.Close()
		if err == nil || AccessStatus(err) != tc.want || strings.Contains(err.Error(), "sensitive") {
			t.Fatalf("expected sanitized %d, got %v", tc.want, err)
		}
	}
}

func TestTelemetryListBudgetAndCancellation(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		fmt.Fprint(w, listFixture("v1", "Event", fmt.Sprintf("token-%d", n), eventFixture("one", "Pod", "a")))
	}))
	defer server.Close()
	base, _ := url.Parse(server.URL)
	r := &reader{base, server.Client()}
	visits := 0
	err := telemetryList(context.Background(), r, tEvtPath, "v1", "Event", url.Values{}, func(workloadEvent) { visits++ })
	if !errors.Is(err, errTelemetryLimit) || calls.Load() != telemetryMaxPages || visits != telemetryMaxPages {
		t.Fatal("unbounded pages or missing truncation warning", err, calls.Load(), visits)
	}
	ctx, cancel := context.WithCancel(context.Background())
	canceled := make(chan struct{})
	blocked := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cancel()
		select {
		case <-r.Context().Done():
			close(canceled)
		case <-time.After(2 * time.Second):
			t.Error("telemetry did not cancel Kubernetes read")
		}
	}))
	defer blocked.Close()
	kubeconfig(t, blocked.URL)
	_, err = ReadTelemetry(ctx, "a-context", "shop", "Pod", "a", "")
	if !errors.Is(err, context.Canceled) {
		t.Fatal("cancellation lost", err)
	}
	select {
	case <-canceled:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream still running")
	}
}

func TestTelemetryBoundsUnpaginatedLists(t *testing.T) {
	tests := []struct {
		body  string
		count int
		ok    bool
	}{
		{`{"kind":"EventList","apiVersion":"v1"}`, 0, false},
		{`{"kind":"EventList","apiVersion":"v1","items":null}`, 0, true},
		{`{"kind":"EventList","apiVersion":"v1","items":[` + strings.Repeat("{},", telemetryMaxItems) + "{}]}", telemetryMaxItems, false},
	}
	for _, tc := range tests {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			fmt.Fprint(w, tc.body)
		}))
		base, _ := url.Parse(server.URL)
		reader := &reader{base, server.Client()}
		n := 0
		err := telemetryList(context.Background(), reader, tEvtPath, "v1", "Event", url.Values{}, func(workloadEvent) { n++ })
		server.Close()
		if (err == nil) != tc.ok || n != tc.count {
			t.Fatalf("incorrect list coverage: %d items, err=%v", n, err)
		}
	}
}

func TestTelemetryLargeDeploymentEventsNoPerPodFanout(t *testing.T) {
	scope := telemetryScope{namespace: "shop", subjects: map[string]string{}}
	for i := range 100 {
		name := fmt.Sprintf("p-%d", i)
		scope.subjects[name] = "Pod/" + name
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != tEvtPath || r.URL.Query().Get("limit") == "" {
			t.Errorf("unscoped large Deployment event read: %s", r.URL)
		}
		fmt.Fprint(w, listFixture("v1", "Event", "", eventFixture("selected", "Pod", "p-5"), eventFixture("other", "Pod", "unrelated")))
	}))
	defer server.Close()
	base, _ := url.Parse(server.URL)
	events, warning := scope.readEvents(context.Background(), &reader{base, server.Client()})
	if calls.Load() != 1 || warning != "" || len(events) != 1 || events[0].UID != "selected" {
		t.Fatal("wrong namespace membership or fanout", events, warning, calls.Load())
	}
}
