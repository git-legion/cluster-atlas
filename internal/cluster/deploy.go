package cluster

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/util/validation"
	kjson "sigs.k8s.io/json"
)

// DeployBodyLimit bounds the upload, including its scope envelope.
const DeployBodyLimit = 1 << 20

// CreatedWorkload is the entire create response, including in demo mode.
type CreatedWorkload struct {
	UID       string `json:"uid"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Namespace string `json:"namespace"`
	Simulated bool   `json:"simulated"`
}

type workloadCreate struct {
	version, path string
	identity      CreatedWorkload
	body          json.RawMessage
}

func deployObject(v any) map[string]any {
	obj, _ := v.(map[string]any)
	return obj
}

func deployMetadata(obj map[string]any, namespace string) error {
	if ns, exists := obj["namespace"]; exists && ns != namespace {
		return invalidSelection("Manifest namespaces must match the selected namespace.")
	}
	for _, field := range []string{
		"generateName", "uid", "resourceVersion", "generation", "creationTimestamp",
		"deletionTimestamp", "deletionGracePeriodSeconds", "managedFields", "selfLink", "clusterName",
	} {
		if _, exists := obj[field]; exists {
			return invalidSelection("Remove metadata." + field + " before creating a workload.")
		}
	}
	return nil
}

func prepareCreate(namespace string, raw json.RawMessage) (workloadCreate, error) {
	var v workloadCreate
	if !validNamespace(namespace) {
		return v, invalidSelection("Select a specific valid Kubernetes namespace.")
	}
	var obj map[string]any
	if len(raw) > DeployBodyLimit || !utf8.Valid(raw) {
		return v, invalidSelection("Provide a bounded UTF-8 JSON resource.")
	}
	// Decode case-sensitively and reject duplicate keys at *every* depth.
	// Forward the original bytes, so inspecting the manifest never rounds
	// numeric values or silently drops fields unknown to this client.
	if strict, err := kjson.UnmarshalStrict(raw, &obj); err != nil || len(strict) != 0 || obj == nil {
		return v, invalidSelection("Provide one Kubernetes object without duplicate fields.")
	}
	version, _ := obj["apiVersion"].(string)
	kind, _ := obj["kind"].(string)
	var prefix, plural string
	switch {
	case version == "v1" && kind == "Pod":
		prefix, plural = "/api/v1", "pods"
	case version == "v1" && kind == "Service":
		prefix, plural = "/api/v1", "services"
	case version == "apps/v1" && kind == "Deployment":
		prefix, plural = "/apis/apps/v1", "deployments"
	case version == "apps/v1" && kind == "StatefulSet":
		prefix, plural = "/apis/apps/v1", "statefulsets"
	default:
		return v, invalidSelection("Choose a v1 Pod or Service, or an apps/v1 Deployment or StatefulSet.")
	}
	for k := range obj {
		switch k {
		case "apiVersion", "kind", "metadata", "spec":
		case "status":
			return v, invalidSelection("Remove the server-managed status field before creating a workload.")
		default:
			return v, invalidSelection("Unexpected top-level field in workload.")
		}
	}
	meta := deployObject(obj["metadata"])
	name, _ := meta["name"].(string)
	if len(validation.IsDNS1123Subdomain(name)) != 0 {
		return v, invalidSelection("Provide a valid Kubernetes metadata.name; generated names are not supported.")
	}
	if err := deployMetadata(meta, namespace); err != nil {
		return v, err
	}
	spec := deployObject(obj["spec"])
	if spec == nil {
		return v, invalidSelection("Provide a workload spec object.")
	}
	if kind == "Deployment" || kind == "StatefulSet" {
		template := deployObject(spec["template"])
		if _, ok := template["status"]; ok {
			return v, invalidSelection("Remove the server-managed status from the Pod template.")
		}
		if err := deployMetadata(deployObject(template["metadata"]), namespace); err != nil {
			return v, err
		}
		if kind == "StatefulSet" {
			claims, _ := spec["volumeClaimTemplates"].([]any)
			for _, c := range claims {
				claim := deployObject(c)
				if _, ok := claim["status"]; ok {
					return v, invalidSelection("Remove the server-managed status from volume claim templates.")
				}
				if err := deployMetadata(deployObject(claim["metadata"]), namespace); err != nil {
					return v, err
				}
			}
		}
	}
	v.version, v.path, v.body = version, prefix+"/namespaces/"+namespace+"/"+plural, raw
	v.identity = CreatedWorkload{Kind: kind, Name: name, Namespace: namespace}
	return v, nil
}

// SimulateWorkloadCreate never loads kubeconfig. Enforce the compiled-in
// schema and common workload constraints; cluster-specific admission,
// defaulting, RBAC, and quota decisions aren't available offline.
func SimulateWorkloadCreate(namespace string, raw json.RawMessage) (CreatedWorkload, error) {
	v, err := prepareCreate(namespace, raw)
	if err != nil {
		return CreatedWorkload{}, err
	}
	var pod corev1.Pod
	var service corev1.Service
	var deployment appsv1.Deployment
	var stateful appsv1.StatefulSet
	var typed any
	switch v.identity.Kind {
	case "Pod":
		typed = &pod
	case "Service":
		typed = &service
	case "Deployment":
		typed = &deployment
	case "StatefulSet":
		typed = &stateful
	}
	if strict, err := kjson.UnmarshalStrict(raw, typed); err != nil || len(strict) != 0 {
		return CreatedWorkload{}, invalidSelection("The resource contains unknown fields or invalid field types.")
	}
	if v.identity.Kind == "Service" {
		s := service.Spec
		switch s.Type {
		case corev1.ServiceTypeExternalName:
			if strings.TrimSpace(s.ExternalName) == "" {
				return CreatedWorkload{}, invalidSelection("Provide spec.externalName for an ExternalName Service.")
			}
		case "", corev1.ServiceTypeClusterIP, corev1.ServiceTypeLoadBalancer, corev1.ServiceTypeNodePort:
			if s.ClusterIP != corev1.ClusterIPNone && len(s.Ports) == 0 {
				return CreatedWorkload{}, invalidSelection("Provide spec.ports for this Service.")
			}
		default:
			return CreatedWorkload{}, invalidSelection("Unknown Service spec.type.")
		}
		for _, p := range s.Ports {
			if p.Port < 1 || p.Port > 65535 {
				return CreatedWorkload{}, invalidSelection("Each Service port must be between 1 and 65535.")
			}
		}
		v.identity.UID, v.identity.Simulated = "demo-"+rand.Text(), true
		return v.identity, nil
	}
	spec := &pod.Spec
	if v.identity.Kind != "Pod" {
		replicas, selector, template := deployment.Spec.Replicas, deployment.Spec.Selector, &deployment.Spec.Template
		if v.identity.Kind == "StatefulSet" {
			if len(validation.IsDNS1123Label(stateful.Spec.ServiceName)) != 0 {
				return CreatedWorkload{}, invalidSelection("Provide a valid governing Service name in spec.serviceName.")
			}
			replicas, selector, template = stateful.Spec.Replicas, stateful.Spec.Selector, &stateful.Spec.Template
		}
		if replicas != nil && *replicas < 0 {
			return CreatedWorkload{}, invalidSelection("spec.replicas cannot be negative.")
		}
		sel, err := metav1.LabelSelectorAsSelector(selector)
		if selector == nil || err != nil || sel.Empty() || !sel.Matches(labels.Set(template.Labels)) {
			return CreatedWorkload{}, invalidSelection("spec.selector must be nonempty and match the Pod template labels.")
		}
		spec = &template.Spec
	}
	if len(spec.Containers) == 0 {
		return CreatedWorkload{}, invalidSelection("The Pod spec needs at least one container.")
	}
	names := map[string]bool{}
	for _, containers := range [][]corev1.Container{spec.InitContainers, spec.Containers} {
		for _, c := range containers {
			if len(validation.IsDNS1123Label(c.Name)) != 0 || names[c.Name] || strings.TrimSpace(c.Image) == "" {
				return CreatedWorkload{}, invalidSelection("Each container needs a unique valid name and an image.")
			}
			names[c.Name] = true
		}
	}
	v.identity.UID, v.identity.Simulated = "demo-"+rand.Text(), true
	return v.identity, nil
}

// CreateWorkload sends exactly one namespaced collection POST through the
// selected local kubeconfig. No discovery, kubectl, apply, update or retry.
func CreateWorkload(parent context.Context, contextName, namespace string, raw json.RawMessage) (CreatedWorkload, error) {
	if strings.TrimSpace(contextName) == "" || len(contextName) > 1024 || strings.IndexFunc(contextName, unicode.IsControl) != -1 {
		return CreatedWorkload{}, invalidSelection("Select a valid Kubernetes context.")
	}
	v, err := prepareCreate(namespace, raw)
	if err != nil {
		return CreatedWorkload{}, err
	}
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()
	r, _, err := contextReader(contextName)
	if err != nil {
		return CreatedWorkload{}, err
	}
	return r.createWorkload(ctx, v)
}

var createdUID = regexp.MustCompile(`^[a-zA-Z0-9_.:-]{1,128}$`)

func (r *reader) createWorkload(ctx context.Context, v workloadCreate) (CreatedWorkload, error) {
	u := *r.base
	u.Path = strings.TrimSuffix(u.Path, "/") + v.path
	u.RawPath, u.RawQuery, u.Fragment = "", "fieldValidation=Strict", ""
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(v.body))
	if err != nil {
		return CreatedWorkload{}, errors.New("Invalid Kubernetes request.")
	}
	// Don't provide a replayable body to an authentication/HTTP transport.
	req.GetBody = nil
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "cluster-atlas/create")
	resp, err := r.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return CreatedWorkload{}, fmt.Errorf("Create interrupted; check the workload before retrying: %w", ctx.Err())
		}
		return CreatedWorkload{}, errors.New("Kubernetes connection or authentication failed; check the workload before retrying.")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		msg := "Kubernetes did not confirm creation; check the workload before retrying."
		switch resp.StatusCode {
		case http.StatusBadRequest, http.StatusUnprocessableEntity:
			msg = createValidationMessage(resp.Body)
		case http.StatusConflict:
			msg = "A resource of this kind and name already exists. Nothing was overwritten."
		case http.StatusForbidden:
			msg = "Kubernetes denied creation; check namespace permissions, quota and admission policies."
		case http.StatusUnauthorized:
			msg = "Kubernetes authentication failed for the selected context."
		case http.StatusNotFound:
			msg = "The namespace or workload API was not found."
		}
		return CreatedWorkload{}, fmt.Errorf("%s (%w)", msg, httpStatus(resp.StatusCode))
	}
	var created struct {
		APIVersion string `json:"apiVersion"`
		Kind       string `json:"kind"`
		Metadata   struct {
			Name      string `json:"name"`
			Namespace string `json:"namespace"`
			UID       string `json:"uid"`
		} `json:"metadata"`
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, objectBytes+1))
	if err != nil || len(b) > objectBytes {
		return CreatedWorkload{}, errors.New("Kubernetes returned an unreadable create result; check the workload before retrying.")
	}
	if strict, err := kjson.UnmarshalStrict(b, &created, kjson.DisallowDuplicateFields); err != nil || len(strict) != 0 ||
		created.APIVersion != v.version || created.Kind != v.identity.Kind || created.Metadata.Name != v.identity.Name ||
		created.Metadata.Namespace != v.identity.Namespace || !createdUID.MatchString(created.Metadata.UID) {
		return CreatedWorkload{}, errors.New("Kubernetes returned an unverified create result; check the workload before retrying.")
	}
	v.identity.UID = created.Metadata.UID
	return v.identity, nil
}

// A Status message (including its causes' messages and arbitrary field
// names) can contain user input, credentials or internal endpoints. Only
// return a field hint drawn from this local vocabulary.
func createValidationMessage(body io.Reader) string {
	var s struct {
		Details struct {
			Causes []struct {
				Field string `json:"field"`
			} `json:"causes"`
		} `json:"details"`
	}
	const limit = 32 << 10
	if b, err := io.ReadAll(io.LimitReader(body, limit+1)); err == nil && len(b) <= limit && json.Unmarshal(b, &s) == nil {
		for _, cause := range s.Details.Causes {
			for _, known := range []string{"metadata.name", "metadata.labels", "spec.selector", "spec.replicas", "spec.serviceName", "spec.volumeClaimTemplates", "spec.template.metadata.labels", "spec.template.spec.containers", "spec.containers", "spec.ports", "spec.type", "spec.clusterIP", "spec.externalName"} {
				if cause.Field == known || strings.HasPrefix(cause.Field, known+"[") || strings.HasPrefix(cause.Field, known+".") {
					return "Kubernetes rejected the manifest; check " + known + "."
				}
			}
		}
	}
	return "Kubernetes rejected the manifest; check its fields, types and admission requirements."
}
