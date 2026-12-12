package cluster

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/util/validation"
)

// Rollout is one read-only observation. Controller counts come from the
// controller, not from counting a potentially incomplete list of Pods.
type Rollout struct {
	UID         string              `json:"uid"`
	Kind        string              `json:"kind"`
	Name        string              `json:"name"`
	Namespace   string              `json:"namespace"`
	ObservedAt  time.Time           `json:"observedAt"`
	Desired     int                 `json:"desired"`
	Ready       int                 `json:"ready"`
	Phase       string              `json:"phase"`
	ReplicaSets []RolloutReplicaSet `json:"replicaSets"`
	Pods        []RolloutPod        `json:"pods"`
	Events      []TelemetryEvent    `json:"events"`
	Warnings    []string            `json:"warnings"`
}

type RolloutReplicaSet struct {
	UID  string `json:"uid"`
	Name string `json:"name"`
}

type RolloutPod struct {
	UID               string   `json:"uid"`
	Name              string   `json:"name"`
	OwnerUID          string   `json:"ownerUID"`
	NodeName          string   `json:"nodeName"`
	Phase             string   `json:"phase"`
	Ready             bool     `json:"ready"`
	Containers        []string `json:"containers"`
	RunningContainers []string `json:"runningContainers"`
	Reason            string   `json:"reason"`
}

// Positive projection: never forward templates, raw conditions/messages,
// annotations, env, or container commands.
type rolloutObject struct {
	APIVersion string `json:"apiVersion"`
	Kind       string `json:"kind"`
	Code       int    `json:"code"`
	Meta       struct {
		telemetryMeta
		Labels            map[string]string `json:"labels"`
		Generation        int64             `json:"generation"`
		DeletionTimestamp *time.Time        `json:"deletionTimestamp"`
	} `json:"metadata"`
	Spec struct {
		Selector            *metav1.LabelSelector `json:"selector"`
		Replicas            *int                  `json:"replicas"`
		Paused              bool                  `json:"paused"`
		MinReadySeconds     int                   `json:"minReadySeconds"`
		NodeName            string                `json:"nodeName"`
		Containers          []namedContainer      `json:"containers"`
		InitContainers      []namedContainer      `json:"initContainers"`
		EphemeralContainers []namedContainer      `json:"ephemeralContainers"`
		UpdateStrategy      struct {
			Type          string `json:"type"`
			RollingUpdate struct {
				Partition int `json:"partition"`
			} `json:"rollingUpdate"`
		} `json:"updateStrategy"`
	} `json:"spec"`
	Status struct {
		Phase              string                   `json:"phase"`
		Reason             string                   `json:"reason"`
		ObservedGeneration int64                    `json:"observedGeneration"`
		Replicas           int                      `json:"replicas"`
		ReadyReplicas      int                      `json:"readyReplicas"`
		UpdatedReplicas    int                      `json:"updatedReplicas"`
		AvailableReplicas  int                      `json:"availableReplicas"`
		CurrentRevision    string                   `json:"currentRevision"`
		UpdateRevision     string                   `json:"updateRevision"`
		Conditions         []rolloutCondition       `json:"conditions"`
		InitStatuses       []rolloutContainerStatus `json:"initContainerStatuses"`
		ContainerStatuses  []rolloutContainerStatus `json:"containerStatuses"`
		EphemeralStatuses  []rolloutContainerStatus `json:"ephemeralContainerStatuses"`
	} `json:"status"`
}

type rolloutCondition struct {
	Type   string `json:"type"`
	Status string `json:"status"`
	Reason string `json:"reason"`
}

type rolloutContainerStatus struct {
	Name  string `json:"name"`
	State struct {
		Running *struct{} `json:"running"`
		Waiting *struct {
			Reason string `json:"reason"`
		} `json:"waiting"`
		Terminated *struct {
			ExitCode int    `json:"exitCode"`
			Reason   string `json:"reason"`
		} `json:"terminated"`
	} `json:"state"`
}

