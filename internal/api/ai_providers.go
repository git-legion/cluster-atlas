package api

import (
	"net/http"
	"net/url"
	"os"
	"strings"
	"unicode"
)

type aiProvider struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Model       string `json:"model"`
	BaseURL     string `json:"baseUrl"`
	RequiresKey bool   `json:"requiresKey"`
	Error       string `json:"error,omitempty"`
}

func aiSetting(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// Only server configuration determines upstream destinations. Return no raw
// invalid URL: a misconfigured operator may have included credentials in it.
func aiBaseURL(raw string) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || len(raw) > 2048 || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil ||
		strings.ContainsAny(raw, "?#\\") || strings.ContainsAny(u.Path, "?#\\") || strings.IndexFunc(u.Path, unicode.IsControl) != -1 {
		return "", false
	}
	for _, s := range strings.Split(u.Path, "/") {
		if s == "." || s == ".." {
			return "", false
		}
	}
	return strings.TrimRight(u.String(), "/"), true
}

func aiProviderCatalog() []aiProvider {
	providers := []aiProvider{
		{ID: "openai", Name: "OpenAI", Model: "gpt-4.1-mini", BaseURL: "https://api.openai.com/v1", RequiresKey: true},
		{ID: "anthropic", Name: "Anthropic", Model: "claude-haiku-4-5", BaseURL: "https://api.anthropic.com/v1", RequiresKey: true},
		{ID: "gemini", Name: "Google Gemini", Model: "gemini-flash-latest", BaseURL: "https://generativelanguage.googleapis.com/v1beta", RequiresKey: true},
		{ID: "ollama-cloud", Name: "Ollama Cloud", Model: "gpt-oss:120b", BaseURL: "https://ollama.com/api", RequiresKey: true},
		{ID: "ollama-local", Name: "Local Ollama", Model: "qwen3:1.7b", BaseURL: "http://127.0.0.1:11434/api"},
		{ID: "openrouter", Name: "OpenRouter", Model: "openai/gpt-4.1-mini", BaseURL: "https://openrouter.ai/api/v1", RequiresKey: true},
		{ID: "litellm", Name: "LiteLLM", BaseURL: "http://127.0.0.1:4000/v1", RequiresKey: true},
	}
	for i := range providers {
		p := &providers[i]
		env := "ATLAS_" + strings.ToUpper(strings.ReplaceAll(p.ID, "-", "_"))
		p.Model = aiSetting(env+"_MODEL", p.Model)
		if p.ID == "ollama-local" || p.ID == "litellm" {
			var ok bool
			p.BaseURL, ok = aiBaseURL(aiSetting(env+"_BASE_URL", p.BaseURL))
			if !ok {
				p.Error = "Set " + env + "_BASE_URL to an HTTP(S) API base URL without credentials, query, or fragment."
			}
		}
	}
	return providers
}

func (*App) aiProviders(w http.ResponseWriter, _ *http.Request) {
	respond(w, http.StatusOK, map[string][]aiProvider{"providers": aiProviderCatalog()})
}

func aiModelOK(id, model string) bool {
	if model == "" || strings.TrimSpace(model) != model || len(model) > 256 || strings.IndexFunc(model, unicode.IsControl) != -1 {
		return false
	}
	return id != "gemini" || aiGeminiModelID.MatchString(model)
}

func aiCredential(p aiProvider, header http.Header) (string, bool) {
	values := header.Values("Authorization")
	if !p.RequiresKey {
		return "", len(values) == 0
	}
	if len(values) != 1 {
		return "", false
	}
	s, ok := strings.CutPrefix(values[0], "Bearer ")
	if !ok || len(s) == 0 || len(s) > 2048 || (p.ID == "openai" && (!strings.HasPrefix(s, "sk-") || len(s) <= 3)) {
		return "", false
	}
	for i := range len(s) {
		if s[i] < '!' || s[i] > '~' {
			return "", false
		}
	}
	return s, true
}
