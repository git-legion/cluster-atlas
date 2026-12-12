package api

import (
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"cluster-atlas/internal/cluster"
)

const demoUIDPrefix = "d0000000-0000-4000-8000-00000000000"

type demoPodFixture struct {
	namespace, name, uid string
	phase, baseCPU, baseMi int
	reason, eventType string
}

var demoMetricPods = [...]demoPodFixture{
	{"storefront", demoBackoffPod, demoUIDPrefix + "5", 5, 23, 55, "BackOff", "Warning"},
	{"storefront", demoReadyPod, demoUIDPrefix + "4", 2, 45, 80, "Started", "Normal"},
	{"staging", "catalog-canary", "demo-staging-catalog-canary", 7, 45, 80, "Started", "Normal"},
}

func (p demoPodFixture) metric(now time.Time) cluster.PodMetric {
	at := now.UTC().Truncate(5*time.Second)
	tick := float64(at.Unix()/5%360 + int64(p.phase))
	return cluster.PodMetric{
		Name: p.name, UID: p.uid, MetricAt: at,
		CPUMilli: float64(p.baseCPU) + math.Round(12*math.Sin(tick*math.Pi/12)+5*math.Sin(tick*math.Pi/5)),
		MemoryBytes: (float64(p.baseMi) + math.Round(8*math.Sin(tick*math.Pi/18))) * (1 << 20),
	}
}

func demoNamespaceMetrics(now time.Time, namespace string) cluster.NamespaceMetrics {
	v := cluster.NamespaceMetrics{Namespace: namespace, ObservedAt: now.UTC(), Simulated: true, Source: "Demo fixture", Pods: []cluster.PodMetric{}}
	for _, p := range demoMetricPods {
		if p.namespace == namespace {
			v.Pods = append(v.Pods, p.metric(now))
		}
	}
	return v
}

// The clock is the only input to the fixtures besides resource identity.
// Simultaneous Pod and Deployment reads report the same component samples.
func demoTelemetry(now time.Time, namespace, kind, name string) (cluster.Telemetry, bool) {
	v := cluster.Telemetry{ObservedAt: now.UTC(), Simulated: true}
	switch {
	case kind == "Deployment" && namespace == "storefront" && name == "catalog":
		v.UID = demoUIDPrefix + "2"
	case kind == "Pod" && samplePod(namespace, name):
	default:
		return v, false
	}
	cpu, memory := 0.0, 0.0
	for _, p := range demoMetricPods {
		if p.namespace != namespace || (kind == "Pod" && p.name != name) {
			continue
		}
		if kind == "Pod" {
			v.UID = p.uid
		}
		m := p.metric(now)
		v.Pods = append(v.Pods, cluster.TelemetryPod{Name: p.name, UID: p.uid, Containers: []string{"api"}})
		v.MetricAt = m.MetricAt.Format(time.RFC3339)
		cpu += m.CPUMilli
		memory += m.MemoryBytes
		// Every 20 seconds a new occurrence updates the event series; each
		// series gets a distinct UID after ten occurrences, as in Kubernetes.
		offset := int64(p.phase)
		slot := (now.Unix() - offset) / 20
		v.Events = append(v.Events, cluster.TelemetryEvent{
			UID: fmt.Sprintf("demo-%s-%d", p.uid, slot/10), Count: int(slot%10) + 1,
			Type: p.eventType, Reason: p.reason, Subject: "Pod/" + p.name,
			At: time.Unix(slot*20+offset, 0).UTC().Format(time.RFC3339),
		})
	}
	slices.SortFunc(v.Events, func(a, b cluster.TelemetryEvent) int { return strings.Compare(b.At, a.At) })
	v.PodCount, v.MeasuredPods = len(v.Pods), len(v.Pods)
	v.CPUMilli, v.MemoryBytes = &cpu, &memory
	return v, true
}
