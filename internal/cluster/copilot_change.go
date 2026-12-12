package cluster

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"unicode"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	kjson "sigs.k8s.io/json"
)

// CopilotChange pins the discovery mapping and optimistic concurrency
// preconditions. Its execution inputs never come from the confirmation POST.
type CopilotChange struct {
	proposal                    CopilotProposal
	resource                    resource
	contextName, endpoint, path string
	uid, rv                     string
}

func (c *CopilotChange) Resource() string { return c.resource.label() }
func (c *CopilotChange) Proposal() CopilotProposal {
	p := c.proposal
	p.Object, p.Patch = bytes.Clone(p.Object), bytes.Clone(p.Patch)
	return p
}

// PrepareCopilotChange uses GET only. Discovery verbs describe API operations,
// not the caller's permissions; the write still goes through ordinary RBAC.
func PrepareCopilotChange(parent context.Context, contextName, selectedNS string, raw json.RawMessage) (*CopilotChange, error) {
	p, v, err := parseProposal(selectedNS, raw)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(contextName) == "" || len(contextName) > 1024 || strings.IndexFunc(contextName, unicode.IsControl) != -1 {
		return nil, invalidSelection("Select a valid Kubernetes context.")
	}
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()
	r, _, err := contextReader(contextName)
	if err != nil {
		return nil, err
	}
	var list metav1.APIResourceList
	if err := r.getJSON(ctx, v.path(), nil, "application/json", &list, objectBytes); err != nil {
		return nil, fmt.Errorf("Could not discover this Kubernetes API version: %w", err)
	}
	if list.GroupVersion != v.apiVersion() {
		return nil, errors.New("Kubernetes returned an unexpected discovery group/version.")
	}
	var found *resource
	for _, a := range list.APIResources {
		if a.Kind != p.Kind || len(validation.IsDNS1035Label(a.Name)) != 0 ||
			(a.Group != "" && a.Group != v.group) || (a.Version != "" && a.Version != v.v) ||
			!slices.Contains(a.Verbs, "get") || !slices.Contains(a.Verbs, "list") || !slices.Contains(a.Verbs, p.Operation) {
			// Excludes slash-containing subresources and create-only RPCs
			// such as SubjectAccessReview, TokenReview and Binding.
			continue
		}
		if found != nil {
			return nil, invalidSelection("Discovery returned more than one resource for this kind and version.")
		}
		found = &resource{v, a.Name, a.Kind, a.Namespaced}
	}
	if found == nil {
		return nil, invalidSelection("No top-level Kubernetes collection supports this operation for the proposed kind/version.")
	}
	if found.namespaced != (p.Namespace != "") {
		return nil, invalidSelection("Namespaced resources require a target namespace; cluster resources require an empty namespace and all-namespaces view.")
	}
	path := v.path()
	if found.namespaced {
		path += "/namespaces/" + p.Namespace
	}
	path += "/" + found.plural
	c := &CopilotChange{proposal: p, resource: *found, contextName: contextName, endpoint: r.base.String(), path: path}
	if p.Operation == "create" {
		return c, nil // Named collection POST, never apply/upsert.
	}
	c.path += "/" + p.Name
	resp, err := r.openGET(ctx, c.path, nil, c.metadataAccept())
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("Could not read the target object's identity: %w", httpStatus(resp.StatusCode))
	}
	obj, err := readCopilotIdentity(resp.Body)
	// Never use a zero RV: native update strategies can interpret it as
	// permission for an unconditional update. Other RVs are opaque strings.
	if err != nil || !c.matchesIdentity(obj) || strings.Trim(obj.Metadata.ResourceVersion, "0") == "" || len(obj.Metadata.ResourceVersion) > 1024 {
		return nil, errors.New("Kubernetes did not return the expected object identity and resource version.")
	}
	c.uid, c.rv = obj.Metadata.UID, obj.Metadata.ResourceVersion
	return c, nil
}

type copilotIdentity struct {
	APIVersion string          `json:"apiVersion"`
	Kind       string          `json:"kind"`
	Status     json.RawMessage `json:"status"` // string only for metav1.Status
	Metadata   struct {
		Name            string `json:"name"`
		Namespace       string `json:"namespace"`
		UID             string `json:"uid"`
		ResourceVersion string `json:"resourceVersion"`
	} `json:"metadata"`
}

func readCopilotIdentity(body io.Reader) (copilotIdentity, error) {
	var obj copilotIdentity
	data, err := io.ReadAll(io.LimitReader(body, objectBytes+1))
	if err != nil || len(data) > objectBytes {
		return obj, errors.New("Unreadable Kubernetes object.")
	}
	if strict, err := kjson.UnmarshalStrict(data, &obj, kjson.DisallowDuplicateFields); err != nil || len(strict) != 0 {
		return obj, errors.New("Invalid Kubernetes object.")
	}
	return obj, nil
}

func (c *CopilotChange) secret() bool {
	return strings.EqualFold(c.resource.kind, "Secret") || c.resource.plural == "secrets"
}

