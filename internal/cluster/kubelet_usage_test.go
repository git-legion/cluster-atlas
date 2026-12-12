package cluster

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestKubeletTelemetryFallback(t *testing.T) {
	const at = "2026-01-02T03:05:00Z"
	const stat = `{"podRef":{"uid":"a","name":"a","namespace":"shop"},"cpu":{"time":"` + at + `","usageNanoCores":2500000},"memory":{"time":"` + at + `","workingSetBytes":1048576}}`
	for _, status := range []int{404, 503, 403} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var proxies atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case tPodPath + "/a":
					fmt.Fprint(w, strings.Replace(tPod, `"spec":{`, `"spec":{"nodeName":"worker-a",`, 1))
				case tMetPath + "/a":
					w.WriteHeader(status)
				case tEvtPath:
					fmt.Fprint(w, listFixture("v1", "Event", ""))
				case "/api/v1/nodes/worker-a/proxy/stats/summary":
					if r.Method != "GET" || r.URL.RawQuery != "only_cpu_and_memory=true" {
						t.Errorf("wrong stats read: %s %s", r.Method, r.URL)
					}
					proxies.Add(1)
					fmt.Fprint(w, `{"pods":[`+strings.Replace(stat, `"uid":"a"`, `"uid":"old"`, 1)+`,`+strings.Replace(stat, `"namespace":"shop"`, `"namespace":"another"`, 1)+`,`+stat+`,`+stat+`]}`)
				default:
					t.Errorf("unexpected path: %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			kubeconfig(t, server.URL)
			v, err := ReadTelemetry(context.Background(), "a-context", "shop", "Pod", "a", "a")
			if err != nil {
				t.Fatal(err)
			}
			if status == 403 {
				if proxies.Load() != 0 || v.CPUMilli != nil || v.MetricsWarning == "" {
					t.Fatal("retried denied read or invented usage", v)
				}
			} else if proxies.Load() != 1 || v.MetricSource != "Kubelet statistics" || v.MeasuredPods != 1 || v.MetricAt != at || v.CPUMilli == nil || *v.CPUMilli != 2.5 || v.MemoryBytes == nil || *v.MemoryBytes != 1048576 {
				t.Fatal("incorrect fallback projection", v)
			}
		})
	}
}
