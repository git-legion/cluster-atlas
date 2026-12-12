package api

import (
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"cluster-atlas/internal/cluster"
)

const deployPodJSON = `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"example","annotations":{"note":"private-canary"}},"spec":{"containers":[{"name":"web","image":"nginx:stable"}]}}`

func deployManifest(version, kind string) string {
	if kind == "Pod" {
		return deployPodJSON
	}
	if kind == "Service" {
		return `{"apiVersion":"v1","kind":"Service","metadata":{"name":"example","namespace":"shop"},"spec":{"type":"ClusterIP","selector":{"app":"web"},"ports":[{"port":80,"targetPort":80}]}}`
	}
	service := ""
	if kind == "StatefulSet" {
		service = `"serviceName":"web",`
	}
	return fmt.Sprintf(`{"apiVersion":%q,"kind":%q,"metadata":{"name":"example","namespace":"shop"},"spec":{%s"selector":{"matchLabels":{"app":"web"}},"template":{"metadata":{"labels":{"app":"web"}},"spec":{"containers":[{"name":"web","image":"nginx:stable"}]}}}}`,
		version, kind, service)
}

func deployEnvelope(ctx, ns, manifest string) string {
	return fmt.Sprintf(`{"context":%q,"namespace":%q,"resource":%s}`, ctx, ns, manifest)
}

func issueDeploy(body string, alter func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "http://localhost/api/deploy", strings.NewReader(body))
	r.Header.Set("Origin", "http://localhost")
	r.Header.Set("X-Atlas-Action", "deploy")
	r.Header.Set("Content-Type", "application/json; charset=utf-8")
	if alter != nil {
		alter(r)
	}
	w := httptest.NewRecorder()
	testCommandApp().ServeHTTP(w, r)
	return w
}

func TestDeployLocalWriteGuards(t *testing.T) {
	body := deployEnvelope(Demo, "shop", deployPodJSON)
	for _, tt := range []struct {
		name string
		code int
		edit func(*http.Request)
	}{
		{"wrong method", 405, func(r *http.Request) { r.Method = "PUT" }},
		{"missing origin", 403, func(r *http.Request) { r.Header.Del("Origin") }},
		{"cross site", 403, func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }},
		{"scheme mismatch", 403, func(r *http.Request) { r.Header.Set("Origin", "https://localhost") }},
		{"nonlocal", 403, func(r *http.Request) { r.Host = "other.example"; r.Header.Set("Origin", "http://other.example") }},
		{"missing intent", 403, func(r *http.Request) { r.Header.Del("X-Atlas-Action") }},
		{"wrong intent", 403, func(r *http.Request) { r.Header.Set("X-Atlas-Action", "playground") }},
		{"duplicate intent", 403, func(r *http.Request) { r.Header.Add("X-Atlas-Action", "deploy") }},
		{"wrong content type", 415, func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }},
		{"query options", 400, func(r *http.Request) { r.URL.RawQuery = "force=true" }},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if w := issueDeploy(body, tt.edit); w.Code != tt.code {
				t.Fatalf("got %d %s", w.Code, w.Body)
			}
		})
	}
}

