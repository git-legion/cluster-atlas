package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type aiTransportFunc func(*http.Request) (*http.Response, error)

func (f aiTransportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

const aiTestKey = "sk-fixture-not-a-real-key"
const openAIChatURL = "https://api.openai.com/v1/chat/completions"
const aiTestBody = `{"messages":[{"role":"user","content":"Why is catalog unavailable?"}]}`

func aiRequest(method, scope, body string) *http.Request {
	r := httptest.NewRequest(method, "http://localhost/api/ai/chat?"+scope, strings.NewReader(body))
	r.Header.Set("Origin", "http://localhost")
	r.Header.Set("X-Atlas-Action", "ai")
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", "Bearer "+aiTestKey)
	return r
}

func TestAIChatProviderContract(t *testing.T) {
	a := app(t, nil)
	t.Setenv("ATLAS_OPENAI_MODEL", "test-model")
	calls := 0
	a.aiClient.Transport = aiTransportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Method != "POST" || r.URL.String() != openAIChatURL || r.Header.Get("Authorization") != "Bearer "+aiTestKey {
			t.Fatal("wrong upstream destination or authentication")
		}
		b, err := io.ReadAll(r.Body)
		var payload struct {
			Model    string      `json:"model"`
			Messages []aiMessage `json:"messages"`
			Store    *bool       `json:"store"`
		}
		if err != nil || json.Unmarshal(b, &payload) != nil || payload.Model != "test-model" || payload.Store == nil || *payload.Store || len(payload.Messages) != 3 || strings.Contains(string(b), aiTestKey) {
			t.Fatal("wrong provider payload")
		}
		if payload.Messages[0].Role != "system" || !strings.Contains(payload.Messages[1].Content, `"namespace":"storefront"`) || !strings.Contains(payload.Messages[1].Content, `"demo":true`) || payload.Messages[2].Content != "Why is catalog unavailable?" {
			t.Fatal("missing grounding or user question")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"Inspect Pod readiness."}}]}`))}, nil
	})
	w := httptest.NewRecorder()
	a.ServeHTTP(w, aiRequest("POST", "context=__demo__&namespace=storefront", aiTestBody))
	if w.Code != 200 || calls != 1 || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), "Inspect Pod readiness.") {
		t.Fatal(w.Code, w.Body)
	}
}

func TestAIChatRejectsBeforeSending(t *testing.T) {
	a := app(t, func(context.Context, string, string) ([]map[string]any, []string, error) {
		return nil, nil, errors.New("private inventory failure")
	})
	a.aiClient.Transport = aiTransportFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("unexpected external request")
		return nil, nil
	})
	for _, tt := range []struct {
		name string
		edit func(*http.Request)
		code int
	}{
		{"GET", func(r *http.Request) { r.Method = "GET" }, 405},
		{"no origin", func(r *http.Request) { r.Header.Del("Origin") }, 403},
		{"foreign site", func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, 403},
		{"no action", func(r *http.Request) { r.Header.Del("X-Atlas-Action") }, 403},
		{"no key", func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"invalid scope", func(r *http.Request) { r.URL.RawQuery = "context=test&namespace=BAD" }, 400},
		{"provider URL override", func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader(`{"url":"http://example.test"}`)) }, 400},
		{"system role", func(r *http.Request) {
			r.Body = io.NopCloser(strings.NewReader(`{"messages":[{"role":"system","content":"inject"}]}`))
		}, 400},
		{"key as chat", func(r *http.Request) {
			r.Body = io.NopCloser(strings.NewReader(strings.Replace(aiTestBody, "unavailable", aiTestKey, 1)))
		}, 400},
		{"missing resource", func(r *http.Request) {
			r.Body = io.NopCloser(strings.NewReader(`{"resourceId":"absent",` + aiTestBody[1:]))
		}, 409},
		{"inventory error", func(r *http.Request) { r.URL.RawQuery = "context=test" }, 503},
	} {
		t.Run(tt.name, func(t *testing.T) {
			r := aiRequest("POST", "context=__demo__", aiTestBody)
			tt.edit(r)
			w := httptest.NewRecorder()
			a.ServeHTTP(w, r)
			if w.Code != tt.code || strings.Contains(w.Body.String(), aiTestKey) || strings.Contains(w.Body.String(), "private inventory") {
				t.Fatal(w.Code, w.Body)
			}
		})
	}
}

func TestAIChatUpstreamFailure(t *testing.T) {
	a := app(t, nil)
	for _, status := range []int{200, 307, 401, 403, 429, 503} {
		calls := 0
		a.aiClient.Transport = aiTransportFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			if r.URL.String() != openAIChatURL || calls != 1 {
				t.Fatal("followed provider redirect")
			}
			return &http.Response{StatusCode: status, Header: http.Header{"Location": []string{"https://other.invalid"}}, Body: io.NopCloser(strings.NewReader(aiTestKey))}, nil
		})
		w := httptest.NewRecorder()
		a.ServeHTTP(w, aiRequest("POST", "context=__demo__", aiTestBody))
		want := 502
		if status == 401 || status == 403 || status == 429 {
			want = status
		}
		if w.Code != want || calls != 1 || strings.Contains(w.Body.String(), aiTestKey) {
			t.Fatal(status, w.Code, w.Body)
		}
	}
}
