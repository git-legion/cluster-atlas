package api

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"cluster-atlas/internal/cluster"
)

// These samples belong to specific resources in topology's offline inventory.
// Never synthesize successful reads for arbitrary names, containers or ports.
const (
	demoReadyPod   = "catalog-69d7dc8b7b-jz4wp"
	demoBackoffPod = "catalog-69d7dc8b7b-8nt2f"
)

func samplePod(namespace, name string) bool {
	for _, p := range demoMetricPods {
		if p.namespace == namespace && p.name == name {
			return true
		}
	}
	return false
}

func demoPodLogs(w http.ResponseWriter, namespace, name, container string, previous bool) {
	if !samplePod(namespace, name) {
		fail(w, 404, "Demo fixture: Pod not found.")
		return
	}
	if container != "api" {
		fail(w, 400, "Demo fixture: container not found in this Pod.")
		return
	}
	var line string
	switch {
	case previous && name != demoBackoffPod:
		fail(w, 400, "Demo fixture: this container has no previous instance.")
		return
	case previous:
		line = "previous instance: catalog startup failed; exiting"
	case name == demoBackoffPod:
		line = "catalog startup: waiting for index"
	default:
		line = "catalog ready; listening on port 8080"
	}
	if previous {
		respond(w, 200, cluster.LogPreview{Text: "2026-12-10T08:05:10Z [Demo fixture] " + line + "\n"})
		return
	}
	// A sliding fixture tail lets the monitor demonstrate overlap between
	// successive reads, without persisting a log or running a background task.
	var tail strings.Builder
	end := time.Now().UTC().Truncate(5 * time.Second)
	for i := 7; i >= 0; i-- {
		at := end.Add(-time.Duration(i) * 5 * time.Second)
		fmt.Fprintf(&tail, "%s [Demo fixture] %s\n", at.Format(time.RFC3339), line)
	}
	respond(w, 200, cluster.LogPreview{Text: tail.String()})
}

func demoWorkloadResponse(w http.ResponseWriter, namespace, name, kind string, port int, scheme string) {
	want := 0
	switch {
	case kind == "Pod" && samplePod(namespace, name):
		want = 8080
	case kind == "Service" && (namespace == "storefront" || namespace == "staging") && name == "catalog":
		want = 80
	default:
		fail(w, 404, "Demo fixture: workload not found.")
		return
	}
	if port != want {
		fail(w, 400, "Demo fixture: the selected port is not declared.")
		return
	}
	if scheme != "http" {
		fail(w, 502, "Demo fixture: this workload port serves HTTP, not HTTPS.")
		return
	}
	if name == demoBackoffPod {
		fail(w, 503, "Demo fixture: the restarting container is not responding.")
		return
	}
	respond(w, 200, cluster.ResponsePreview{
		Status: 200, ContentType: "application/json",
		Text: `{"source":"Demo fixture","application":"catalog","path":"/"}`,
	})
}
