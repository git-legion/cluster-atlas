package api

import (
	"fmt"
	"sort"
	"strings"
	"text/tabwriter"

	"cluster-atlas/internal/topology"
)

// Offline tables are deliberately projections of the embedded inventory,
// not invented kubectl output or a simulated API-server trace.
func fixtureCommand(req commandRequest, spec commandSpec) commandResult {
	v := commandResult{Simulated: true}
	if spec.simulatedRun != "" {
		v.step("Offline simulation", "Parsed the run command locally. No kubectl process or cluster request was made.", "info", nil)
		v.Output = fmt.Sprintf("[Demo simulation] Would create Pod %s in namespace %s. No Pod was created; the sample inventory is unchanged.", spec.simulatedRun, req.Namespace)
		v.OK = true
		v.step("Pod creation preview", v.Output, "ok", nil)
		return v
	}
	if !spec.legacy {
		v.Output = "This command requires a live context. The offline demo provides sample tables, logs and a simple kubectl run preview; nothing was executed."
		v.step("Offline demo", v.Output, "info", nil)
		return v
	}
	v.step("Offline fixture", "Read the embedded demo inventory. No kubectl process or cluster request was made.", "info", nil)
	if spec.logs {
		switch {
		case !samplePod(req.Namespace, spec.name):
			v.Output = "Demo fixture: Pod not found."
		case spec.container != "" && spec.container != "api":
			v.Output = "Demo fixture: container not found."
		default:
			line := "catalog ready; listening on port 8080"
			if spec.name == demoBackoffPod {
				line = "catalog startup: waiting for index"
			}
			v.Output = "2026-12-10T08:05:10Z [Demo fixture] " + line + "\n"
			v.OK = true
		}
	} else {
		var rows []string
		for _, o := range topology.Demo() {
			if o["kind"] != spec.resource.kind {
				continue
			}
			meta, _ := o["metadata"].(map[string]any)
			name, _ := meta["name"].(string)
			ns, _ := meta["namespace"].(string)
			if !spec.resource.clusterScoped && ns != req.Namespace || spec.name != "" && spec.name != name {
				continue
			}
			row := name + "\t" + spec.resource.kind
			if spec.wide {
				if ns == "" {
					ns = "<cluster>"
				}
				row += "\t" + ns + "\t" + fmt.Sprint(o["apiVersion"])
			}
			rows = append(rows, row)
		}
		switch {
		case len(rows) == 0 && spec.name != "":
			v.Output = "Demo fixture: resource not found."
		case len(rows) == 0:
			v.Output, v.OK = "Demo fixture: no matching resources.", true
		default:
			sort.Strings(rows)
			var b strings.Builder
			w := tabwriter.NewWriter(&b, 0, 0, 2, ' ', 0)
			header := "NAME\tKIND"
			if spec.wide {
				header += "\tNAMESPACE\tAPI VERSION"
			}
			fmt.Fprintln(w, header)
			for _, row := range rows {
				fmt.Fprintln(w, row)
			}
			w.Flush()
			v.Output, v.OK = "[Demo fixture]\n"+b.String(), true
		}
	}
	if v.OK {
		v.step("Fixture result", "Returned the matching sample rows or log text.", "ok", nil)
	} else {
		v.step("Fixture result", v.Output, "error", nil)
	}
	return v
}
