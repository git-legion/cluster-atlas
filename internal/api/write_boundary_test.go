package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDeploymentCannotBeInvokedLikeARead(t *testing.T) {
	a := app(t, nil)
	body := `{"context":"__demo__","namespace":"shop","resource":{"apiVersion":"v1","kind":"Pod","metadata":{"name":"web"},"spec":{"containers":[{"name":"web","image":"nginx"}]}}}`
	for _, tt := range []struct {
		method, origin, site, action, media string
		want                                int
	}{
		{"GET", "", "", "", "", 405},
		{"PATCH", "http://localhost", "same-origin", "deploy", "application/json", 405},
		{"POST", "", "", "deploy", "application/json", 403},
		{"POST", "http://other.example", "cross-site", "deploy", "application/json", 403},
		{"POST", "http://localhost", "same-origin", "playground", "application/json", 403},
		{"POST", "http://localhost", "same-origin", "deploy", "text/plain", 415},
		{"POST", "http://localhost", "same-origin", "deploy", "application/json", 201},
	} {
		r := httptest.NewRequest(tt.method, "http://localhost/api/deploy", strings.NewReader(body))
		r.Header.Set("Origin", tt.origin)
		r.Header.Set("Sec-Fetch-Site", tt.site)
		r.Header.Set("Content-Type", tt.media)
		r.Header.Set("X-Atlas-Action", tt.action)
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != tt.want {
			t.Errorf("%+v: %d %s", tt, w.Code, w.Body)
		}
	}
}

func TestCopilotActionRequiresLocalExplicitConfirmation(t *testing.T) {
	a := app(t, nil)
	p, err := a.prepareCopilotAction(context.Background(), key{Demo, "storefront"}, actionJSON("delete", "v1", "Pod", demoReadyPod, "storefront", ""))
	if err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf(`{"id":%q,"context":"__demo__","namespace":"storefront"}`, p.ID)
	for _, tt := range []struct {
		name   string
		status int
		body   string
		edit   func(*http.Request)
	}{
		{"get", 405, body, func(r *http.Request) { r.Method = "GET" }},
		{"head", 405, body, func(r *http.Request) { r.Method = "HEAD" }},
		{"nonlocal", 403, body, func(r *http.Request) { r.Host = "other.example" }},
		{"missing origin", 403, body, func(r *http.Request) { r.Header.Del("Origin") }},
		{"cross origin", 403, body, func(r *http.Request) { r.Header.Set("Origin", "http://other.example") }},
		{"wrong scheme", 403, body, func(r *http.Request) { r.Header.Set("Origin", "https://localhost") }},
		{"cross site", 403, body, func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }},
		{"missing intent", 403, body, func(r *http.Request) { r.Header.Del("X-Atlas-Action") }},
		{"chat intent", 403, body, func(r *http.Request) { r.Header.Set("X-Atlas-Action", "ai") }},
		{"duplicate intent", 403, body, func(r *http.Request) { r.Header.Add("X-Atlas-Action", "ai-action") }},
		{"non json", 415, body, func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }},
		{"duplicate media", 415, body, func(r *http.Request) { r.Header.Add("Content-Type", "application/json") }},
		{"query", 400, body, func(r *http.Request) { r.URL.RawQuery = "operation=create" }},
		{"oversize", 413, body + strings.Repeat(" ", confirmBodyLimit), nil},
		{"payload override", 400, strings.Replace(body, "{", `{"patch":{"spec":{"data":"private-canary"}},`, 1), nil},
		{"duplicate key", 400, strings.Replace(body, "{", `{"context":"test",`, 1), nil},
		{"missing namespace", 400, strings.Replace(body, `,"namespace":"storefront"`, "", 1), nil},
		{"null namespace", 400, strings.Replace(body, `"storefront"`, `null`, 1), nil},
		{"trailing object", 400, body + `{}`, nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			r := clickRequest(tt.body)
			if tt.edit != nil {
				tt.edit(r)
			}
			w := httptest.NewRecorder()
			a.ServeHTTP(w, r)
			var fields map[string]string
			if w.Code != tt.status || json.Unmarshal(w.Body.Bytes(), &fields) != nil || len(fields) != 1 || fields["error"] == "" || strings.Contains(w.Body.String(), "private-canary") {
				t.Fatalf("unexpected guard response: %d %s", w.Code, w.Body)
			}
		})
	}
	if w := click(a, p.ID, Demo, "storefront"); w.Code != 200 {
		t.Fatal("guard failures consumed the plan")
	}
}
