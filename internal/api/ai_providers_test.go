package api

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAICatalogIsOfflineAndIsolatesInvalidConfig(t *testing.T) {
	a := app(t, nil)
	a.aiClient.Transport = aiTransportFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("catalog contacted upstream")
		return nil, nil
	})
	t.Setenv("ATLAS_OLLAMA_LOCAL_MODEL", "tiny:custom")
	t.Setenv("ATLAS_LITELLM_BASE_URL", "https://private:secret@proxy.invalid/v1")
	w := request(a, "GET", "/api/ai/providers")
	var got struct{ Providers []aiProvider }
	if w.Code != 200 || strings.Contains(w.Body.String(), "secret") || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Providers) != 7 {
		t.Fatal("bad provider catalog", w.Code)
	}
	for _, p := range got.Providers {
		if p.ID == "litellm" {
			if p.Error == "" || p.BaseURL != "" {
				t.Fatal("exposed invalid endpoint")
			}
		} else if p.Error != "" || p.BaseURL == "" || (p.ID == "ollama-local" && (p.Model != "tiny:custom" || p.RequiresKey)) {
			t.Fatal("unrelated provider configuration affected", p)
		}
	}
}

func TestAIGatewayAndKeylessLocalEndToEnd(t *testing.T) {
	for _, id := range []string{"litellm", "ollama-local"} {
		t.Run(id, func(t *testing.T) {
			a := app(t, nil)
			const token, model = "team.fixture+/=", "team/model:fast"
			local := id == "ollama-local"
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if strings.Contains(string(body), token) || !strings.Contains(string(body), model) || !strings.Contains(string(body), "inventory evidence") || !strings.Contains(string(body), "catalog") {
					t.Error("missing scoped evidence or model, or credential in payload")
				}
				if local {
					if r.URL.Path != "/prefix/api/chat" || len(r.Header.Values("Authorization")) != 0 {
						t.Error("wrong local route or credential")
					}
					fmt.Fprint(w, `{"done":true,"done_reason":"stop","message":{"role":"assistant","content":"healthy"}}`)
				} else {
					if r.URL.Path != "/prefix/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer "+token {
						t.Error("wrong LiteLLM route or credential")
					}
					fmt.Fprint(w, `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"healthy"}}]}`)
				}
			}))
			defer up.Close()
			base, setting := up.URL+"/prefix/v1", "ATLAS_LITELLM_BASE_URL"
			if local {
				base, setting = up.URL+"/prefix/api", "ATLAS_OLLAMA_LOCAL_BASE_URL"
			}
			t.Setenv(setting, base+"/")
			body := fmt.Sprintf(`{"provider":%q,"model":%q,"expectedBaseUrl":%q,`, id, model, base) + aiTestBody[1:]
			r := aiRequest("POST", "context=__demo__&namespace=storefront", body)
			if local {
				r.Header.Del("Authorization")
			} else {
				r.Header.Set("Authorization", "Bearer "+token)
			}
			w := httptest.NewRecorder()
			a.ServeHTTP(w, r)
			if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"reply":"healthy"}` {
				t.Fatal(w.Code, w.Body)
			}
		})
	}
}

func TestAIRoutingRejectsBeforeUpstream(t *testing.T) {
	a := app(t, nil)
	a.aiClient.Transport = aiTransportFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("unexpected provider request")
		return nil, nil
	})
	for _, tt := range []struct {
		id, base, model string
		code            int
	}{
		{"made-up", "https://proxy.invalid", "model", 400},
		{"openai", "https://proxy.invalid", "model", 409},
		{"openai", "", "model", 409},
		{"gemini", "https://generativelanguage.googleapis.com/v1beta", "../../elsewhere", 400},
		{"ollama-local", "http://127.0.0.1:11434/api", "model", 400}, // no carried-over keys
		{"litellm", "http://127.0.0.1:4000/v1", "", 400},             // no alias specified
	} {
		t.Setenv("ATLAS_OLLAMA_LOCAL_BASE_URL", "")
		t.Setenv("ATLAS_LITELLM_BASE_URL", "")
		t.Setenv("ATLAS_LITELLM_MODEL", "")
		body := fmt.Sprintf(`{"provider":%q,"expectedBaseUrl":%q,"model":%q,`, tt.id, tt.base, tt.model) + aiTestBody[1:]
		r := aiRequest("POST", "context=__demo__", body)
		w := httptest.NewRecorder()
		a.ServeHTTP(w, r)
		if w.Code != tt.code {
			t.Fatal(tt, w.Code, w.Body)
		}
	}
}
