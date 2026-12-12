package cluster

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/util/validation"
)

// NamespaceMetrics contains only complete, identity-checked samples. Missing
// usage is not reported as zero, and no kubelet/node payload reaches the UI.
type NamespaceMetrics struct {
	Namespace  string      `json:"namespace"`
	ObservedAt time.Time   `json:"observedAt"`
	Simulated  bool        `json:"simulated"`
	Source     string      `json:"source"`
	Warning    string      `json:"warning,omitempty"`
	Pods       []PodMetric `json:"pods"`
}

// The namespace view needs more headroom than a single workload. Keep core
// Pod pages fairly small (they include full specs); Metrics Server can ignore
// limit entirely. Each list has a hard ceiling of 2,000 inspected records.
var namespaceListBudget = listBudget{pageSize: 100, pages: 20, pageBytes: 8 << 20}

func ReadNamespaceMetrics(parent context.Context, contextName, namespace string) (NamespaceMetrics, error) {
	if contextName == "" || len(contextName) > 1024 || !validNamespace(namespace) {
		return NamespaceMetrics{}, invalidSelection("Select a context and a specific Kubernetes namespace.")
	}
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()
	r, _, err := contextReader(contextName)
	if err != nil {
		return NamespaceMetrics{}, err
	}
	s := telemetryScope{namespace: namespace, subjects: map[string]string{}, pods: map[string]telemetryPodInfo{}}
	v := NamespaceMetrics{Namespace: namespace}
	err = boundedTelemetryList(ctx, r, "/api/v1/namespaces/"+namespace+"/pods", "v1", "Pod", url.Values{}, namespaceListBudget, func(p telemetryObject) {
		if p.Meta.Namespace != namespace || p.Meta.UID == "" || len(validation.IsDNS1123Subdomain(p.Meta.Name)) != 0 ||
			(p.Kind != "" && p.Kind != "Pod") || (p.APIVersion != "" && p.APIVersion != "v1") {
			v.Warning = "Ignored Pod records with an unexpected identity."
			return
		}
		s.addPod(p)
	})
	if err != nil {
		if isAccessDenied(err) || (len(s.pods) == 0 && !errors.Is(err, errTelemetryLimit)) {
			return NamespaceMetrics{}, fmt.Errorf("Namespace Pod list: %w", err)
		}
		v.Warning = appendWarning(v.Warning, "Pod list incomplete: "+err.Error()+". Only confirmed Pods are shown.")
	}

	u := s.readSamples(ctx, r, "", namespaceListBudget)
	if err := parent.Err(); err != nil {
		return NamespaceMetrics{}, err
	}
	if u.err != nil && (isAccessDenied(u.err) || (len(u.pods) == 0 && !errors.Is(u.err, errTelemetryLimit))) {
		return NamespaceMetrics{}, fmt.Errorf("%s: %w", u.source, u.err)
	}
	if w := u.coverage(len(u.pods), len(s.pods)); w != "" {
		v.Warning = appendWarning(v.Warning, w)
	}
	v.Source, v.Pods, v.ObservedAt = u.source, u.pods, time.Now().UTC()
	slices.SortFunc(v.Pods, func(a, b PodMetric) int { return strings.Compare(a.Name, b.Name) })
	return v, nil
}

func isAccessDenied(err error) bool {
	status := AccessStatus(err)
	return status == 401 || status == 403
}
