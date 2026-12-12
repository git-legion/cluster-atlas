package api

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"time"

	"cluster-atlas/internal/cluster"
	"k8s.io/apimachinery/pkg/util/validation"
)

func (a *App) registerMonitor() {
	a.mux.HandleFunc("GET /api/telemetry", a.telemetry)
	a.mux.HandleFunc("GET /api/namespace-metrics", a.namespaceMetrics)
	a.mux.HandleFunc("GET /api/pod-logs", a.podLogs)
	a.mux.HandleFunc("GET /api/workload-response", a.workloadResponse)
}

// Reject unknown, malformed or repeated parameters rather than silently
// ignoring an attempted path/host override. No browser query is forwarded.
func monitorNamespaceQuery(w http.ResponseWriter, r *http.Request, extra ...string) (url.Values, bool) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		fail(w, 400, "Invalid monitor query.")
		return nil, false
	}
	for k, v := range q {
		if len(v) != 1 || (k != "context" && k != "namespace" && !slices.Contains(extra, k)) {
			fail(w, 400, "Unexpected or repeated monitor query parameter.")
			return nil, false
		}
	}
	if _, ok := scope(w, r); !ok {
		return nil, false
	}
	if q.Get("namespace") == "" {
		fail(w, 400, "Select a specific Kubernetes namespace.")
		return nil, false
	}
	return q, true
}

func monitorQuery(w http.ResponseWriter, r *http.Request, extra ...string) (url.Values, bool) {
	q, ok := monitorNamespaceQuery(w, r, append([]string{"name"}, extra...)...)
	if !ok {
		return nil, false
	}
	if len(validation.IsDNS1123Subdomain(q.Get("name"))) != 0 {
		fail(w, 400, "Select a valid workload name in a specific namespace.")
		return nil, false
	}
	return q, true
}

func (a *App) monitorContext(r *http.Request) (context.Context, func()) {
	ctx, cancel := context.WithCancel(r.Context())
	stop := context.AfterFunc(a.ctx, cancel)
	return ctx, func() { stop(); cancel() }
}

func (a *App) podLogs(w http.ResponseWriter, r *http.Request) {
	q, ok := monitorQuery(w, r, "container", "previous", "uid")
	if !ok {
		return
	}
	if len(validation.IsDNS1123Label(q.Get("container"))) != 0 || (q.Has("previous") && q.Get("previous") != "true" && q.Get("previous") != "false") {
		fail(w, 400, "Select one container; previous, if specified, must be true or false.")
		return
	}
	previous := q.Get("previous") == "true"
	uid := q.Get("uid")
	if q.Has("uid") && (uid == "" || len(uid) > 128) {
		fail(w, 400, "Provide the selected Pod UID.")
		return
	}
	if q.Get("context") == Demo {
		if uid != "" {
			// The static inventory is independent of locally simulated rollouts.
			v, exists := demoTelemetry(time.Now(), q.Get("namespace"), "Pod", q.Get("name"))
			if !exists || v.UID != uid {
				fail(w, 404, "Demo fixture: selected Pod not found.")
				return
			}
		}
		demoPodLogs(w, q.Get("namespace"), q.Get("name"), q.Get("container"), previous)
		return
	}
	ctx, cancel := a.monitorContext(r)
	defer cancel()
	v, err := cluster.PodLogsForUID(ctx, q.Get("context"), q.Get("namespace"), q.Get("name"), q.Get("container"), previous, uid)
	if err != nil {
		fail(w, cluster.AccessStatus(err), err.Error())
		return
	}
	respond(w, 200, v)
}

func (a *App) workloadResponse(w http.ResponseWriter, r *http.Request) {
	q, ok := monitorQuery(w, r, "kind", "port", "scheme")
	if !ok {
		return
	}
	kind, portText, scheme := q.Get("kind"), q.Get("port"), q.Get("scheme")
	port, err := strconv.ParseUint(portText, 10, 16)
	if (kind != "Pod" && kind != "Service") || err != nil || port == 0 || (scheme != "http" && scheme != "https") {
		fail(w, 400, "Select a Pod or Service, a numeric port (1–65535), and http or https.")
		return
	}
	if q.Get("context") == Demo {
		demoWorkloadResponse(w, q.Get("namespace"), q.Get("name"), kind, int(port), scheme)
		return
	}
	ctx, cancel := a.monitorContext(r)
	defer cancel()
	v, err := cluster.WorkloadResponse(ctx, q.Get("context"), q.Get("namespace"), q.Get("name"), kind, int(port), scheme)
	if err != nil {
		fail(w, cluster.AccessStatus(err), err.Error())
		return
	}
	respond(w, 200, v)
}
