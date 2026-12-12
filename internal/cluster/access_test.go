package cluster

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPodLogTail(t *testing.T) {
	for _, tc := range []struct {
		name                string
		body, want          string
		previous, truncated bool
	}{
		{"current", "timestamp a\ntimestamp b\n", "timestamp a\ntimestamp b\n", false, false},
		{"previous", "discard\n" + strings.Repeat("x\n", 199) + "last", strings.Repeat("x\n", 199) + "last", true, true},
		{"exact lines", strings.Repeat("a\n", logLines), strings.Repeat("a\n", logLines), false, false},
		{"exact bytes", strings.Repeat("a", previewBytes), strings.Repeat("a", previewBytes), false, false},
		{"excess bytes", strings.Repeat("a", previewBytes+20), strings.Repeat("a", previewBytes), false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				want := url.Values{"container": {"worker"}, "timestamps": {"true"}, "tailLines": {"201"}, "limitBytes": {"65537"}}
				if tc.previous {
					want.Set("previous", "true")
				}
				if r.Method != "GET" || r.URL.Path != "/prefix/api/v1/namespaces/shop/pods/catalog.0/log" || !reflect.DeepEqual(r.URL.Query(), want) {
					t.Errorf("unexpected log request: %s %s", r.Method, r.URL)
				}
				fmt.Fprint(w, tc.body)
			}))
			defer server.Close()
			kubeconfig(t, server.URL+"/prefix")
			v, err := PodLogs(context.Background(), "a-context", "shop", "catalog.0", "worker", tc.previous)
			if err != nil || v.Text != tc.want || v.Truncated != tc.truncated {
				t.Fatalf("log preview: bytes=%d truncated=%t err=%v", len(v.Text), v.Truncated, err)
			}
		})
	}
}

func TestValidatedRootProxy(t *testing.T) {
	for _, tc := range []struct {
		name, kind, scheme, spec string
		port                     int
		proxyID                  string
		wantStatus               int
	}{
		{"pod numeric", "Pod", "http", `{"containers":[{"ports":[{"name":"web","containerPort":8080,"hostPort":90}]}]}`, 8080, "http:catalog:8080", 200},
		{"pod rejects host port", "Pod", "http", `{"containers":[{"ports":[{"containerPort":8080,"hostPort":90}]}]}`, 90, "", 400},
		{"init TCP port", "Pod", "https", `{"initContainers":[{"ports":[{"containerPort":8443,"protocol":"TCP"}]}]}`, 8443, "https:catalog:8443", 200},
		{"pod rejects UDP", "Pod", "http", `{"containers":[{"ports":[{"containerPort":80,"protocol":"UDP"}]}]}`, 80, "", 400},
		{"named service port", "Service", "https", `{"ports":[{"name":"web","port":443,"targetPort":9443}]}`, 443, "https:catalog:web", 200},
		{"unnamed service port", "Service", "http", `{"ports":[{"port":80,"targetPort":"web"}]}`, 80, "http:catalog:", 200},
		{"numeric service port name", "Service", "http", `{"ports":[{"name":"123","port":80,"targetPort":"web"}]}`, 80, "http:catalog:80", 200},
		{"TCP and UDP service port", "Service", "http", `{"ports":[{"name":"udp","port":80,"protocol":"UDP"},{"name":"tcp","port":80,"protocol":"TCP"}]}`, 80, "http:catalog:tcp", 200},
		{"unsafe declared name", "Service", "http", `{"ports":[{"name":"../wrong","port":80}]}`, 80, "", 502},
		{"service rejects target port", "Service", "http", `{"ports":[{"port":443,"targetPort":9443}]}`, 9443, "", 400},
		{"service rejects SCTP", "Service", "http", `{"ports":[{"port":80,"protocol":"SCTP"}]}`, 80, "", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := "/prefix/api/v1/namespaces/shop/" + strings.ToLower(tc.kind) + "s/"
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := calls.Add(1)
				if r.Method != "GET" || r.URL.RawQuery != "" {
					t.Errorf("unexpected method/query: %s %s", r.Method, r.URL)
				}
				switch {
				case n == 1 && r.URL.Path == base+"catalog":
					fmt.Fprintf(w, `{"apiVersion":"v1","kind":%q,"metadata":{"name":"catalog","namespace":"shop","annotations":{"secret":"do-not-return"}},"spec":%s}`, tc.kind, tc.spec)
				case n == 2 && tc.proxyID != "" && r.URL.Path == base+tc.proxyID+"/proxy/":
					w.Header().Set("Content-Type", "application/json; charset=utf-8")
					w.WriteHeader(201)
					fmt.Fprint(w, `{"ok":true}`)
				default:
					t.Errorf("unexpected request %d: %s", n, r.URL)
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			kubeconfig(t, server.URL+"/prefix")
			v, err := WorkloadResponse(context.Background(), "a-context", "shop", "catalog", tc.kind, tc.port, tc.scheme)
			if tc.wantStatus != 200 {
				if err == nil || AccessStatus(err) != tc.wantStatus || calls.Load() != 1 {
					t.Fatalf("failed selection: %v, %d calls", err, calls.Load())
				}
			} else if err != nil || v.Status != 201 || v.ContentType != "application/json" || v.Text != `{"ok":true}` || v.Truncated || calls.Load() != 2 {
				t.Fatalf("invalid response preview %#v: %v", v, err)
			}
		})
	}
}

