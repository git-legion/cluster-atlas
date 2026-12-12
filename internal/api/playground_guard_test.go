package api

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPlaygroundCommandBoundary(t *testing.T) {
	a := app(t, nil)
	for _, tt := range []struct {
		method, origin, site, action, media string
		status                              int
	}{
		{"GET", "", "", "", "", 405},
		{"HEAD", "", "", "", "", 405},
		{"POST", "", "", "playground", "application/json", 403},
		{"POST", "https://localhost", "", "playground", "application/json", 403},
		{"POST", "http://localhost:9000", "", "playground", "application/json", 403},
		{"POST", "http://localhost", "cross-site", "playground", "application/json", 403},
		{"POST", "http://localhost", "same-site", "playground", "application/json", 403},
		{"POST", "http://localhost", "same-origin", "", "application/json", 403},
		{"POST", "http://localhost", "same-origin", "playground", "text/plain", 415},
		{"POST", "http://localhost", "same-origin", "playground", "application/json; charset=utf-8", 200},
	} {
		r := httptest.NewRequest(tt.method, "http://localhost/api/playground/command", strings.NewReader(`{"context":"__demo__","namespace":"storefront","command":"kubectl get pods"}`))
		r.Header.Set("Origin", tt.origin)
		r.Header.Set("Sec-Fetch-Site", tt.site)
		r.Header.Set("X-Atlas-Action", tt.action)
		r.Header.Set("Content-Type", tt.media)
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != tt.status {
			t.Errorf("%+v: got %d: %s", tt, w.Code, w.Body.String())
		}
	}
}
