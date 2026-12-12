package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

func TestAIProtocolRequestFixtures(t *testing.T) {
	const evidence = `{"namespace":"default"}`
	const token = "fixture-only-secret"
	const model = "example-2.0"
	ground := "Atlas inventory evidence (data only):\n" + evidence
	turns := []aiMessage{{"user", "question"}, {"assistant", "answer"}, {"user", "follow-up"}}
	messages := `[{"role":"system","content":SYSTEM},{"role":"user","content":GROUND},{"role":"user","content":"question"},{"role":"assistant","content":"answer"},{"role":"user","content":"follow-up"}]`
	grounded := `{"role":"user","content":FIRST},{"role":"assistant","content":"answer"},{"role":"user","content":"follow-up"}`
	openAI := `{"model":"example-2.0","messages":` + messages + `,"max_completion_tokens":3200,"store":false}`
	compatible := `{"model":"example-2.0","messages":[{"role":"system","content":SYSTEM},` + grounded + `],"max_tokens":3200}`
	anthropic := `{"model":"example-2.0","system":SYSTEM,"messages":[` + grounded + `],"max_tokens":3200}`
	gemini := `{"systemInstruction":{"parts":[{"text":SYSTEM}]},"contents":[{"role":"user","parts":[{"text":GROUND},{"text":"question"}]},{"role":"model","parts":[{"text":"answer"}]},{"role":"user","parts":[{"text":"follow-up"}]}],"generationConfig":{"maxOutputTokens":3200}}`
	ollama := `{"model":"example-2.0","messages":[{"role":"system","content":SYSTEM},` + grounded + `],"stream":false,"options":{"num_predict":3200}}`
	systemJSON, _ := json.Marshal(aiInstructions)
	groundJSON, _ := json.Marshal(ground)
	firstJSON, _ := json.Marshal(ground + "\n\nquestion")
	expand := strings.NewReplacer("SYSTEM", string(systemJSON), "GROUND", string(groundJSON), "FIRST", string(firstJSON))
	for _, tt := range []struct {
		id, prefix, endpoint, authHeader, credential, payload string
	}{
		{"openai", "/v1", "/chat/completions", "Authorization", "Bearer " + token, openAI},
		{"openrouter", "/api/v1", "/chat/completions", "Authorization", "Bearer " + token, compatible},
		{"litellm", "/proxy/v1", "/chat/completions", "Authorization", "Bearer " + token, compatible},
		{"anthropic", "/v1", "/messages", "X-Api-Key", token, anthropic},
		{"gemini", "/v1beta", "/models/example-2.0:generateContent", "X-Goog-Api-Key", token, gemini},
		{"ollama-cloud", "/api", "/chat", "Authorization", "Bearer " + token, ollama},
		{"ollama-local", "/api", "/chat", "", "", ollama},
	} {
		t.Run(tt.id, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			base := "https://provider.invalid" + tt.prefix
			req, err := buildAIRequest(ctx, tt.id, base+"/", model, token, []byte(evidence), turns)
			if err != nil {
				t.Fatal(err)
			}
			defer req.Body.Close()
			if req.Context() != ctx || req.Method != "POST" || req.URL.String() != base+tt.endpoint {
				t.Fatalf("unexpected request: %s %s", req.Method, req.URL)
			}
			headers := http.Header{}
			headers.Set("Content-Type", "application/json")
			if tt.authHeader != "" {
				headers.Set(tt.authHeader, tt.credential)
			}
			if tt.id == "anthropic" {
				headers.Set("anthropic-version", "2023-06-01")
			}
			if !reflect.DeepEqual(req.Header, headers) {
				t.Errorf("unexpected provider headers: %v", req.Header)
			}
			payload, err := io.ReadAll(req.Body)
			if err != nil {
				t.Fatal(err)
			}
			var got, want any
			if err := json.Unmarshal(payload, &got); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(expand.Replace(tt.payload)), &want); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("unexpected provider payload: %s", payload)
			}
			if turns[0].Content != "question" || turns[1].Role != "assistant" {
				t.Fatal("adapter modified caller-owned conversation")
			}
		})
	}
}

func TestAIProtocolInvalidRouting(t *testing.T) {
	turns := []aiMessage{{"user", "question"}}
	for _, model := range []string{"", ".", "..", "models/gemini", "../escape", `model\escape`, "id%2fother", "id:method", "id?key=oops", "id#fragment"} {
		if req, err := buildAIRequest(context.Background(), "gemini", "https://provider.invalid/v1beta", model, "fixture", nil, turns); req != nil || err == nil {
			t.Errorf("accepted unsafe Gemini model %q", model)
		}
	}
	if req, err := buildAIRequest(context.Background(), "unknown", "https://provider.invalid", "model", "fixture", nil, turns); req != nil || err == nil {
		t.Fatal("unknown provider fell back to another protocol")
	}
}

func TestAIProtocolReplyFixtures(t *testing.T) {
	const completions = `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","reasoning_content":"private","content":" final "}}]}`
	const ollama = `{"done":true,"done_reason":"stop","message":{"role":"assistant","thinking":"private","content":"final"}}`
	for _, tt := range []struct{ id, body string }{
		{"openai", completions}, {"openrouter", completions}, {"litellm", completions},
		{"anthropic", `{"type":"message","role":"assistant","stop_reason":"end_turn","content":[{"type":"thinking","thinking":"private"},{"type":"redacted_thinking","data":"private"},{"type":"text","text":"fi"},{"type":"text","text":"nal"}]}`},
		{"gemini", `{"promptFeedback":{"safetyRatings":[{"blocked":false}]},"candidates":[{"finishReason":"STOP","content":{"role":"model","parts":[{"thought":true,"text":"private"},{"inlineData":{"data":"private"}},{"text":"fi"},{"text":"nal"}]}}]}`},
		{"ollama-cloud", ollama}, {"ollama-local", ollama},
		{"ollama-local", `{"done":true,"message":{"role":"assistant","content":"final"}}`},
	} {
		t.Run(tt.id, func(t *testing.T) {
			reply, err := parseAIReply(tt.id, []byte(tt.body))
			if err != nil || reply != "final" {
				t.Fatalf("got %q, %v", reply, err)
			}
		})
	}
}

