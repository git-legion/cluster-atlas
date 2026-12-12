package cluster

import (
	"encoding/json"
	"fmt"
)

// No live client, kubeconfig or inferred pluralization in offline mode.
// The catalog mirrors writable kinds in the fixture, plus common creates.
var demoCopilotResources = map[string]struct {
	plural     string
	namespaced bool
}{
	"v1/Pod":                                           {"pods", true},
	"v1/Service":                                       {"services", true},
	"v1/Namespace":                                     {"namespaces", false},
	"v1/Node":                                          {"nodes", false},
	"v1/ConfigMap":                                     {"configmaps", true},
	"v1/Secret":                                        {"secrets", true},
	"v1/ServiceAccount":                                {"serviceaccounts", true},
	"v1/PersistentVolumeClaim":                         {"persistentvolumeclaims", true},
	"v1/PersistentVolume":                              {"persistentvolumes", false},
	"apps/v1/Deployment":                               {"deployments", true},
	"apps/v1/StatefulSet":                              {"statefulsets", true},
	"apps/v1/ReplicaSet":                               {"replicasets", true},
	"discovery.k8s.io/v1/EndpointSlice":                {"endpointslices", true},
	"events.k8s.io/v1/Event":                           {"events", true},
	"networking.k8s.io/v1/Ingress":                     {"ingresses", true},
	"networking.k8s.io/v1/NetworkPolicy":               {"networkpolicies", true},
	"rbac.authorization.k8s.io/v1/Role":                {"roles", true},
	"rbac.authorization.k8s.io/v1/RoleBinding":         {"rolebindings", true},
	"storage.k8s.io/v1/StorageClass":                   {"storageclasses", false},
	"apiextensions.k8s.io/v1/CustomResourceDefinition": {"customresourcedefinitions", false},
	"ops.example.test/v1alpha1/ReleaseCheck":           {"releasechecks", true},
}

func PrepareDemoCopilotChange(selectedNS string, raw json.RawMessage, inventory []map[string]any) (*CopilotChange, error) {
	p, v, err := parseProposal(selectedNS, raw)
	if err != nil {
		return nil, err
	}
	r, ok := demoCopilotResources[p.APIVersion+"/"+p.Kind]
	if !ok {
		return nil, invalidSelection("This resource is not supported by the offline demo.")
	}
	if r.namespaced != (p.Namespace != "") {
		return nil, invalidSelection("The target namespace does not match the demo resource's scope.")
	}
	found := false
	for _, obj := range inventory {
		m, _ := obj["metadata"].(map[string]any)
		ns, _ := m["namespace"].(string)
		if obj["apiVersion"] == p.APIVersion && obj["kind"] == p.Kind && m["name"] == p.Name && ns == p.Namespace {
			found = true
			break
		}
	}
	if p.Operation == "create" {
		if found {
			return nil, fmt.Errorf("This named object already exists in the demo: %w", httpStatus(409))
		}
		switch p.APIVersion + "/" + p.Kind {
		case "v1/Pod", "v1/Service", "apps/v1/Deployment", "apps/v1/StatefulSet":
			if _, err := SimulateWorkloadCreate(p.Namespace, p.Object); err != nil {
				return nil, err
			}
		}
	} else if !found {
		return nil, fmt.Errorf("The named object was not found in the demo: %w", httpStatus(404))
	}
	return &CopilotChange{proposal: p, resource: resource{v, r.plural, p.Kind, r.namespaced}}, nil
}
