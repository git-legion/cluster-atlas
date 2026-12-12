package cluster

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestManifestProjection(t *testing.T) {
	tests := []struct {
		group, kind, fragment string
		present               []string
	}{
		{"", "ConfigMap", `"data":{"key":"MUST-NOT-ESCAPE"},"binaryData":{"key":"MUST-NOT-ESCAPE"}`, nil},
		{"", "Secret", `"data":{"key":"MUST-NOT-ESCAPE"},"stringData":{"key":"MUST-NOT-ESCAPE"}`, nil},
		{"operator.example", "Deployment", `"spec":{"replicas":"MUST-NOT-ESCAPE"}`, nil},
		{"", "Service", `"spec":{"selector":{"app":"broad","auth_token":"MUST-NOT-ESCAPE"},"type":"NodePort"}`, []string{`"type":"NodePort"`}},
		{"", "Pod", `"status":{"podIP":"10.0.0.1","containerStatuses":[{"name":"web","ready":true,"restartCount":2}]}`, []string{`"podIP":"10.0.0.1"`, `"restartCount":2`}},
		{"", "Service", `"status":{"loadBalancer":{"ingress":[{"hostname":"app.example.test"}]}},"spec":{"ports":[{"port":8443,"appProtocol":"https"}]}`, []string{`"hostname":"app.example.test"`, `"appProtocol":"https"`}},
		{"networking.k8s.io", "Ingress", `"spec":{"rules":[{"host":"web.example.test","http":{"paths":[{"path":"/orders","pathType":"Prefix"}]}}]}`, []string{`"path":"/orders"`, `"host":"web.example.test"`}},
		{"networking.k8s.io", "NetworkPolicy", `"spec":{"podSelector":{"matchExpressions":[{"key":"token","operator":"In","values":["MUST-NOT-ESCAPE"]}],"matchLabels":{"app":"web","password":"MUST-NOT-ESCAPE"}},"ingress":[{"from":[{"namespaceSelector":{}}],"ports":[{"port":443}]}],"egress":[],"policyTypes":["Ingress","Egress"]}`, []string{`"policyTypes":["Ingress","Egress"]`, `"namespaceSelector":{}`, `"egress":[]`, `"port":443`, `[REDACTED]`}},
		{"storage.k8s.io", "StorageClass", `"provisioner":"example.test","parameters":{"arbitrary":"MUST-NOT-ESCAPE"}`, []string{`"provisioner":"example.test"`}},
		{"events.k8s.io", "Event", `"note":"MUST-NOT-ESCAPE","reason":"free text: MUST-NOT-ESCAPE","regarding":{"kind":"Pod","name":"p"},"series":{"lastObservedTime":"2026-03-02T10:11:12Z","count":2}`, []string{`"regarding":{"kind":"Pod","name":"p"}`, `"lastObservedTime":"2026-03-02T10:11:12Z"`}},
		{"apps", "Deployment", `"spec":{"template":{"metadata":{"annotations":{"a":"MUST-NOT-ESCAPE"}},"spec":{
			"initContainers":[{"image":"https://placeholder@MUST-NOT-ESCAPE","env":[{"name":"K","value":"MUST-NOT-ESCAPE"}]}],
			"containers":[{"image":"test.example:5000/image:tag","command":["MUST-NOT-ESCAPE"],"lifecycle":{"postStart":{"exec":{"command":["MUST-NOT-ESCAPE"]}}}}],
			"volumes":[{"name":"disk","csi":{"volumeAttributes":{"x":"MUST-NOT-ESCAPE"},"nodePublishSecretRef":{"name":"ref"}}}]}}}`,
			[]string{`"image":"[REDACTED]"`, `"value":"[REDACTED]"`, `"image":"test.example:5000/image:tag"`, `"nodePublishSecretRef":{"name":"ref"}`}},
	}
	for _, tt := range tests {
		t.Run(tt.group+"/"+tt.kind, func(t *testing.T) {
			raw := `{"metadata":{"name":"a","uid":"uid-01","namespace":"default","annotations":{"note":"MUST-NOT-ESCAPE"},
				"ownerReferences":[{"name":"owner","uid":"parent-uid","kind":"Pod","apiVersion":"v1"}]},` + tt.fragment + `}`
			var obj map[string]any
			if err := json.Unmarshal([]byte(raw), &obj); err != nil {
				t.Fatal(err)
			}
			m := sanitize(obj, resource{version: version{tt.group, "v1"}, kind: tt.kind, namespaced: true})
			b, err := json.Marshal(m)
			if err != nil || m == nil {
				t.Fatal("object not retained")
			}
			s := string(b)
			if strings.Contains(s, "MUST-NOT-ESCAPE") || strings.Contains(s, "broad") {
				t.Fatal("sensitive content or weakened selector escaped projection")
			}
			for _, wanted := range append(tt.present, `"uid":"parent-uid"`, `"uid":"uid-01"`) {
				if !strings.Contains(s, wanted) {
					t.Errorf("missing projected field: %s", wanted)
				}
			}
		})
	}
}