func TestDeployRejectsBeforeContactingKubernetes(t *testing.T) {
	var calls atomic.Int32
	kube := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(500)
	}))
	defer kube.Close()
	testKubeconfig(t, kube.URL, "")
	good := deployEnvelope("test", "shop", deployPodJSON)
	for _, body := range []string{
		good + "{}", `[]`, `null`, `{"scope":"other"}`,
		strings.Replace(good, `"context"`, `"context":"other","context"`, 1),
		strings.Replace(good, `"context"`, `"Context"`, 1),
		strings.Replace(good, `"kind"`, `"kind":"Pod","kind"`, 1),
		strings.Replace(good, `"note"`, `"note":"duplicate","note"`, 1),
		deployEnvelope("", "shop", deployPodJSON), deployEnvelope("test", "", deployPodJSON),
		deployEnvelope("test", "Shop", deployPodJSON), deployEnvelope("test", "../", deployPodJSON),
		deployEnvelope("test", "shop", "["+deployPodJSON+"]"),
		strings.Replace(good, `"Pod"`, `"List"`, 1), strings.Replace(good, `"Pod"`, `"pods"`, 1),
		strings.Replace(good, `"Pod"`, `"Secret"`, 1), strings.Replace(good, `"v1"`, `"apps/v1"`, 1),
		strings.Replace(good, `"Pod"`, `"Deployment"`, 1),
		strings.Replace(good, `"name":"example"`, `"name":"example","namespace":"other"`, 1),
		strings.Replace(good, `"name":"example"`, `"name":"example","namespace":null`, 1),
		strings.Replace(good, `"name":"example"`, `"uid":"existing","name":"example"`, 1),
		strings.Replace(good, `"name":"example"`, `"resourceVersion":"123","name":"example"`, 1),
		strings.Replace(good, `"name":"example"`, `"managedFields":[],"name":"example"`, 1),
		strings.Replace(good, `"name":"example"`, `"creationTimestamp":null,"name":"example"`, 1),
		strings.Replace(good, `"name":"example"`, `"generateName":"example-"`, 1),
		strings.Replace(good, `"name":"example"`, `"name":"../foo"`, 1),
		strings.Replace(good, `"metadata"`, `"status":null,"metadata"`, 1),
		deployEnvelope("test", "shop", strings.Replace(deployManifest("apps/v1", "StatefulSet"), `"labels"`, `"namespace":"other","labels"`, 1)),
		deployEnvelope("test", "other", deployManifest("v1", "Service")),
		deployEnvelope("test", "shop", strings.Replace(deployManifest("v1", "Service"), `"apiVersion":"v1"`, `"apiVersion":"apps/v1"`, 1)),
	} {
		w := issueDeploy(body, nil)
		if w.Code != 400 || strings.Contains(w.Body.String(), "private-canary") {
			t.Errorf("unexpected response %d %s for %s", w.Code, w.Body, body)
		}
	}
	w := issueDeploy(good+strings.Repeat(" ", cluster.DeployBodyLimit), nil)
	if w.Code != 413 || calls.Load() != 0 {
		t.Fatalf("oversize status %d; upstream calls %d", w.Code, calls.Load())
	}
}

func TestDeployDemoWorksWithoutKubeconfig(t *testing.T) {
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "missing-config"))
	for _, kind := range []string{"Pod", "Deployment", "StatefulSet", "Service"} {
		w := issueDeploy(deployEnvelope(Demo, "shop", deployManifest("apps/v1", kind)), nil)
		var got cluster.CreatedWorkload
		if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &got) != nil || !got.Simulated ||
			got.Kind != kind || got.Namespace != "shop" || got.Name != "example" || got.UID == "" {
			t.Errorf("unexpected demo result: %d %s", w.Code, w.Body)
		}
	}
	for _, invalid := range []string{
		strings.Replace(deployPodJSON, `"containers"`, `"typo"`, 1),
		strings.Replace(deployPodJSON, `{"name":"web","image":"nginx:stable"}`, ``, 1),
		strings.Replace(deployPodJSON, `"image":"nginx:stable"`, `"image":2`, 1),
		strings.Replace(deployManifest("apps/v1", "Deployment"), `"app":"web"`, `"app":"different"`, 1),
		strings.Replace(deployManifest("apps/v1", "StatefulSet"), `"serviceName":"web",`, ``, 1),
		strings.Replace(deployManifest("v1", "Service"), `"port":80`, `"port":0`, 1),
		strings.Replace(deployManifest("v1", "Service"), `"ports"`, `"bogus"`, 1),
		strings.Replace(deployManifest("v1", "Service"), `"type":"ClusterIP"`, `"type":"ExternalName"`, 1),
	} {
		if w := issueDeploy(deployEnvelope(Demo, "shop", invalid), nil); w.Code != 400 {
			t.Errorf("invalid demo workload: %d %s", w.Code, w.Body)
		}
	}
}

