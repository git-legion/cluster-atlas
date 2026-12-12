package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"
)

type commandRequest struct {
	Context   string `json:"context"`
	Namespace string `json:"namespace"`
	Command   string `json:"command"`
}

type commandStep struct {
	Label      string `json:"label"`
	Detail     string `json:"detail"`
	Status     string `json:"status"`
	DurationMs *int64 `json:"durationMs,omitempty"`
}

type commandResult struct {
	Output    string        `json:"output"`
	OK        bool          `json:"ok"`
	Simulated bool          `json:"simulated"`
	Steps     []commandStep `json:"steps"`
}

func (v *commandResult) step(label, detail, status string, duration *int64) {
	v.Steps = append(v.Steps, commandStep{label, detail, status, duration})
}

type commandResource struct {
	plural, kind, group string
	clusterScoped       bool
}

// Legacy inventory projections and canonical aliases, not an access policy.
// Other resource types (including CRDs) are resolved by kubectl discovery.
var commandResources = func() map[string]commandResource {
	m := make(map[string]commandResource)
	add := func(kind, group, names string, clusterScoped bool) {
		fields := strings.Fields(names)
		r := commandResource{fields[0], kind, group, clusterScoped}
		for _, k := range fields {
			m[k] = r
		}
	}
	add("Pod", "", "pods pod po", false)
	add("Service", "", "services service svc", false)
	add("Deployment", "apps", "deployments deployment deploy", false)
	add("Event", "", "events event ev", false)
	add("Node", "", "nodes node no", true)
	add("Namespace", "", "namespaces namespace ns", true)
	add("StatefulSet", "apps", "statefulsets statefulset sts", false)
	add("DaemonSet", "apps", "daemonsets daemonset ds", false)
	add("ReplicaSet", "apps", "replicasets replicaset rs", false)
	add("Job", "batch", "jobs job", false)
	add("CronJob", "batch", "cronjobs cronjob cj", false)
	add("Ingress", "networking.k8s.io", "ingresses ingress ing", false)
	add("NetworkPolicy", "networking.k8s.io", "networkpolicies networkpolicy netpol", false)
	add("EndpointSlice", "discovery.k8s.io", "endpointslices endpointslice", false)
	add("PersistentVolumeClaim", "", "persistentvolumeclaims persistentvolumeclaim pvc", false)
	return m
}()

type commandSpec struct {
	resource        commandResource
	name, container string
	logs, wide      bool
	legacy          bool // Original fixture/guarded get and logs shapes only.
	clusterWrite    bool
	stdinManifest   bool
	allNamespaces   bool
	native          []string // Built-in command path, canonical flags, positional and remote argv.
	simulatedRun    string   // Pod name, only for the simple offline run example.
}

func (s commandSpec) argv(r commandRequest) []string {
	args := []string{"--context=" + r.Context, "--request-timeout=8s", "--v=6"}
	if !s.allNamespaces && r.Namespace != "" {
		args = append(args, "--namespace="+r.Namespace)
	}
	if !s.legacy {
		return append(args, s.native...)
	}
	if s.logs {
		args = append(args, "logs", s.name, "--tail=200", "--limit-bytes=65536")
		if s.container != "" {
			args = append(args, "--container="+s.container)
		}
		return args
	}
	resource := s.resource.plural
	if s.resource.group != "" {
		resource += "." + s.resource.group
	}
	args = append(args, "get", resource)
	if s.name != "" {
		args = append(args, s.name)
	}
	if s.wide {
		args = append(args, "--output=wide")
	}
	return args
}

func (a *App) registerCommands() {
	slots := make(chan struct{}, 3)
	a.mux.HandleFunc("POST /api/playground/command", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			commandRequest
			Stdin json.RawMessage `json:"stdin"`
		}
		body := commandCountingReader{Reader: http.MaxBytesReader(w, r.Body, commandJSONLimit+6*commandInputLimit)}
		dec := json.NewDecoder(&body)
		dec.DisallowUnknownFields()
		if r.URL.RawQuery != "" || dec.Decode(&input) != nil || dec.Decode(&struct{}{}) != io.EOF || body.n-len(input.Stdin) > commandJSONLimit {
			fail(w, http.StatusBadRequest, "Provide one bounded JSON command with a context and namespace.")
			return
		}
		var stdin string
		if len(input.Stdin) > 0 && (input.Stdin[0] != '"' || json.Unmarshal(input.Stdin, &stdin) != nil || len(stdin) > commandInputLimit) {
			fail(w, http.StatusBadRequest, "Command stdin must be a string of at most 256 KiB.")
			return
		}
		req := input.commandRequest
		spec, err := parseCommand(req)
		if err != nil {
			fail(w, http.StatusBadRequest, err.Error())
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			fail(w, http.StatusTooManyRequests, "All command slots are busy. Try again shortly.")
			return
		}
		// Finite even for watch, wait, rollout status and follow-mode logs.
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		defer cancel()
		stop := context.AfterFunc(a.ctx, cancel)
		defer stop()
		stream := beginCommandStream(w, r, cancel)
		var v commandStreamResult
		if req.Context == Demo {
			v = stream.fixture(fixtureCommand(req, spec))
		} else {
			v = executeKubectl(ctx, req, spec, stdin, stream)
		}
		if stream != nil {
			stream.send(commandFrame{Type: "result", Result: &v})
		} else {
			respond(w, http.StatusOK, v.commandResult)
		}
	})
}
