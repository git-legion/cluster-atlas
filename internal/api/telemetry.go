package api

import (
	"net/http"
	"time"

	"cluster-atlas/internal/cluster"
)

func (a *App) namespaceMetrics(w http.ResponseWriter, r *http.Request) {
	q, ok := monitorNamespaceQuery(w, r)
	if !ok {
		return
	}
	if q.Get("context") == Demo {
		respond(w, 200, demoNamespaceMetrics(time.Now(), q.Get("namespace")))
		return
	}
	ctx, cancel := a.monitorContext(r)
	defer cancel()
	v, err := cluster.ReadNamespaceMetrics(ctx, q.Get("context"), q.Get("namespace"))
	if err != nil {
		fail(w, cluster.AccessStatus(err), err.Error())
		return
	}
	respond(w, 200, v)
}

func (a *App) telemetry(w http.ResponseWriter, r *http.Request) {
	q, ok := monitorQuery(w, r, "kind", "uid")
	if !ok {
		return
	}
	namespace, kind, name, uid := q.Get("namespace"), q.Get("kind"), q.Get("name"), q.Get("uid")
	if (kind != "Pod" && kind != "Deployment") || (q.Has("uid") && (uid == "" || len(uid) > 128)) {
		fail(w, 400, "Select a Pod or Deployment; uid, if supplied, must be a nonempty workload UID.")
		return
	}
	if q.Get("context") == Demo {
		v, exists := demoTelemetry(time.Now(), namespace, kind, name)
		if !exists || (uid != "" && v.UID != uid) {
			fail(w, 404, "Demo fixture: selected workload not found.")
			return
		}
		respond(w, 200, v)
		return
	}
	ctx, cancel := a.monitorContext(r)
	defer cancel()
	v, err := cluster.ReadTelemetry(ctx, q.Get("context"), namespace, kind, name, uid)
	if err != nil {
		fail(w, cluster.AccessStatus(err), err.Error())
		return
	}
	respond(w, 200, v)
}
