package cluster

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
)

func TestNamedWorkloadIdentity(t *testing.T) {
	tests := []struct{ kind, version, path string }{
		{"Pod", "v1", "/api/v1/namespaces/shop/pods/p"},
		{"Deployment", "apps/v1", "/apis/apps/v1/namespaces/shop/deployments/p"},
		{"StatefulSet", "apps/v1", "/apis/apps/v1/namespaces/shop/statefulsets/p"},
	}
	for _, tt := range tests {
		t.Run(tt.kind, func(t *testing.T) {
			var round atomic.Int32
			rolloutServer(t, func(r *http.Request) (int, string) {
				kind, version, name := tt.kind, tt.version, "p"
				switch round.Add(1) {
				case 2:
					kind, version = "PartialObjectMetadata", "meta.k8s.io/v1"
				case 3:
					name = "other"
				}
				if r.URL.Path != tt.path || r.URL.RawQuery != "" || !strings.Contains(r.Header.Get("Accept"), "PartialObjectMetadata") {
					t.Errorf("unexpected identity read: %s", r.URL)
				}
				return 200, fmt.Sprintf(`{"kind":%q,"apiVersion":%q,"metadata":{"name":%q,"namespace":"shop","uid":"id","creationTimestamp":"2026-12-11T09:00:00Z"}}`, kind, version, name)
			})
			for range 2 {
				v, err := ReadWorkloadIdentity(context.Background(), "a-context", "shop", tt.kind, "p")
				if err != nil || v.Kind != tt.kind || v.UID != "id" || v.CreationTimestamp.IsZero() {
					t.Fatal(v, err)
				}
			}
			if _, err := ReadWorkloadIdentity(context.Background(), "a-context", "shop", tt.kind, "p"); err == nil {
				t.Fatal("returned a different resource")
			}
		})
	}
}