func (c *CopilotChange) metadataAccept() string {
	const partial = "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1"
	if c.secret() {
		return partial
	}
	return partial + ",application/json;q=0.5"
}

func (c *CopilotChange) matchesIdentity(obj copilotIdentity) bool {
	p := c.proposal
	partial := obj.APIVersion == "meta.k8s.io/v1" && obj.Kind == "PartialObjectMetadata"
	return (partial || (!c.secret() && obj.Kind == p.Kind && obj.APIVersion == p.APIVersion)) &&
		obj.Metadata.Name == p.Name && obj.Metadata.Namespace == p.Namespace && createdUID.MatchString(obj.Metadata.UID)
}

// Build a merge patch without decoding or rounding user-supplied values.
// Kubernetes enforces resourceVersion on update and UID is immutable. A
// conflicting read cannot be "fixed" by re-reading and retrying the write.
func (c *CopilotChange) mergePatch() ([]byte, error) {
	var patch, meta map[string]json.RawMessage
	if err := json.Unmarshal(c.proposal.Patch, &patch); err != nil {
		return nil, errors.New("Invalid prepared patch.")
	}
	if raw, ok := patch["metadata"]; ok {
		if err := json.Unmarshal(raw, &meta); err != nil {
			return nil, errors.New("Invalid prepared metadata.")
		}
	}
	if meta == nil {
		meta = make(map[string]json.RawMessage)
	}
	meta["uid"], _ = json.Marshal(c.uid)
	meta["resourceVersion"], _ = json.Marshal(c.rv)
	patch["metadata"], _ = json.Marshal(meta)
	return json.Marshal(patch)
}

// Execute issues at most one REST write, with fresh local credentials. A
// kubeconfig edit redirecting the context cannot redirect a pending plan.
func (c *CopilotChange) Execute(parent context.Context) error {
	if c.contextName == "" {
		return errors.New("No live target was prepared.")
	}
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()
	r, _, err := contextReader(c.contextName)
	if err != nil {
		return err
	}
	if r.base.String() != c.endpoint {
		return fmt.Errorf("The context now points at another Kubernetes server. Request a new plan: %w", httpStatus(409))
	}
	u := *r.base
	u.Path = strings.TrimSuffix(u.Path, "/") + c.path
	u.RawPath, u.RawQuery, u.Fragment = "", "fieldValidation=Strict", ""
	media := "application/json"
	var method string
	var body []byte
	switch c.proposal.Operation {
	case "create":
		method, body = http.MethodPost, c.proposal.Object
	case "patch":
		method, media = http.MethodPatch, "application/merge-patch+json"
		body, err = c.mergePatch()
	case "delete":
		method, u.RawQuery = http.MethodDelete, ""
		body, err = json.Marshal(map[string]any{"apiVersion": "v1", "kind": "DeleteOptions",
			"preconditions": map[string]string{"uid": c.uid, "resourceVersion": c.rv}})
	default:
		return errors.New("Invalid prepared operation.")
	}
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), bytes.NewReader(body))
	if err != nil {
		return errors.New("Invalid prepared Kubernetes request.")
	}
	req.GetBody = nil
	req.Header.Set("Accept", c.metadataAccept())
	req.Header.Set("Content-Type", media)
	req.Header.Set("User-Agent", "cluster-atlas/copilot-action")
	resp, err := r.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("Write interrupted; inspect the target before requesting another plan: %w", ctx.Err())
		}
		return errors.New("Kubernetes connection or authentication failed; inspect the target before requesting another plan.")
	}
	defer resp.Body.Close()
	ok := (method == http.MethodPost && resp.StatusCode == 201) || (method == http.MethodPatch && resp.StatusCode == 200) ||
		(method == http.MethodDelete && (resp.StatusCode == 200 || resp.StatusCode == 202))
	if !ok {
		return copilotWriteError(method, resp.StatusCode)
	}
	obj, err := readCopilotIdentity(resp.Body)
	if err == nil {
		if method == http.MethodDelete && obj.Kind == "Status" && obj.APIVersion == "v1" && string(obj.Status) == `"Success"` {
			return nil
		}
		if c.matchesIdentity(obj) && (method == http.MethodPost || obj.Metadata.UID == c.uid) {
			return nil
		}
	}
	return errors.New("Could not verify the Kubernetes write result. Inspect the target before requesting another plan.")
}

func copilotWriteError(method string, code int) error {
	message := "Kubernetes did not confirm the write; inspect the target before requesting another plan."
	switch code {
	case 400, 422:
		message = "Kubernetes rejected the payload or its identity preconditions."
	case 401:
		message = "Kubernetes authentication failed for this context."
	case 403:
		message = "Kubernetes denied the operation; check RBAC and admission policies."
	case 404:
		message = "The target resource, API, or namespace was not found."
	case 409:
		message = "The object changed since this plan was prepared. Request a new plan."
		if method == http.MethodPost {
			message = "The named object already exists. Nothing was overwritten."
		}
	}
	return fmt.Errorf("%s (%w)", message, httpStatus(code))
}
