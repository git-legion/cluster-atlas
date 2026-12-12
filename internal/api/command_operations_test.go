package api

import (
	"slices"
	"testing"
)

func TestAdditionalClusterOperations(t *testing.T) {
	tests := []struct{ namespace, line, arg string }{
		{"", "kubectl --help", "--help"},
		{"", "kubectl rollout --help", "--help"},
		{"", "kubectl cluster-info", "cluster-info"},
		{"", "kubectl taint nodes worker tier=frontend:NoSchedule --dry-run=server", "--dry-run=server"},
		{"shop", "kubectl set env deployment/web NODE_ENV=production", "NODE_ENV=production"},
		{"shop", "kubectl set env deployment/web --from=configmap/settings", "--from=configmap/settings"},
		{"shop", "kubectl create deploy web --image=example", "deployment"},
		{"shop", "kubectl top po --containers", "pod"},
		{"shop", "kubectl create pdb web --min-available=1 --selector=app=web", "poddisruptionbudget"},
	}
	for _, tt := range tests {
		r := commandRequest{"test", tt.namespace, tt.line}
		spec, err := parseCommand(r)
		if err != nil || !slices.Contains(spec.argv(r), tt.arg) {
			t.Errorf("%s: argv %q, err %v", tt.line, spec.argv(r), err)
		}
	}
	for _, line := range []string{"cluster-info dump", "set env deploy/web -f local", "unknown --help", "set env --help --context=other", "create rolebinding x --user=other"} {
		if _, err := parseCommand(commandRequest{"test", "shop", "kubectl " + line}); err == nil {
			t.Errorf("unexpected local or out-of-scope operation accepted: %s", line)
		}
	}
}
