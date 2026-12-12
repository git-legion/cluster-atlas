package api

import (
	"net/http"

	"cluster-atlas/internal/cluster"
)

func (a *App) workloadIdentity(w http.ResponseWriter, r *http.Request) {
	q, ok := monitorQuery(w, r, "kind")
	if !ok {
		return
	}
	if q.Get("context") == Demo {
		fail(w, http.StatusBadRequest, "Choose a live Kubernetes context.")
		return
	}
	ctx, cancel := a.monitorContext(r)
	defer cancel()
	v, err := cluster.ReadWorkloadIdentity(ctx, q.Get("context"), q.Get("namespace"), q.Get("kind"), q.Get("name"))
	if err != nil {
		fail(w, cluster.AccessStatus(err), err.Error())
		return
	}
	respond(w, http.StatusOK, v)
}

func (a *App) rollout(w http.ResponseWriter, r *http.Request) {
	q, ok := monitorQuery(w, r, "kind", "uid")
	if !ok {
		return
	}
	if q.Get("context") == Demo {
		fail(w, http.StatusBadRequest, "Rollout observations require a live context. Demo simulations run locally.")
		return
	}
	ctx, cancel := a.monitorContext(r)
	defer cancel()
	v, err := cluster.ReadRollout(ctx, q.Get("context"), q.Get("namespace"), q.Get("kind"), q.Get("name"), q.Get("uid"))
	if err != nil {
		fail(w, cluster.AccessStatus(err), err.Error())
		return
	}
	respond(w, http.StatusOK, v)
}
