package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"time"
	"unicode/utf8"

	"cluster-atlas/internal/cluster"
	kjson "sigs.k8s.io/json"
)

type deployRequest struct {
	Context   string          `json:"context"`
	Namespace string          `json:"namespace"`
	Resource  json.RawMessage `json:"resource"`
}

func (a *App) deploy(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		fail(w, http.StatusMethodNotAllowed, "Use POST to create a workload.")
		return
	}
	if actions := r.Header.Values("X-Atlas-Action"); !playgroundOrigin(r) || len(actions) != 1 || actions[0] != "deploy" {
		fail(w, http.StatusForbidden, "Create workloads from the local Cluster Atlas dashboard.")
		return
	}
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if len(r.Header.Values("Content-Type")) != 1 || err != nil || media != "application/json" {
		fail(w, http.StatusUnsupportedMediaType, "Expected an application/json workload request.")
		return
	}
	if r.URL.RawQuery != "" || r.URL.ForceQuery {
		fail(w, http.StatusBadRequest, "Pass the context, namespace and resource in the JSON body only.")
		return
	}
	// Scope this deadline to uploads; don't impose it on the app's SSE or
	// terminal connections. A request context timeout alone can't bound a
	// stalled inbound body read.
	rc := http.NewResponseController(w)
	if rc.SetReadDeadline(time.Now().Add(10*time.Second)) == nil {
		defer rc.SetReadDeadline(time.Time{})
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, cluster.DeployBodyLimit))
	if err != nil {
		var limit *http.MaxBytesError
		switch {
		case errors.As(err, &limit):
			fail(w, http.StatusRequestEntityTooLarge, "Workload upload exceeds the 1 MiB limit.")
		case errors.Is(err, os.ErrDeadlineExceeded):
			fail(w, http.StatusRequestTimeout, "Timed out reading the workload upload.")
		default:
			fail(w, http.StatusBadRequest, "Could not read the workload upload.")
		}
		return
	}
	var req deployRequest
	if strict, err := kjson.UnmarshalStrict(body, &req); err != nil || len(strict) != 0 || !utf8.Valid(body) {
		fail(w, http.StatusBadRequest, "Provide one JSON object with context, namespace and resource fields.")
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(a.ctx, cancel)
	defer stop()
	var v cluster.CreatedWorkload
	if req.Context == Demo {
		v, err = cluster.SimulateWorkloadCreate(req.Namespace, req.Resource)
	} else {
		v, err = cluster.CreateWorkload(ctx, req.Context, req.Namespace, req.Resource)
	}
	if err != nil {
		fail(w, cluster.AccessStatus(err), err.Error())
		return
	}
	respond(w, http.StatusCreated, v)
}