func ReadRollout(parent context.Context, contextName, namespace, kind, name, uid string) (Rollout, error) {
	if !validTarget(contextName, namespace, name) || strings.TrimSpace(uid) == "" || len(uid) > 128 {
		return Rollout{}, invalidSelection("Select a workload by name and UID in one namespace.")
	}
	base, version := "/apis/apps/v1/namespaces/"+namespace+"/", "apps/v1"
	switch kind {
	case "Pod":
		base, version = "/api/v1/namespaces/"+namespace+"/pods/", "v1"
	case "Deployment":
		base += "deployments/"
	case "StatefulSet":
		base += "statefulsets/"
	default:
		return Rollout{}, invalidSelection("Select a Pod, Deployment, or StatefulSet.")
	}
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()
	r, _, err := contextReader(contextName)
	if err != nil {
		return Rollout{}, err
	}
	var root rolloutObject
	err = r.getJSON(ctx, base+name, nil, "application/json", &root, objectBytes)
	if err == nil && root.Kind == "Status" {
		err = statusError(root.Code)
	}
	if err != nil {
		if code := AccessStatus(err); code == http.StatusNotFound || code == http.StatusGone {
			return Rollout{}, fmt.Errorf("Gone: the selected %s no longer exists: %w", kind, httpStatus(http.StatusGone))
		}
		return Rollout{}, fmt.Errorf("Kubernetes %s: %w", kind, err)
	}
	if root.Kind != kind || root.APIVersion != version || root.Meta.Name != name || root.Meta.Namespace != namespace || root.Meta.UID == "" {
		return Rollout{}, errors.New("Kubernetes returned an unexpected workload identity")
	}
	if root.Meta.UID != uid {
		return Rollout{}, fmt.Errorf("Replaced: a different %s now has this name: %w", kind, httpStatus(http.StatusConflict))
	}
	v := Rollout{
		Kind: kind, Name: name, Namespace: namespace, UID: uid,
		ReplicaSets: []RolloutReplicaSet{}, Pods: []RolloutPod{}, Warnings: []string{},
	}
	scope := telemetryScope{namespace: namespace, subjects: map[string]string{uid: kind + "/" + name}}
	if kind == "Pod" {
		p := root.pod()
		v.Pods = append(v.Pods, p)
		v.Desired, v.Phase = 1, p.Phase
		if p.Ready {
			v.Ready, v.Phase = 1, "Ready"
		}
		if root.Meta.DeletionTimestamp != nil {
			v.Phase = "Terminating"
		}
	} else {
		v.controllerStatus(root)
		childCtx, stop := context.WithTimeout(ctx, 5*time.Second)
		v.children(childCtx, r, &scope, root)
		stop()
	}
	var warning string
	v.Events, warning = scope.readEvents(ctx, r)
	if warning != "" {
		v.Warnings = append(v.Warnings, warning)
	}
	if err := parent.Err(); err != nil {
		return Rollout{}, err
	}
	v.ObservedAt = time.Now().UTC()
	return v, nil
}

func rolloutSelector(raw *metav1.LabelSelector) (labels.Selector, bool) {
	s, err := metav1.LabelSelectorAsSelector(raw)
	return s, raw != nil && err == nil && !s.Empty() && s.String() != "" && len(s.String()) <= 8192
}

func (o *rolloutObject) controller() *metav1.OwnerReference {
	var owner *metav1.OwnerReference
	for i := range o.Meta.OwnerReferences {
		ref := &o.Meta.OwnerReferences[i]
		if ref.Controller != nil && *ref.Controller {
			if owner != nil || ref.UID == "" || ref.Kind == "" || len(validation.IsDNS1123Subdomain(ref.Name)) != 0 {
				return nil
			}
			owner = ref
		}
	}
	return owner
}

