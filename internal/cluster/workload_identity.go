package cluster

import (
	"context"
	"errors"
	"time"
)

// Read just the identity after a successful write so the walkthrough needn't
// wait for the next full inventory refresh. Rollout reads still require a UID.
type WorkloadIdentity struct {
	Kind              string    `json:"kind"`
	Namespace         string    `json:"namespace"`
	Name              string    `json:"name"`
	UID               string    `json:"uid"`
	CreationTimestamp time.Time `json:"creationTimestamp"`
}

func ReadWorkloadIdentity(parent context.Context, contextName, ns, kind, name string) (WorkloadIdentity, error) {
	var zero WorkloadIdentity
	if !validTarget(contextName, ns, name) {
		return zero, invalidSelection("Select a named workload in a namespace.")
	}
	var path, version string
	switch kind {
	case "Pod":
		path, version = "/api/v1/namespaces/"+ns+"/pods/", "v1"
	case "Deployment":
		path, version = "/apis/apps/v1/namespaces/"+ns+"/deployments/", "apps/v1"
	case "StatefulSet":
		path, version = "/apis/apps/v1/namespaces/"+ns+"/statefulsets/", "apps/v1"
	default:
		return zero, invalidSelection("Select a Pod, Deployment, or StatefulSet.")
	}
	r, _, err := contextReader(contextName)
	if err != nil {
		return zero, err
	}
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()
	var obj struct {
		Kind       string        `json:"kind"`
		APIVersion string        `json:"apiVersion"`
		Meta       telemetryMeta `json:"metadata"`
	}
	err = r.getJSON(ctx, path+name, nil, "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1,application/json", &obj, objectBytes)
	if err != nil {
		return zero, err
	}
	if !(obj.Kind == kind && obj.APIVersion == version || obj.Kind == "PartialObjectMetadata" && obj.APIVersion == "meta.k8s.io/v1") ||
		obj.Meta.Name != name || obj.Meta.Namespace != ns || obj.Meta.UID == "" || obj.Meta.CreationTimestamp.IsZero() {
		return zero, errors.New("Kubernetes returned an unexpected workload identity")
	}
	return WorkloadIdentity{kind, ns, name, obj.Meta.UID, obj.Meta.CreationTimestamp}, nil
}