const accessPod = `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"p","namespace":"shop"},"spec":{"containers":[{"ports":[{"containerPort":80}]}]}}`

func TestMonitorUpstreamFailures(t *testing.T) {
	const secret = "must-not-echo"
	for _, tc := range []struct {
		name        string
		readCode    int
		readBody    string
		proxyCode   int
		proxyBody   string
		wantStatus  int
		expectProxy bool
	}{
		{"get forbidden", 403, secret, 0, "", 403, false},
		{"API Status instead of object", 200, `{"apiVersion":"v1","kind":"Status","code":403,"message":"` + secret + `"}`, 0, "", 403, false},
		{"wrong kind", 200, strings.Replace(accessPod, `"Pod"`, `"Secret"`, 1), 0, "", 502, false},
		{"wrong namespace", 200, strings.Replace(accessPod, `"shop"`, `"other"`, 1), 0, "", 502, false},
		{"wrong name", 200, strings.Replace(accessPod, `"p"`, `"other"`, 1), 0, "", 502, false},
		{"wrong version", 200, strings.Replace(accessPod, `"v1"`, `"other/v1"`, 1), 0, "", 502, false},
		{"malformed object", 200, secret, 0, "", 502, false},
		{"proxy forbidden", 200, accessPod, 403, secret, 403, true},
		{"proxy unauthorized", 200, accessPod, 401, secret, 401, true},
		{"proxy error", 200, accessPod, 502, secret, 502, true},
		{"status with ok HTTP code", 200, accessPod, 200, `{"apiVersion":"v1","kind":"Status","code":503,"message":"` + secret + `"}`, 503, true},
		{"oversized status", 200, accessPod, 200, `{"kind":"Status","apiVersion":"v1","message":"` + strings.Repeat(secret, previewBytes/4) + `"}`, 502, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var proxy atomic.Bool
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v1/namespaces/shop/pods/p":
					w.WriteHeader(tc.readCode)
					fmt.Fprint(w, tc.readBody)
				case "/api/v1/namespaces/shop/pods/http:p:80/proxy/":
					proxy.Store(true)
					w.WriteHeader(tc.proxyCode)
					fmt.Fprint(w, tc.proxyBody)
				default:
					t.Error("unexpected request", r.URL)
				}
			}))
			defer server.Close()
			kubeconfig(t, server.URL)
			v, err := WorkloadResponse(context.Background(), "a-context", "shop", "p", "Pod", 80, "http")
			if err == nil || AccessStatus(err) != tc.wantStatus || strings.Contains(err.Error(), secret) || v != (ResponsePreview{}) || proxy.Load() != tc.expectProxy {
				t.Fatalf("unexpected response/error: %#v %v, proxy=%t", v, err, proxy.Load())
			}
		})
	}
}

func TestProxyBoundedAndNoRedirect(t *testing.T) {
	var followed atomic.Bool
	host := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { followed.Store(true) }))
	defer host.Close()
	for _, tc := range []struct {
		code      int
		media     string
		body      string
		want      string
		truncated bool
	}{
		{200, "text/plain", strings.Repeat("x", previewBytes+1), strings.Repeat("x", previewBytes), true},
		{200, "application/json", `{"kind":"Status","state":"ready"}`, `{"kind":"Status","state":"ready"}`, false},
		{200, "application/octet-stream", "\x00\x01", "[Non-text response body omitted]", false},
		{302, "text/html", host.URL + "/sensitive", "", false},
	} {
		t.Run(fmt.Sprint(tc.code, tc.media), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/pods/p") {
					fmt.Fprint(w, accessPod)
					return
				}
				w.Header().Set("Content-Type", tc.media)
				w.Header().Set("Location", host.URL+"/sensitive")
				w.WriteHeader(tc.code)
				fmt.Fprint(w, tc.body)
			}))
			defer server.Close()
			kubeconfig(t, server.URL)
			v, err := WorkloadResponse(context.Background(), "a-context", "shop", "p", "Pod", 80, "http")
			if err != nil || v.Status != tc.code || v.Text != tc.want || v.Truncated != tc.truncated || followed.Load() {
				t.Fatalf("code=%d bytes=%d truncated=%t err=%v redirected=%t", v.Status, len(v.Text), v.Truncated, err, followed.Load())
			}
		})
	}
}

func TestMonitorCancelDuringBody(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	canceled := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "must-not-echo-partial")
		w.(http.Flusher).Flush()
		cancel()
		select {
		case <-r.Context().Done():
			close(canceled)
		case <-time.After(2 * time.Second):
			t.Error("upstream request was not canceled")
		}
	}))
	defer server.Close()
	defer cancel()
	kubeconfig(t, server.URL)
	v, err := PodLogs(ctx, "a-context", "shop", "p", "worker", false)
	if !errors.Is(err, context.Canceled) || v != (LogPreview{}) {
		t.Fatalf("partial result or dropped cancellation: %#v %v", v, err)
	}
	select {
	case <-canceled:
	case <-time.After(3 * time.Second):
		t.Error("request cancellation did not reach Kubernetes")
	}
}
