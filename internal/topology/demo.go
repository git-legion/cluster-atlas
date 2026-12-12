package topology

import (
	_ "embed"
	"encoding/json"
)

//go:embed testdata/demo.json
var demoJSON []byte

// Demo returns a fresh, offline inventory on each call. The embedded fixture
// contains scrubbed, fictitious Kubernetes objects rather than a prebuilt graph:
// every visible demo edge is produced by precisely the same rules as live mode.
func Demo() []map[string]any {
	var out []map[string]any
	if err := json.Unmarshal(demoJSON, &out); err != nil {
		panic("topology: invalid embedded demo: " + err.Error())
	}
	return out
}
