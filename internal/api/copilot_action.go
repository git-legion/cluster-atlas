package api

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"
	"unicode/utf8"

	"cluster-atlas/internal/cluster"
	"cluster-atlas/internal/topology"
	kjson "sigs.k8s.io/json"
)

const (
	copilotPlanTTL   = 5 * time.Minute
	maxCopilotPlans  = 32
	confirmBodyLimit = 8 << 10
)

type copilotActionPlan struct {
	cluster.CopilotProposal
	ID       string `json:"id"`
	Context  string `json:"context"`
	Resource string `json:"resource"`
	Demo     bool   `json:"demo"`
}

type pendingCopilotAction struct {
	target  key
	change  *cluster.CopilotChange
	expires time.Time
	timer   *time.Timer
}

// Called only after the provider's proposed object has been extracted. This
// function can read discovery and metadata, but never dispatches a write.
func (a *App) prepareCopilotAction(ctx context.Context, k key, raw json.RawMessage) (*copilotActionPlan, error) {
	var change *cluster.CopilotChange
	var err error
	if k.cluster == Demo {
		change, err = cluster.PrepareDemoCopilotChange(k.ns, raw, topology.Demo())
	} else {
		change, err = cluster.PrepareCopilotChange(ctx, k.cluster, k.ns, raw)
	}
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p := change.Proposal()
	id := rand.Text()
	pending := &pendingCopilotAction{target: key{k.cluster, p.Namespace}, change: change, expires: time.Now().Add(copilotPlanTTL)}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.actions == nil {
		a.actions = make(map[string]*pendingCopilotAction)
	}
	if len(a.actions) >= maxCopilotPlans {
		var oldest string
		for id, v := range a.actions {
			if oldest == "" || v.expires.Before(a.actions[oldest].expires) {
				oldest = id
			}
		}
		a.actions[oldest].timer.Stop()
		delete(a.actions, oldest)
	}
	a.actions[id] = pending
	// Expunge the payload even if no more requests arrive.
	pending.timer = time.AfterFunc(time.Until(pending.expires), func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.actions[id] == pending {
			delete(a.actions, id)
		}
	})
	return &copilotActionPlan{CopilotProposal: p, ID: id, Context: k.cluster, Resource: change.Resource(), Demo: k.cluster == Demo}, nil
}

func (a *App) consumeCopilotAction(id string, target key) (*cluster.CopilotChange, int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	p := a.actions[id]
	if p == nil {
		return nil, http.StatusGone
	}
	if time.Now().Before(p.expires) && p.target != target {
		return nil, http.StatusConflict
	}
	p.timer.Stop()
	delete(a.actions, id)
	if !time.Now().Before(p.expires) {
		return nil, http.StatusGone
	}
	return p.change, http.StatusOK
}

func (a *App) executeCopilotAction(w http.ResponseWriter, r *http.Request) {
	if r.URL.RawQuery != "" || r.URL.ForceQuery {
		fail(w, 400, "Pass only id, context and namespace in the JSON body.")
		return
	}
	rc := http.NewResponseController(w)
	if rc.SetReadDeadline(time.Now().Add(10*time.Second)) == nil {
		defer rc.SetReadDeadline(time.Time{})
	}
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, confirmBodyLimit))
	if err != nil {
		var limit *http.MaxBytesError
		switch {
		case errors.As(err, &limit):
			fail(w, 413, "Action confirmation exceeds the 8 KiB limit.")
		case errors.Is(err, os.ErrDeadlineExceeded):
			fail(w, 408, "Timed out reading the confirmation.")
		default:
			fail(w, 400, "Could not read the action confirmation.")
		}
		return
	}
	var req struct {
		ID        string  `json:"id"`
		Context   string  `json:"context"`
		Namespace *string `json:"namespace"`
	}
	if strict, err := kjson.UnmarshalStrict(b, &req); err != nil || len(strict) != 0 || !utf8.Valid(b) ||
		req.ID == "" || len(req.ID) > 128 || req.Context == "" || len(req.Context) > 1024 || req.Namespace == nil {
		fail(w, 400, "Provide one action id, context and target namespace.")
		return
	}
	target := key{req.Context, *req.Namespace}
	change, code := a.consumeCopilotAction(req.ID, target)
	switch code {
	case http.StatusGone:
		fail(w, code, "This plan is expired, already used, or no longer available. Request a new plan.")
		return
	case http.StatusConflict:
		fail(w, code, "Context or namespace does not match the prepared action.")
		return
	}
	p := change.Proposal()
	demo := target.cluster == Demo
	var message string
	if demo {
		message = fmt.Sprintf("Demo simulation: would %s %s/%s. No request was sent and the sample inventory is unchanged.", p.Operation, p.Kind, p.Name)
	} else {
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stop := context.AfterFunc(a.ctx, cancel)
		defer stop()
		err := change.Execute(ctx)
		// A lost response can mask a committed write. Refresh in either case.
		a.invalidateCopilotTarget(target)
		if err != nil {
			fail(w, cluster.AccessStatus(err), err.Error())
			return
		}
		message = fmt.Sprintf("Kubernetes accepted the %s request for %s/%s.", p.Operation, p.Kind, p.Name)
	}
	respond(w, http.StatusOK, map[string]any{"message": message, "demo": demo})
}

func (a *App) invalidateCopilotTarget(target key) {
	a.mu.Lock()
	defer a.mu.Unlock()
	affected := func(k key) bool {
		return k.cluster == target.cluster && (target.ns == "" || k.ns == "" || k.ns == target.ns)
	}
	for k := range a.cache {
		if affected(k) {
			delete(a.cache, k)
		}
	}
	for k, t := range a.topics {
		if affected(k) {
			close(t.next)
			t.next = make(chan struct{})
		}
	}
}
