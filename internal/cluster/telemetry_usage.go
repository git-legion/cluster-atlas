package cluster

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/url"
	"slices"
	"time"

	quantity "k8s.io/apimachinery/pkg/api/resource"
)

type podUsage struct {
	Kind       string        `json:"kind"`
	APIVersion string        `json:"apiVersion"`
	Code       int           `json:"code"`
	Meta       telemetryMeta `json:"metadata"`
	Timestamp  string        `json:"timestamp"`
	Window     string        `json:"window"`
	Containers []struct {
		Name  string `json:"name"`
		Usage struct {
			CPU    string `json:"cpu"`
			Memory string `json:"memory"`
		} `json:"usage"`
	} `json:"containers"`
}

func quantityValue(text string) (float64, bool) {
	q, err := quantity.ParseQuantity(text)
	if err != nil || q.Sign() < 0 {
		return 0, false
	}
	v := q.AsApproximateFloat64()
	return v, !math.IsInf(v, 0) && !math.IsNaN(v)
}

func (u *podUsage) sample(p telemetryPodInfo) (time.Time, float64, float64, bool) {
	no := func() (time.Time, float64, float64, bool) { return time.Time{}, 0, 0, false }
	t, err := time.Parse(time.RFC3339Nano, u.Timestamp)
	if err != nil || t.IsZero() || len(u.Containers) == 0 || (u.Meta.UID != "" && u.Meta.UID != p.UID) {
		return no()
	}
	// Most metrics servers key by namespace/name and omit UID. The sample
	// interval cannot begin in the lifetime of a same-name predecessor.
	start := t
	if u.Window != "" {
		window, err := time.ParseDuration(u.Window)
		if err != nil || window < 0 {
			return no()
		}
		start = t.Add(-window)
	}
	if (p.created.IsZero() && u.Meta.UID == "") || start.Before(p.created) {
		return no()
	}
	cpu, memory := 0.0, 0.0
	seen := map[string]bool{}
	for _, c := range u.Containers {
		if seen[c.Name] || !slices.Contains(p.Containers, c.Name) {
			return no()
		}
		cv, okC := quantityValue(c.Usage.CPU)
		mv, okM := quantityValue(c.Usage.Memory)
		if !okC || !okM {
			return no()
		}
		cpu += cv * 1000 // cores -> millicores (retain sub-millicore samples)
		memory += mv     // bytes, including binary SI (Ki/Mi/Gi)
		seen[c.Name] = true
	}
	for _, c := range p.required {
		if !seen[c.Name] {
			return no()
		}
	}
	return t.UTC(), cpu, memory, !math.IsInf(cpu, 0) && !math.IsInf(memory, 0)
}

type PodMetric struct {
	Name        string    `json:"name"`
	UID         string    `json:"uid"`
	MetricAt    time.Time `json:"metricAt"`
	CPUMilli    float64   `json:"cpuMilli"`
	MemoryBytes float64   `json:"memoryBytes"`
}

type usageSamples struct {
	pods            []PodMetric
	source, warning string
	err             error
}

const (
	metricsVersion = "metrics.k8s.io/v1beta1"
	metricsSource  = "Metrics Server"
	kubeletSource  = "Kubelet statistics"
)

// An empty name requests the namespace collection. Scope membership, not
// the selector or a name reported by a metrics source, authorizes a sample.
func (s *telemetryScope) readSamples(ctx context.Context, r *reader, name string, budget listBudget) usageSamples {
	out := usageSamples{source: metricsSource, pods: []PodMetric{}}
	if len(s.pods) == 0 {
		return out
	}
	seen := map[string]bool{}
	consume := func(u podUsage) {
		p, ok := s.pods[u.Meta.Name]
		if !ok || u.Meta.Namespace != s.namespace || seen[p.UID] ||
			(u.Kind != "" && u.Kind != "PodMetrics") || (u.APIVersion != "" && u.APIVersion != metricsVersion) {
			return
		}
		t, c, m, ok := u.sample(p)
		if !ok {
			return
		}
		out.pods = append(out.pods, PodMetric{p.Name, p.UID, t, c, m})
		seen[p.UID] = true
	}
	base := "/apis/" + metricsVersion + "/namespaces/" + s.namespace + "/pods"
	q := url.Values{}
	if name != "" {
		var u podUsage
		out.err = r.getJSON(ctx, base+"/"+name, nil, "application/json", &u, objectBytes)
		if out.err == nil {
			switch {
			case u.Kind == "Status":
				out.err = statusError(u.Code)
			case u.APIVersion != metricsVersion || u.Kind != "PodMetrics" || u.Meta.Name != name || u.Meta.Namespace != s.namespace:
				out.err = errors.New("unexpected PodMetrics identity")
			default:
				consume(u)
			}
		}
	} else {
		if s.selector != "" {
			q.Set("labelSelector", s.selector)
		}
		out.err = boundedTelemetryList(ctx, r, base, metricsVersion, "PodMetrics", q, budget, consume)
	}
	// Local clusters often have kubelet statistics but no aggregated metrics
	// API. A missing continuation page is not evidence the API is absent.
	var status httpStatus
	if q.Get("continue") == "" && len(seen) == 0 && errors.As(out.err, &status) && (status == 404 || status == 503) {
		if stats, attempted := s.kubeletSamples(ctx, r); attempted {
			return stats
		}
	}
	return out
}

func (u usageSamples) coverage(measured, total int) string {
	warning := u.warning
	if u.err != nil {
		warning = appendWarning(warning, u.source+": "+u.err.Error()+".")
	}
	if measured < total {
		warning = appendWarning(warning, fmt.Sprintf("Usable CPU and memory samples for %d of %d confirmed Pods.", measured, total))
	}
	return warning
}

func (s *telemetryScope) readUsage(ctx context.Context, r *reader, v *Telemetry, kind, name string) {
	if v.PodsWarning != "" {
		v.MetricsWarning = "Workload membership is incomplete; usage covers only confirmed Pods."
	}
	if kind != "Pod" {
		name = ""
	}
	u := s.readSamples(ctx, r, name, workloadListBudget)
	var cpu, memory float64
	var latest time.Time
	for _, p := range u.pods {
		if math.IsInf(cpu+p.CPUMilli, 0) || math.IsInf(memory+p.MemoryBytes, 0) {
			continue
		}
		v.MeasuredPods++
		cpu += p.CPUMilli
		memory += p.MemoryBytes
		if p.MetricAt.After(latest) {
			latest = p.MetricAt
		}
	}
	if v.MeasuredPods > 0 {
		v.MetricSource = u.source
		v.CPUMilli, v.MemoryBytes = &cpu, &memory
		v.MetricAt = latest.Format(time.RFC3339Nano)
	}
	if w := u.coverage(v.MeasuredPods, v.PodCount); w != "" {
		v.MetricsWarning = appendWarning(v.MetricsWarning, w)
	}
}
