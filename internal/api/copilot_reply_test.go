package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestExplicitPodDeleteRequiresUnambiguousImperative(t *testing.T) {
	for _, s := range []string{
		"delete a pod named nginx-pod from default name sapce",
		"Delete the Pod nginx-pod in the default namespace.",
		"please remove pod/nginx-pod in namespace default",
	} {
		raw, _ := explicitPodDelete(s, key{"test", ""})
		var p map[string]string
		if json.Unmarshal(raw, &p) != nil || len(p) != 5 || p["operation"] != "delete" || p["name"] != "nginx-pod" || p["namespace"] != "default" {
			t.Errorf("incorrect target for %q: %s", s, raw)
		}
	}
	for _, s := range []string{"do not delete pod foo", "how do I delete pod x?", "delete pod foo in namespace default then delete pod bar", "delete pod foo", "delete pods --all", "delete pod/*", "delete pod x --dry-run=server"} {
		if raw, _ := explicitPodDelete(s, key{"test", ""}); raw != nil {
			t.Errorf("ambiguous request matched: %q", s)
		}
	}
}

func TestCopilotReadsOnlyCompleteFinalProposal(t *testing.T) {
	open := "```atlas-action\n"
	raw := `{"operation":"delete","apiVersion":"v1","kind":"Pod","name":"x","namespace":"default"}`
	block := open + raw + "\n```"
	for _, s := range []string{"```sh\nkubectl delete pod x\n```", "A quoted example:\n````md\n" + block + "\n````", "Indented example:\n    " + open + "    {}\n    ```"} {
		text, proposal, err := splitCopilotReply(s, true)
		if text != s || proposal != nil || err != "" {
			t.Fatal("example or shell command treated as action")
		}
	}
	for _, s := range []string{open + raw, block + "\nActually, do not delete it.", block + "\n" + block} {
		_, proposal, err := splitCopilotReply(s, true)
		if proposal != nil || err == "" {
			t.Fatal("ambiguous/incomplete proposal accepted")
		}
	}
	text, proposal, err := splitCopilotReply("Manual options.\r\n\r\n"+strings.ReplaceAll(block, "\n", "\r\n"), false)
	if text != "Manual options." || string(proposal) != raw || err != "" {
		t.Fatal(text, string(proposal), err)
	}
}

func TestCopilotPlainProviderFormats(t *testing.T) {
	raw := `{"operation":"patch","kind":"Deployment","apiVersion":"apps/v1","name":"web","namespace":"default","patch":{"spec":{"replicas":3}}}`
	wrapped := `{"atlas-action":` + raw + `}`
	for _, s := range []string{raw, wrapped, "Review this change.\n```json\n" + wrapped + "\n```"} {
		text, p, problem := splitCopilotReply(s, true)
		if text == "" || strings.Contains(text, `"atlas-action"`) || string(p) != raw || problem != "" {
			t.Fatal("local provider proposal not recognized")
		}
		if _, p, _ := splitCopilotReply(s, false); p != nil {
			t.Fatal("unexpected action in advisory response")
		}
	}
	for _, s := range []string{`{"kind":"Deployment","apiVersion":"apps/v1"}`, `{"atlas-action":` + raw + `,"second":{}}`, `{"atlas-action":` + raw + `,"atlas-action":` + raw + `}`} {
		if _, p, _ := splitCopilotReply(s, true); p != nil {
			t.Fatal("ambiguous response accepted")
		}
	}
}

func TestChatPreparesCreateAndPatchWithoutExecuting(t *testing.T) {
	for _, tt := range []struct{ op, target, proposal string }{
		{"create", "new-settings", `{"operation":"create","apiVersion":"v1","kind":"ConfigMap","name":"new-settings","namespace":"storefront","object":{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"new-settings"},"data":{"setting":"on"}}}`},
		{"patch", "catalog", `{"operation":"patch","apiVersion":"apps/v1","kind":"Deployment","name":"catalog","namespace":"storefront","patch":{"spec":{"replicas":3}}}`},
	} {
		t.Run(tt.op, func(t *testing.T) {
			a := app(t, nil)
			reply := "Inspect the target and review the command.\n\n```atlas-action\n" + tt.proposal + "\n```"
			upstream, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"finish_reason": "stop", "message": aiMessage{"assistant", reply}}}})
			a.aiClient.Transport = aiTransportFunc(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(upstream)))}, nil
			})
			w := httptest.NewRecorder()
			a.ServeHTTP(w, aiRequest("POST", "context=__demo__&namespace=storefront", `{"messages":[{"role":"user","content":"Please `+tt.op+` the named resource."}]}`))
			var b struct {
				Reply  string
				Action struct{ ID, Operation, Name, PayloadText string }
			}
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &b) != nil || b.Reply != "Inspect the target and review the command." ||
				b.Action.Operation != tt.op || b.Action.Name != tt.target || b.Action.ID == "" || !json.Valid([]byte(b.Action.PayloadText)) {
				t.Fatal(w.Code, w.Body)
			}
			first := click(a, b.Action.ID, Demo, "storefront")
			if first.Code != 200 || !strings.Contains(first.Body.String(), "Demo simulation: would "+tt.op) || click(a, b.Action.ID, Demo, "storefront").Code != 410 {
				t.Fatal("reviewed proposal was not single use", first.Code, first.Body)
			}
		})
	}
}

