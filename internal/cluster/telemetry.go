package cluster

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
)

// Telemetry is a single observation, never a reconstructed time series.
// PodCount counts confirmed members; PodsWarning means it is only a lower
// bound. Only Pods with usable CPU AND memory contribute to either total.
type Telemetry struct {
	UID            string           `json:"uid"`
	ObservedAt     time.Time        `json:"observedAt"`
	Simulated      bool             `json:"simulated"`
	CPUMilli       *float64         `json:"cpuMilli"`
	MemoryBytes    *float64         `json:"memoryBytes"`
	MetricAt       string           `json:"metricAt"`
	MetricSource   string           `json:"metricSource,omitempty"`
	PodCount       int              `json:"podCount"`
	MeasuredPods   int              `json:"measuredPods"`
	Pods           []TelemetryPod   `json:"pods"`
	Events         []TelemetryEvent `json:"events"`
	MetricsWarning string           `json:"metricsWarning,omitempty"`
	EventsWarning  string           `json:"eventsWarning,omitempty"`
	PodsWarning    string           `json:"podsWarning,omitempty"`
}

type TelemetryPod struct {
	Name       string   `json:"name"`
	UID        string   `json:"uid"`
	Containers []string `json:"containers"`
}

type TelemetryEvent struct {
	UID     string `json:"uid"`
	Count   int    `json:"count"`
	Type    string `json:"type"`
	Reason  string `json:"reason"`
	Subject string `json:"subject"`
	At      string `json:"at"`
}

// Small positive projections: no event messages, annotations, env or raw
// manifests are part of the public interface or kept across observations.
type telemetryMeta struct {
	Name              string                  `json:"name"`
	Namespace         string                  `json:"namespace"`
	UID               string                  `json:"uid"`
	CreationTimestamp time.Time               `json:"creationTimestamp"`
	OwnerReferences   []metav1.OwnerReference `json:"ownerReferences"`
}

type namedContainer struct {
	Name string `json:"name"`
}

type telemetryObject struct {
	APIVersion string        `json:"apiVersion"`
	Kind       string        `json:"kind"`
	Code       int           `json:"code"`
	Meta       telemetryMeta `json:"metadata"`
	Spec       struct {
		NodeName            string                `json:"nodeName"`
		Selector            *metav1.LabelSelector `json:"selector"`
		Containers          []namedContainer      `json:"containers"`
		InitContainers      []namedContainer      `json:"initContainers"`
		EphemeralContainers []namedContainer      `json:"ephemeralContainers"`
	} `json:"spec"`
}

const (
	telemetryPageSize = 50
	telemetryMaxPages = 4 // per list; independent of number of replicas
	telemetryMaxItems = telemetryPageSize * telemetryMaxPages
)

var errTelemetryLimit = errors.New("telemetry read limit reached; results may be incomplete")

type listBudget struct {
	pageSize, pages int
	pageBytes       int64
}

var workloadListBudget = listBudget{telemetryPageSize, telemetryMaxPages, objectBytes}

// Aggregated APIs may ignore limit. Bound request count, item count, page
// bytes and wall time independently. Preserve previously verified pages on a
// failure; callers must label the result as incomplete.
func telemetryList[T any](ctx context.Context, r *reader, path, version, kind string, q url.Values, visit func(T)) error {
	return boundedTelemetryList(ctx, r, path, version, kind, q, workloadListBudget, visit)
}

func boundedTelemetryList[T any](ctx context.Context, r *reader, path, version, kind string, q url.Values, budget listBudget, visit func(T)) error {
	q.Set("limit", strconv.Itoa(budget.pageSize))
	maxItems := budget.pageSize * budget.pages
	n := 0
	for range budget.pages {
		var page struct {
			APIVersion string `json:"apiVersion"`
			Kind       string `json:"kind"`
			Code       int    `json:"code"`
			Metadata   struct {
				Continue string `json:"continue"`
			} `json:"metadata"`
			Items json.RawMessage `json:"items"`
		}
		if err := r.getJSON(ctx, path, q, "application/json", &page, budget.pageBytes); err != nil {
			return err
		}
		if page.Kind == "Status" {
			return statusError(page.Code)
		}
		if page.Kind != kind+"List" || page.APIVersion != version {
			return errors.New("unexpected Kubernetes list type")
		}
		// Avoid expanding an unbounded array of structs (even a small byte
		// budget can fit millions of empty JSON objects). Decode only as many
		// items as we can actually use. A missing items field isn't a verified
		// empty list; Kubernetes may explicitly encode an empty slice as null.
		if !bytes.Equal(page.Items, []byte("null")) {
			dec := json.NewDecoder(bytes.NewReader(page.Items))
			if t, err := dec.Token(); err != nil || t != json.Delim('[') {
				return errors.New("invalid Kubernetes list payload")
			}
			for dec.More() {
				if err := ctx.Err(); err != nil {
					return err
				}
				if n == maxItems {
					return errTelemetryLimit
				}
				var item T
				if err := dec.Decode(&item); err != nil {
					return errors.New("invalid Kubernetes list item")
				}
				visit(item)
				n++
			}
		}
		next := page.Metadata.Continue
		if next == "" {
			return nil
		}
		if next == q.Get("continue") || len(next) > 8192 || n == maxItems {
			return errTelemetryLimit
		}
		q.Set("continue", next)
	}
	return errTelemetryLimit
}

type telemetryPodInfo struct {
	TelemetryPod
	node     string
	created  time.Time
	required []namedContainer // long-running application containers
}

type telemetryScope struct {
	namespace, selector string
	subjects            map[string]string           // UID -> canonical Kind/name
	pods                map[string]telemetryPodInfo // indexed by name (PodMetrics key)
}

