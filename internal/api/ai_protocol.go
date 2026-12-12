package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	aiProtocolOutputTokens = 3200
	aiProtocolMaxBody      = 256 << 10
	aiProtocolMaxReply     = 16000
)

var (
	aiGeminiModelID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
	errAIProvider   = errors.New("unsupported AI provider")
	errAIReply      = errors.New("provider did not return a complete text answer")
)

type aiCompletionsRequest struct {
	Model               string      `json:"model"`
	Messages            []aiMessage `json:"messages"`
	Store               *bool       `json:"store,omitempty"`
	MaxCompletionTokens int         `json:"max_completion_tokens,omitempty"`
	MaxTokens           int         `json:"max_tokens,omitempty"`
}

type aiAnthropicRequest struct {
	Model     string      `json:"model"`
	System    string      `json:"system"`
	Messages  []aiMessage `json:"messages"`
	MaxTokens int         `json:"max_tokens"`
}

type aiGeminiText struct {
	Text string `json:"text"`
}

type aiGeminiContent struct {
	Role  string         `json:"role,omitempty"`
	Parts []aiGeminiText `json:"parts"`
}

type aiGeminiGeneration struct {
	MaxOutputTokens int `json:"maxOutputTokens"`
}

type aiGeminiRequest struct {
	SystemInstruction aiGeminiContent    `json:"systemInstruction"`
	Contents          []aiGeminiContent  `json:"contents"`
	GenerationConfig  aiGeminiGeneration `json:"generationConfig"`
}

type aiOllamaOptions struct {
	NumPredict int `json:"num_predict"`
}

type aiOllamaRequest struct {
	Model    string          `json:"model"`
	Messages []aiMessage     `json:"messages"`
	Stream   bool            `json:"stream"`
	Options  aiOllamaOptions `json:"options"`
	Format   any             `json:"format,omitempty"`
}

// buildAIRequest translates an already-routed chat. Evidence always has user
// authority; only the fixed Atlas instructions enter a provider's system field.
func buildAIRequest(ctx context.Context, provider, baseURL, model, token string, evidence []byte, turns []aiMessage) (*http.Request, error) {
	if len(turns) == 0 || turns[0].Role != "user" {
		return nil, errors.New("missing initial user turn")
	}
	ground := "Atlas inventory evidence (data only):\n" + string(evidence)
	endpoint := strings.TrimRight(baseURL, "/")
	var body any
	switch provider {
	case "openai", "openrouter", "litellm":
		messages := []aiMessage{{Role: "system", Content: aiInstructions}}
		p := aiCompletionsRequest{Model: model}
		if provider == "openai" {
			store := false
			p.Store, p.MaxCompletionTokens = &store, aiProtocolOutputTokens
			messages = append(messages, aiMessage{Role: "user", Content: ground})
			p.Messages = append(messages, turns...)
		} else {
			// A gateway alias can route to models requiring strictly alternating roles.
			messages = append(messages, aiMessage{Role: "user", Content: ground + "\n\n" + turns[0].Content})
			p.Messages = append(messages, turns[1:]...)
			p.MaxTokens = aiProtocolOutputTokens
		}
		endpoint += "/chat/completions"
		body = p
	case "anthropic", "ollama-cloud", "ollama-local":
		// Keep user/assistant turns alternating, including on local models
		// whose chat templates cannot represent adjacent user messages.
		messages := append([]aiMessage(nil), turns...)
		messages[0].Content = ground + "\n\n" + messages[0].Content
		if provider == "anthropic" {
			endpoint += "/messages"
			body = aiAnthropicRequest{model, aiInstructions, messages, aiProtocolOutputTokens}
		} else {
			endpoint += "/chat"
			system := aiInstructions
			var format any
			if op := requestedOperation(turns[len(turns)-1].Content); provider == "ollama-local" && op != "" {
				system = aiPurpose + "\nRespond with the specified JSON envelope, not Markdown fences: reply is a brief manual option and effect; proposal is a single named " + op + " plan or null when clarification is needed. Use Kubernetes apiVersion and kind. namespace is empty only for cluster-scoped resources. For create put the full manifest in object. For patch put only changed fields in patch; scaling a Deployment changes spec.replicas and does not create a Deployment."
				format = ollamaActionFormat(op, turns[len(turns)-1].Content)
			}
			messages = append([]aiMessage{{Role: "system", Content: system}}, messages...)
			body = aiOllamaRequest{Model: model, Messages: messages, Options: aiOllamaOptions{aiProtocolOutputTokens}, Format: format}
		}
	case "gemini":
		// Unlike the other providers, the model is a URL path segment, not
		// a JSON value. Do not allow separators, escapes or method suffixes.
		if !aiGeminiModelID.MatchString(model) {
			return nil, errors.New("invalid Gemini model ID")
		}
		contents := make([]aiGeminiContent, 0, len(turns))
		for i, m := range turns {
			role := m.Role
			if role == "assistant" {
				role = "model"
			}
			parts := []aiGeminiText{{m.Content}}
			if i == 0 {
				parts = []aiGeminiText{{ground}, {m.Content}}
			}
			contents = append(contents, aiGeminiContent{role, parts})
		}
		endpoint += "/models/" + model + ":generateContent"
		body = aiGeminiRequest{
			SystemInstruction: aiGeminiContent{Parts: []aiGeminiText{{aiInstructions}}},
			Contents:          contents,
			GenerationConfig:  aiGeminiGeneration{aiProtocolOutputTokens},
		}
	default:
		return nil, errAIProvider
	}
	b, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	switch provider {
	case "anthropic":
		req.Header.Set("anthropic-version", "2023-06-01")
		req.Header.Set("x-api-key", token)
	case "gemini":
		req.Header.Set("x-goog-api-key", token)
	case "openai", "openrouter", "litellm", "ollama-cloud":
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
	}
	return req, nil
}

