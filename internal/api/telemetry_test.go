package api

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"cluster-atlas/internal/cluster"
)

func TestTelemetryEndpoint(t *testing.T) {
	a := app(t, nil)
	const base = "/api/telemetry?context=__demo__&namespace=storefront"
	const dep = base + "&kind=Deployment&name=catalog"
	const pod = base + "&kind=Pod&name=" + demoBackoffPod
	for _, tc := range []struct {
		target       string
		status, pods int
	}{
		{dep, 200, 2}, {dep + "&uid=" + demoUIDPrefix + "2", 200, 2},
		{pod + "&uid=" + demoUIDPrefix + "5", 200, 1},
		{dep + "&uid=previous", 404, 0}, {base + "&kind=Deployment&name=missing", 404, 0},
		{base + "&kind=Pod&name=catalog", 404, 0}, {strings.Replace(pod, "storefront", "elsewhere", 1), 404, 0},
		{base + "&name=catalog", 400, 0}, {base + "&kind=Service&name=catalog", 400, 0},
		{dep + "&uid=", 400, 0}, {dep + "&uid=a&uid=b", 400, 0}, {dep + "&selector=app", 400, 0},
		{strings.Replace(dep, "namespace=storefront", "namespace=", 1), 400, 0},
		{strings.Replace(dep, "name=catalog", "name=..%2Fpod", 1), 400, 0},
	} {
		w := request(a, "GET", tc.target)
		if w.Code != tc.status || w.Header().Get("Content-Type") != "application/json" || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: %d %s", tc.target, w.Code, w.Body)
		}
		if w.Code == 200 {
			var v cluster.Telemetry
			if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil || v.PodCount != tc.pods || v.MeasuredPods != tc.pods || len(v.Events) == 0 || !v.Simulated || v.UID == "" || v.ObservedAt.IsZero() {
				t.Fatal("invalid fixture", err, w.Body)
			}
		}
	}
	if w := request(a, "POST", dep); w.Code != 405 || len(a.cache) != 0 {
		t.Fatal("allowed a write or populated snapshot cache")
	}
}

func TestTelemetrySimulationTracksRealTimeAndMembership(t *testing.T) {
	now := time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)
	read := func(at time.Time, kind, name string) cluster.Telemetry {
		t.Helper()
		v, exists := demoTelemetry(at, "storefront", kind, name)
		if !exists || v.MetricsWarning != "" || v.CPUMilli == nil || *v.CPUMilli <= 0 || v.MemoryBytes == nil || *v.MemoryBytes <= 0 {
			t.Fatal("missing demo sample", v)
		}
		return v
	}
	a, b := read(now, "Pod", demoReadyPod), read(now, "Pod", demoBackoffPod)
	dep := read(now, "Deployment", "catalog")
	if *a.CPUMilli+*b.CPUMilli != *dep.CPUMilli || *a.MemoryBytes+*b.MemoryBytes != *dep.MemoryBytes || !reflect.DeepEqual(dep, read(now, "Deployment", "catalog")) {
		t.Fatal("demo fixtures not deterministic or aggregate disagrees with Pods")
	}
	after := read(now.Add(20*time.Second), "Pod", demoReadyPod)
	if after.UID != a.UID || *after.CPUMilli == *a.CPUMilli || *after.MemoryBytes == *a.MemoryBytes || after.MetricAt == a.MetricAt || reflect.DeepEqual(a.Events, after.Events) {
		t.Fatalf("time did not advance simulated sources: %+v %+v", a, after)
	}
	instant := read(now.Add(time.Second), "Pod", demoReadyPod)
	if instant.MetricAt != a.MetricAt || !reflect.DeepEqual(a.Events, instant.Events) {
		t.Fatal("re-polling fabricated an extra sample or event")
	}
}