func TestDeployNativeScopedCreateAndResponseProjection(t *testing.T) {
	for _, tt := range []struct{ kind, version, path string }{
		{"Pod", "v1", "/prefix/api/v1/namespaces/shop/pods"},
		{"Deployment", "apps/v1", "/prefix/apis/apps/v1/namespaces/shop/deployments"},
		{"StatefulSet", "apps/v1", "/prefix/apis/apps/v1/namespaces/shop/statefulsets"},
		{"Service", "v1", "/prefix/api/v1/namespaces/shop/services"},
	} {
		t.Run(tt.kind, func(t *testing.T) {
			var calls atomic.Int32
			manifest := deployManifest(tt.version, tt.kind)
			kube := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				data, err := io.ReadAll(r.Body)
				if r.Method != "POST" || r.URL.Path != tt.path || r.URL.RawQuery != "fieldValidation=Strict" ||
					r.Header.Get("Authorization") != "Bearer private-canary" || r.Header.Get("Cookie") != "" ||
					r.Header.Get("Content-Type") != "application/json" || err != nil || string(data) != manifest {
					t.Errorf("unexpected request %s %s or incorrect headers/body", r.Method, r.URL)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				fmt.Fprintf(w, `{"apiVersion":%q,"kind":%q,"metadata":{"uid":"generated-123","name":"example","namespace":"shop","annotations":{"detail":"private-canary"}},"spec":{"private":"private-canary"}}`, tt.version, tt.kind)
			}))
			defer kube.Close()
			cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: kube.Certificate().Raw})
			testKubeconfig(t, kube.URL+"/prefix", base64.StdEncoding.EncodeToString(cert))
			w := issueDeploy(deployEnvelope("test", "shop", manifest), func(r *http.Request) {
				r.Header.Set("Authorization", "Bearer browser")
				r.Header.Set("Cookie", "not-for-kubernetes")
			})
			var got cluster.CreatedWorkload
			var fields map[string]any
			want := cluster.CreatedWorkload{UID: "generated-123", Kind: tt.kind, Name: "example", Namespace: "shop"}
			if w.Code != 201 || calls.Load() != 1 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got != want ||
				json.Unmarshal(w.Body.Bytes(), &fields) != nil || len(fields) != 5 || fields["simulated"] != false {
				t.Fatalf("unexpected result: %d %s, %d upstream calls", w.Code, w.Body, calls.Load())
			}
		})
	}
}

func TestDeployReportsSafeErrorsAndNeverReplays(t *testing.T) {
	for _, tt := range []struct {
		status, want int
		body, detail string
	}{
		{409, 409, "private-canary", "already exists"},
		{403, 403, "private-canary", "denied"},
		{422, 422, `{"message":"private-canary"}`, "rejected"},
		{422, 422, `{"details":{"causes":[{"field":"spec.containers[0].private-canary","message":"private-canary"}]}}`, "check spec.containers."},
		{429, 429, "private-canary", "429"},
		{307, 502, "private-canary", "check the workload"},
		{503, 503, "private-canary", "check the workload"},
		{200, 502, "private-canary", "check the workload"},
		{201, 502, `{"kind":"Status","message":"private-canary"}`, "check the workload"},
		{201, 502, `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"other","namespace":"shop","uid":"p"}}`, "check the workload"},
		{201, 502, `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"example","namespace":"shop","uid":"private\ncanary"}}`, "check the workload"},
		{201, 502, `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"example","namespace":"shop","uid":"p","uid":"p2"}}`, "check the workload"},
	} {
		t.Run(fmt.Sprint(tt.status), func(t *testing.T) {
			var calls atomic.Int32
			kube := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
				w.Header().Set("Location", "/do-not-follow")
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(tt.status)
				fmt.Fprint(w, tt.body)
			}))
			defer kube.Close()
			testKubeconfig(t, kube.URL, "")
			w := issueDeploy(deployEnvelope("test", "shop", deployPodJSON), nil)
			if w.Code != tt.want || !strings.Contains(w.Body.String(), tt.detail) || strings.Contains(w.Body.String(), "private-canary") ||
				calls.Load() != 1 {
				t.Errorf("unexpected failure: %d %s; %d calls", w.Code, w.Body, calls.Load())
			}
		})
	}
}