func TestChatNamedDeletePreparationAndFailure(t *testing.T) {
	a := app(t, nil)
	a.aiClient.Transport = aiTransportFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("unambiguous Pod deletion should not depend on remote inference")
		return nil, nil
	})
	body := `{"messages":[{"role":"user","content":"delete a pod named catalog-69d7dc8b7b-8nt2f from storefront namespace"}]}`
	for _, selection := range []string{"", "kube-system"} {
		w := httptest.NewRecorder()
		a.ServeHTTP(w, aiRequest("POST", "context=__demo__&namespace="+selection, body))
		var b struct {
			Action      *copilotActionPlan
			ActionError string
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &b) != nil {
			t.Fatal(w.Code, w.Body)
		}
		if selection == "" {
			if b.Action == nil || b.Action.Resource != "pods" || b.Action.Namespace != "storefront" || b.Action.Operation != "delete" || !b.Action.Demo {
				t.Fatal(w.Body)
			}
		} else if b.Action != nil || b.ActionError == "" {
			t.Fatal("cross-namespace plan prepared")
		}
	}
}

func TestMutationIntentRejectsDifferentOperation(t *testing.T) {
	a := app(t, nil)
	const proposal = `{"operation":"create","apiVersion":"v1","kind":"ConfigMap","name":"wrong-op","namespace":"default","object":{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"wrong-op"}}}`
	upstream, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"finish_reason": "stop", "message": aiMessage{"assistant", "```atlas-action\n" + proposal + "\n```"}}}})
	a.aiClient.Transport = aiTransportFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(upstream)))}, nil
	})
	w := httptest.NewRecorder()
	a.ServeHTTP(w, aiRequest("POST", "context=__demo__", `{"messages":[{"role":"user","content":"Scale the Deployment to 3 replicas."}]}`))
	if w.Code != 200 || !strings.Contains(w.Body.String(), "did not match") || len(a.actions) != 0 {
		t.Fatal(w.Code, w.Body)
	}
}

func TestLocalModelHasTypedPatchOrClarification(t *testing.T) {
	for _, s := range []string{"Scale Deployment web to 3 replicas.", "Explain this Deployment."} {
		req, err := buildAIRequest(t.Context(), "ollama-local", "http://localhost:11434/api", "test", "", []byte("{}"), []aiMessage{{"user", s}})
		if err != nil {
			t.Fatal(err)
		}
		var payload struct{ Format json.RawMessage }
		if json.NewDecoder(req.Body).Decode(&payload) != nil {
			t.Fatal("missing request body")
		}
		if s[0] == 'S' {
			shape := string(payload.Format)
			if !strings.Contains(shape, `"enum":["patch"]`) || !strings.Contains(shape, `"replicas"`) || !strings.Contains(shape, `"null"`) {
				t.Fatal(shape)
			}
		} else if payload.Format != nil {
			t.Fatal("ordinary answers should not be constrained")
		}
	}
	envelope := `{"reply":"Review the replica count.","proposal":{"operation":"patch","kind":"Deployment"}}`
	text, raw, problem := splitCopilotReply(envelope, true)
	if text != "Review the replica count." || string(raw) != `{"operation":"patch","kind":"Deployment"}` || problem != "" {
		t.Fatal(text, string(raw), problem)
	}
	text, raw, problem = splitCopilotReply(`{"reply":"Which namespace?","proposal":null}`, true)
	if text != "Which namespace?" || raw != nil || problem != "" {
		t.Fatal("clarification treated as a change")
	}
}