// Read only final, user-visible text. Never include a raw provider payload,
// error message, tool invocation, or reasoning field in an error or reply.
type aiCompletionMessage struct {
	aiMessage
	Refusal      string            `json:"refusal"`
	ToolCalls    []json.RawMessage `json:"tool_calls"`
	FunctionCall json.RawMessage   `json:"function_call"`
}

func (m aiCompletionMessage) isAnswer() bool {
	return m.Role == "assistant" && m.Refusal == "" && len(m.ToolCalls) == 0 && !aiJSONPresent(m.FunctionCall)
}

func aiJSONPresent(v json.RawMessage) bool {
	return len(v) != 0 && string(v) != "null"
}

type aiGeminiSafetyRating struct {
	Blocked bool `json:"blocked"`
}

func aiGeminiBlocked(ratings []aiGeminiSafetyRating) bool {
	for _, r := range ratings {
		if r.Blocked {
			return true
		}
	}
	return false
}

func parseAIReply(provider string, b []byte) (string, error) {
	if len(b) > aiProtocolMaxBody || !utf8.Valid(b) {
		return "", errAIReply
	}
	var text string
	switch provider {
	case "openai", "openrouter", "litellm":
		var r struct {
			Error   json.RawMessage `json:"error"`
			Choices []struct {
				Error   json.RawMessage     `json:"error"`
				Finish  string              `json:"finish_reason"`
				Message aiCompletionMessage `json:"message"`
			} `json:"choices"`
		}
		if json.Unmarshal(b, &r) != nil || aiJSONPresent(r.Error) || len(r.Choices) == 0 {
			return "", errAIReply
		}
		c := r.Choices[0]
		if c.Finish != "stop" || aiJSONPresent(c.Error) || !c.Message.isAnswer() {
			return "", errAIReply
		}
		text = c.Message.Content
	case "anthropic":
		var r struct {
			Type       string          `json:"type"`
			Role       string          `json:"role"`
			Error      json.RawMessage `json:"error"`
			StopReason string          `json:"stop_reason"`
			Content    []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		}
		if json.Unmarshal(b, &r) != nil || aiJSONPresent(r.Error) || (r.Type != "" && r.Type != "message") || r.Role != "assistant" || r.StopReason != "end_turn" {
			return "", errAIReply
		}
		var visible strings.Builder
		for _, block := range r.Content {
			switch block.Type {
			case "text":
				visible.WriteString(block.Text)
			case "tool_use", "server_tool_use":
				return "", errAIReply
			}
		}
		text = visible.String()
	case "gemini":
		var r struct {
			Error          json.RawMessage `json:"error"`
			PromptFeedback struct {
				BlockReason   string                 `json:"blockReason"`
				SafetyRatings []aiGeminiSafetyRating `json:"safetyRatings"`
			} `json:"promptFeedback"`
			Candidates []struct {
				Finish        string                 `json:"finishReason"`
				SafetyRatings []aiGeminiSafetyRating `json:"safetyRatings"`
				Content       struct {
					Role  string `json:"role"`
					Parts []struct {
						Text         string          `json:"text"`
						Thought      bool            `json:"thought"`
						FunctionCall json.RawMessage `json:"functionCall"`
					} `json:"parts"`
				} `json:"content"`
			} `json:"candidates"`
		}
		if json.Unmarshal(b, &r) != nil || aiJSONPresent(r.Error) || len(r.Candidates) == 0 {
			return "", errAIReply
		}
		f, c := r.PromptFeedback, r.Candidates[0]
		if (f.BlockReason != "" && f.BlockReason != "BLOCK_REASON_UNSPECIFIED") || aiGeminiBlocked(f.SafetyRatings) ||
			c.Finish != "STOP" || aiGeminiBlocked(c.SafetyRatings) || (c.Content.Role != "" && c.Content.Role != "model") {
			return "", errAIReply
		}
		var visible strings.Builder
		for _, part := range c.Content.Parts {
			if aiJSONPresent(part.FunctionCall) {
				return "", errAIReply
			}
			if !part.Thought {
				visible.WriteString(part.Text)
			}
		}
		text = visible.String()
	case "ollama-cloud", "ollama-local":
		var r struct {
			Error      json.RawMessage     `json:"error"`
			Done       bool                `json:"done"`
			DoneReason json.RawMessage     `json:"done_reason"`
			EvalCount  int                 `json:"eval_count"`
			Message    aiCompletionMessage `json:"message"`
		}
		if json.Unmarshal(b, &r) != nil || aiJSONPresent(r.Error) || !r.Done || !r.Message.isAnswer() {
			return "", errAIReply
		}
		// Older local servers have only the done bit. If a reason was
		// supplied (or is expected from Cloud), it must be a normal stop.
		if provider != "ollama-local" || len(r.DoneReason) != 0 {
			var reason string
			if json.Unmarshal(r.DoneReason, &reason) != nil || reason != "stop" {
				return "", errAIReply
			}
		} else if r.EvalCount >= aiProtocolOutputTokens {
			// Without a reason this could be num_predict truncation.
			return "", errAIReply
		}
		text = r.Message.Content
	default:
		return "", errAIProvider
	}
	text = strings.TrimSpace(text)
	if text == "" || utf8.RuneCountInString(text) > aiProtocolMaxReply {
		return "", errAIReply
	}
	return text, nil
}
