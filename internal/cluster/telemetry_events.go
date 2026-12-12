package cluster

import (
	"context"
	"maps"
	"net/url"
	"slices"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/fields"
)

type workloadEvent struct {
	Meta           telemetryMeta `json:"metadata"`
	Type           string        `json:"type"`
	Reason         string        `json:"reason"`
	EventTime      time.Time     `json:"eventTime"`
	LastTimestamp  time.Time     `json:"lastTimestamp"`
	FirstTimestamp time.Time     `json:"firstTimestamp"`
	Count          int           `json:"count"`
	Series         struct {
		LastObservedTime time.Time `json:"lastObservedTime"`
		Count            int       `json:"count"`
	} `json:"series"`
	Involved struct {
		Name      string `json:"name"`
		Kind      string `json:"kind"`
		UID       string `json:"uid"`
		Namespace string `json:"namespace"`
	} `json:"involvedObject"`
}

func (s *telemetryScope) event(e workloadEvent) (TelemetryEvent, time.Time, bool) {
	subject, ok := s.subjects[e.Involved.UID]
	if !ok || e.Meta.UID == "" || e.Meta.Namespace != s.namespace || e.Involved.Namespace != s.namespace ||
		subject != e.Involved.Kind+"/"+e.Involved.Name {
		return TelemetryEvent{}, time.Time{}, false
	}
	at, count := e.Series.LastObservedTime, e.Series.Count
	if at.IsZero() {
		at = e.LastTimestamp
	}
	if at.IsZero() {
		at = e.EventTime
	}
	if at.IsZero() {
		at = e.FirstTimestamp
	}
	if at.IsZero() {
		at = e.Meta.CreationTimestamp
	}
	if at.IsZero() {
		return TelemetryEvent{}, time.Time{}, false
	}
	if count <= 0 {
		// In the modern Event API a single occurrence has no series.
		count = max(1, e.Count)
	}
	reason := e.Reason
	if !conditionCode.MatchString(reason) {
		reason = "Unspecified"
	}
	typ := e.Type
	if typ != "Normal" && typ != "Warning" {
		typ = "Unknown"
	}
	return TelemetryEvent{UID: e.Meta.UID, Count: count, Type: typ, Reason: reason, Subject: subject, At: at.UTC().Format(time.RFC3339Nano)}, at, true
}

func (s *telemetryScope) readEvents(ctx context.Context, r *reader) ([]TelemetryEvent, string) {
	type entry struct {
		event TelemetryEvent
		at    time.Time
	}
	matches := map[string]entry{}
	consume := func(raw workloadEvent) {
		if e, at, ok := s.event(raw); ok {
			matches[e.UID] = entry{e, at}
		}
	}
	// Field-select by UID for small workloads. For larger ones, use one
	// bounded namespaced scan with the same exact membership check instead
	// of making one request per replica. Core Events has no UID "in" selector.
	subjects := []string{""}
	// A typical rolling Deployment has a Deployment, multiple retained
	// ReplicaSets and several Pods. Prefer precise queries for that case.
	if len(s.subjects) <= 12 {
		subjects = slices.Sorted(maps.Keys(s.subjects))
	}
	path := "/api/v1/namespaces/" + s.namespace + "/events"
	warning := ""
	for _, uid := range subjects {
		q := url.Values{}
		if uid != "" {
			q.Set("fieldSelector", fields.OneTermEqualSelector("involvedObject.uid", uid).String())
		}
		if err := telemetryList(ctx, r, path, "v1", "Event", q, consume); err != nil {
			warning = "Workload event list incomplete: " + err.Error() + "."
			if ctx.Err() != nil || AccessStatus(err) == 403 {
				break
			}
		}
	}
	ordered := slices.SortedFunc(maps.Values(matches), func(a, b entry) int {
		if cmp := b.at.Compare(a.at); cmp != 0 {
			return cmp
		}
		return strings.Compare(a.event.UID, b.event.UID)
	})
	const maxEvents = 50
	if len(ordered) > maxEvents {
		ordered = ordered[:maxEvents]
		warning = appendWarning(warning, "Showing only the 50 newest matching events read.")
	}
	events := make([]TelemetryEvent, 0, len(ordered))
	for _, e := range ordered {
		events = append(events, e.event)
	}
	return events, warning
}