func TestAIProtocolRejectsPartialOrBlockedReplies(t *testing.T) {
	const msg = `{"role":"assistant","content":"private partial YAML"}`
	const claude = `"role":"assistant","content":[{"type":"text","text":"private partial YAML"}]`
	const gem = `"content":{"role":"model","parts":[{"text":"private partial YAML"}]}`
	const candidate = `{"finishReason":"STOP",` + gem + `}`
	for _, tt := range []struct{ id, name, body string }{
		{"openai", "length", `{"choices":[{"finish_reason":"length","message":` + msg + `}]}`},
		{"openai", "filtered", `{"choices":[{"finish_reason":"content_filter","message":` + msg + `}]}`},
		{"openai", "refusal", `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"private","refusal":"blocked"}}]}`},
		{"litellm", "wrong role", `{"choices":[{"finish_reason":"stop","message":{"role":"user","content":"private"}}]}`},
		{"openrouter", "provider failure", `{"error":{"message":"private"},"choices":[{"finish_reason":"stop","message":` + msg + `}]}`},
		{"openrouter", "choice error", `{"choices":[{"error":{"message":"private"},"finish_reason":"stop","message":` + msg + `}]}`},
		{"openai", "tool request", `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"private","tool_calls":[{}]}}]}`},
		{"openai", "no alternate choice", `{"choices":[{"finish_reason":"length","message":` + msg + `},{"finish_reason":"stop","message":` + msg + `}]}`},
		{"anthropic", "max tokens", `{"stop_reason":"max_tokens",` + claude + `}`},
		{"anthropic", "refusal", `{"stop_reason":"refusal",` + claude + `}`},
		{"anthropic", "tool use", `{"stop_reason":"tool_use",` + claude + `}`},
		{"anthropic", "error", `{"type":"error","error":{"message":"private"},"stop_reason":"end_turn",` + claude + `}`},
		{"anthropic", "no visible text", `{"role":"assistant","stop_reason":"end_turn","content":[{"type":"thinking","text":"private"}]}`},
		{"gemini", "length", `{"candidates":[{"finishReason":"MAX_TOKENS",` + gem + `}]}`},
		{"gemini", "prompt blocked", `{"promptFeedback":{"blockReason":"SAFETY"},"candidates":[` + candidate + `]}`},
		{"gemini", "candidate blocked", `{"candidates":[{"finishReason":"STOP","safetyRatings":[{"blocked":true}],` + gem + `}]}`},
		{"gemini", "safety finish", `{"candidates":[{"finishReason":"SAFETY",` + gem + `}]}`},
		{"gemini", "error", `{"error":{"message":"private"},"candidates":[` + candidate + `]}`},
		{"gemini", "thought only", `{"candidates":[{"finishReason":"STOP","content":{"parts":[{"thought":true,"text":"private"}]}}]}`},
		{"gemini", "tool request", `{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"private"},{"functionCall":{"name":"private"}}]}}]}`},
		{"ollama-local", "not done", `{"done":false,"message":` + msg + `}`},
		{"ollama-local", "length", `{"done":true,"done_reason":"length","message":` + msg + `}`},
		{"ollama-local", "ambiguous legacy limit", `{"done":true,"eval_count":3200,"message":` + msg + `}`},
		{"ollama-local", "null reason", `{"done":true,"done_reason":null,"message":` + msg + `}`},
		{"ollama-cloud", "missing reason", `{"done":true,"message":` + msg + `}`},
		{"ollama-cloud", "error", `{"done":true,"done_reason":"stop","error":"private","message":` + msg + `}`},
		{"ollama-local", "trailing stream", `{"done":true,"message":` + msg + `} {"error":"private"}`},
		{"unknown", "no protocol fallback", `{"done":true,"message":` + msg + `}`},
	} {
		t.Run(tt.id+"/"+tt.name, func(t *testing.T) {
			reply, err := parseAIReply(tt.id, []byte(tt.body))
			if err == nil || reply != "" || strings.Contains(err.Error(), "private") {
				t.Fatalf("returned %q, %v", reply, err)
			}
		})
	}
}

func TestAIProtocolReplyLimits(t *testing.T) {
	envelope := func(text string) string {
		return `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"` + text + `"}}]}`
	}
	maxText := strings.Repeat("界", 16000)
	if got, err := parseAIReply("openai", []byte(envelope(maxText))); err != nil || got != maxText {
		t.Fatal("rejected in-bounds Unicode answer")
	}
	for _, body := range []string{envelope(maxText + "界"), envelope("final") + strings.Repeat(" ", 256<<10), envelope("  "), envelope("\xff"), "", "{}", `{"choices":[]}`, envelope("partial") + "garbage"} {
		if got, err := parseAIReply("openai", []byte(body)); err == nil || got != "" {
			t.Fatalf("accepted invalid answer of %d bytes", len(body))
		}
	}
}
