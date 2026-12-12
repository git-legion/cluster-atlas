package cluster

import (
	"context"
	"maps"
	"net/url"
	"slices"
	"time"

	"k8s.io/apimachinery/pkg/util/validation"
)

// CPU and memory only, through the API server's fixed stats summary route.
// The browser cannot supply a node, host, port or proxy path. Discard all
// samples except exact namespace/name/UID/node matches for this workload.
func (s *telemetryScope) kubeletSamples(ctx context.Context, r *reader) (usageSamples, bool) {
	out := usageSamples{source: kubeletSource, pods: []PodMetric{}}
	nodes := map[string]bool{}
	for _, p := range s.pods {
		if len(validation.IsDNS1123Subdomain(p.node)) == 0 {
			nodes[p.node] = true
		}
	}
	if len(nodes) == 0 {
		return out, false
	}
	const maxNodes = 8
	selected := slices.Sorted(maps.Keys(nodes))
	if len(selected) > maxNodes {
		selected = selected[:maxNodes]
		out.warning = "Kubelet fallback samples at most 8 assigned nodes per poll."
	}
	seen := map[string]bool{}
	for _, node := range selected {
		var summary struct {
			Kind string `json:"kind"`
			Code int `json:"code"`
			Pods []struct {
				Ref struct {
					Name      string `json:"name"`
					Namespace string `json:"namespace"`
					UID       string `json:"uid"`
				} `json:"podRef"`
				CPU struct {
					Time           time.Time `json:"time"`
					UsageNanoCores *uint64   `json:"usageNanoCores"`
				} `json:"cpu"`
				Memory struct {
					Time            time.Time `json:"time"`
					WorkingSetBytes *uint64   `json:"workingSetBytes"`
				} `json:"memory"`
			} `json:"pods"`
		}
		err := r.getJSON(ctx, "/api/v1/nodes/"+node+"/proxy/stats/summary", url.Values{"only_cpu_and_memory": {"true"}}, "application/json", &summary, objectBytes)
		if err == nil && summary.Kind == "Status" {
			err = statusError(summary.Code)
		}
		if err != nil {
			out.err = err
			if isAccessDenied(err) || ctx.Err() != nil {
				break
			}
			continue
		}
		for _, x := range summary.Pods {
			p, ok := s.pods[x.Ref.Name]
			if !ok || x.Ref.Namespace != s.namespace || x.Ref.UID != p.UID || p.node != node || seen[p.UID] ||
				x.CPU.Time.IsZero() || x.Memory.Time.IsZero() || x.CPU.Time.Before(p.created) || x.Memory.Time.Before(p.created) ||
				x.CPU.UsageNanoCores == nil || x.Memory.WorkingSetBytes == nil {
				continue
			}
			at := x.CPU.Time
			if x.Memory.Time.After(at) {
				at = x.Memory.Time
			}
			out.pods = append(out.pods, PodMetric{p.Name, p.UID, at.UTC(), float64(*x.CPU.UsageNanoCores) / 1e6, float64(*x.Memory.WorkingSetBytes)})
			seen[p.UID] = true
		}
	}
	return out, true
}