func (s *telemetryScope) addPod(o telemetryObject) {
	p := telemetryPodInfo{
		TelemetryPod: TelemetryPod{Name: o.Meta.Name, UID: o.Meta.UID, Containers: []string{}},
		node:         o.Spec.NodeName,
		created:      o.Meta.CreationTimestamp, required: o.Spec.Containers,
	}
	for _, list := range [][]namedContainer{o.Spec.Containers, o.Spec.InitContainers, o.Spec.EphemeralContainers} {
		for _, c := range list {
			if len(validation.IsDNS1123Label(c.Name)) == 0 {
				p.Containers = append(p.Containers, c.Name)
			}
		}
	}
	s.subjects[p.UID] = "Pod/" + p.Name
	s.pods[p.Name] = p
}

func (s *telemetryScope) controlled(m telemetryMeta, kind string) bool {
	if m.Namespace != s.namespace || m.UID == "" || len(validation.IsDNS1123Subdomain(m.Name)) != 0 {
		return false
	}
	for _, ref := range m.OwnerReferences {
		if ref.Controller != nil && *ref.Controller && ref.Kind == kind &&
			s.subjects[string(ref.UID)] == kind+"/"+ref.Name {
			return true
		}
	}
	return false
}

func (s *telemetryScope) deploymentChildren(ctx context.Context, r *reader, dep telemetryObject) string {
	selector, err := metav1.LabelSelectorAsSelector(dep.Spec.Selector)
	if err != nil || dep.Spec.Selector == nil || selector.Empty() || selector.String() == "" || len(selector.String()) > 8192 {
		return "Cannot resolve Deployment Pods: invalid or empty Deployment selector."
	}
	s.selector = selector.String()
	query := func() url.Values { return url.Values{"labelSelector": {s.selector}} }
	rsErr := telemetryList(ctx, r, "/apis/apps/v1/namespaces/"+s.namespace+"/replicasets", "apps/v1", "ReplicaSet", query(), func(o telemetryObject) {
		if s.controlled(o.Meta, "Deployment") {
			s.subjects[o.Meta.UID] = "ReplicaSet/" + o.Meta.Name
		}
	})
	warning := ""
	if rsErr != nil {
		warning = "ReplicaSet list incomplete: " + rsErr.Error() + ". "
	}
	if len(s.subjects) > 1 {
		err := telemetryList(ctx, r, "/api/v1/namespaces/"+s.namespace+"/pods", "v1", "Pod", query(), func(o telemetryObject) {
			if s.controlled(o.Meta, "ReplicaSet") {
				s.addPod(o)
			}
		})
		if err != nil {
			warning += "Pod list incomplete: " + err.Error() + ". "
		}
	}
	if warning != "" {
		warning += "Only confirmed Pods are shown."
	}
	return warning
}

func ReadTelemetry(parent context.Context, contextName, namespace, kind, name, uid string) (Telemetry, error) {
	if !validTarget(contextName, namespace, name) || (kind != "Pod" && kind != "Deployment") || len(uid) > 128 {
		return Telemetry{}, invalidSelection("Select a valid Pod or Deployment in one namespace.")
	}
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()
	r, _, err := contextReader(contextName)
	if err != nil {
		return Telemetry{}, err
	}
	path, version := "/api/v1/namespaces/"+namespace+"/pods/", "v1"
	if kind == "Deployment" {
		path, version = "/apis/apps/v1/namespaces/"+namespace+"/deployments/", "apps/v1"
	}
	var root telemetryObject
	if err := r.getJSON(ctx, path+name, nil, "application/json", &root, objectBytes); err != nil {
		return Telemetry{}, fmt.Errorf("Kubernetes %s: %w", kind, err)
	}
	if root.Kind == "Status" {
		return Telemetry{}, statusError(root.Code)
	}
	if root.APIVersion != version || root.Kind != kind || root.Meta.Name != name || root.Meta.Namespace != namespace || root.Meta.UID == "" {
		return Telemetry{}, errors.New("Kubernetes returned an unexpected workload identity")
	}
	if uid != "" && root.Meta.UID != uid {
		return Telemetry{}, fmt.Errorf("Selected workload UID no longer exists: %w", httpStatus(404))
	}

	s := telemetryScope{namespace: namespace, subjects: map[string]string{root.Meta.UID: kind + "/" + name}, pods: map[string]telemetryPodInfo{}}
	v := Telemetry{UID: root.Meta.UID, Pods: []TelemetryPod{}, Events: []TelemetryEvent{}}
	if kind == "Pod" {
		s.addPod(root)
	} else {
		childCtx, stop := context.WithTimeout(ctx, 5*time.Second)
		v.PodsWarning = s.deploymentChildren(childCtx, r, root)
		stop()
	}
	for _, p := range s.pods {
		v.Pods = append(v.Pods, p.TelemetryPod)
	}
	slices.SortFunc(v.Pods, func(a, b TelemetryPod) int { return strings.Compare(a.Name, b.Name) })
	v.PodCount = len(v.Pods)

	// Independent sources: a slow/forbidden metrics API must not hide events.
	// No goroutine or request per Pod or per ReplicaSet.
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.readUsage(ctx, r, &v, kind, name)
	}()
	v.Events, v.EventsWarning = s.readEvents(ctx, r)
	if v.PodsWarning != "" {
		v.EventsWarning = appendWarning(v.EventsWarning, "Events include only confirmed workload members.")
	}
	<-done
	if err := parent.Err(); err != nil {
		return Telemetry{}, err
	}
	v.ObservedAt = time.Now().UTC()
	return v, nil
}

func appendWarning(current, next string) string {
	if current == "" {
		return next
	}
	return current + " " + next
}