func (o *rolloutObject) childOwner(scope *telemetryScope, kind string) string {
	ref := o.controller()
	if ref == nil || ref.Kind != kind || scope.subjects[string(ref.UID)] != kind+"/"+ref.Name {
		return ""
	}
	// Match built-in controllers, including persisted references to older
	// versions, but never a custom controller with the same Kind.
	group, _, ok := strings.Cut(ref.APIVersion, "/")
	if !ok || (group != "apps" && !(group == "extensions" && kind != "StatefulSet")) {
		return ""
	}
	return string(ref.UID)
}

func (o *rolloutObject) matches(namespace, kind, version string, selector labels.Selector) bool {
	// List items commonly omit TypeMeta; if present it must agree with the
	// already-verified enclosing list. Recheck the label selector locally.
	return (o.Kind == "" || o.Kind == kind) && (o.APIVersion == "" || o.APIVersion == version) &&
		o.Meta.Namespace == namespace && o.Meta.UID != "" && len(validation.IsDNS1123Subdomain(o.Meta.Name)) == 0 &&
		selector.Matches(labels.Set(o.Meta.Labels))
}

func (v *Rollout) children(ctx context.Context, r *reader, scope *telemetryScope, root rolloutObject) {
	selector, ok := rolloutSelector(root.Spec.Selector)
	if !ok {
		v.Warnings = append(v.Warnings, "Invalid or empty workload selector; child Pods and their events cannot be verified.")
		return
	}
	query := func() url.Values { return url.Values{"labelSelector": {selector.String()}} }
	ownerKind := v.Kind
	rsSelectors := map[string]labels.Selector{}
	if v.Kind == "Deployment" {
		ownerKind = "ReplicaSet"
		invalidSelector := false
		err := telemetryList(ctx, r, "/apis/apps/v1/namespaces/"+v.Namespace+"/replicasets", "apps/v1", ownerKind, query(), func(o rolloutObject) {
			if !o.matches(v.Namespace, "ReplicaSet", "apps/v1", selector) || o.childOwner(scope, "Deployment") != v.UID || scope.subjects[o.Meta.UID] != "" {
				return
			}
			v.ReplicaSets = append(v.ReplicaSets, RolloutReplicaSet{UID: o.Meta.UID, Name: o.Meta.Name})
			scope.subjects[o.Meta.UID] = "ReplicaSet/" + o.Meta.Name
			s, ok := rolloutSelector(o.Spec.Selector)
			if !ok {
				invalidSelector = true
				return
			}
			rsSelectors[o.Meta.UID] = s
		})
		if err != nil {
			v.Warnings = append(v.Warnings, "ReplicaSet list incomplete: "+err.Error()+". Pods and events cover only verified members.")
		}
		if invalidSelector {
			v.Warnings = append(v.Warnings, "A ReplicaSet selector is invalid or empty; its Pods and their events cannot be verified.")
		}
		slices.SortFunc(v.ReplicaSets, func(a, b RolloutReplicaSet) int { return strings.Compare(a.Name, b.Name) })
		if len(rsSelectors) == 0 {
			return
		}
	}
	err := telemetryList(ctx, r, "/api/v1/namespaces/"+v.Namespace+"/pods", "v1", "Pod", query(), func(o rolloutObject) {
		owner := o.childOwner(scope, ownerKind)
		if owner == "" || !o.matches(v.Namespace, "Pod", "v1", selector) || scope.subjects[o.Meta.UID] != "" {
			return
		}
		if ownerKind == "ReplicaSet" {
			s := rsSelectors[owner]
			if s == nil || !s.Matches(labels.Set(o.Meta.Labels)) {
				return
			}
		}
		v.Pods = append(v.Pods, o.pod())
		scope.subjects[o.Meta.UID] = "Pod/" + o.Meta.Name
	})
	if err != nil {
		v.Warnings = append(v.Warnings, "Pod list incomplete: "+err.Error()+". Pods and events cover only verified members.")
	}
	slices.SortFunc(v.Pods, func(a, b RolloutPod) int { return strings.Compare(a.Name, b.Name) })
}
