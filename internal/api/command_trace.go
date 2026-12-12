package api

import (
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/util/validation"
)

const commandMaxTrace = 48

var (
	kubeResponse = regexp.MustCompile(`^I[0-9]{4} [0-9:.]+ +[0-9]+ round_trippers\.go:[0-9]+\] "Response" verb="(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)" url="([^"\\ ]+)" status="([^"]*)" milliseconds=([0-9]+)\s*$`)
	kubeLegacy   = regexp.MustCompile(`^I[0-9]{4} [0-9:.]+ +[0-9]+ round_trippers\.go:[0-9]+\] (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (https?://\S+) ([1-5][0-9][0-9]) [A-Za-z ]*in ([0-9]+) milliseconds\s*$`)
	httpStatusRE = regexp.MustCompile(`^([1-5][0-9][0-9])(?: |$)`)
)

// Paths are untrusted (even on the selected server). Show only discovery
// and Kubernetes object routes, not proxy tails, arbitrary server paths,
// encoded segments, Secret identities, query strings, or the server origin.
func safeCommandRoute(path string) bool {
	if len(path) > 1024 || !strings.HasPrefix(path, "/") {
		return false
	}
	parts := strings.Split(strings.TrimSuffix(path[1:], "/"), "/")
	for _, p := range parts {
		if len(validation.IsDNS1123Subdomain(p)) != 0 {
			return false
		}
		switch p {
		case "proxy", "secrets", "token", "tokenreviews":
			return false
		}
	}
	switch parts[0] {
	case "version":
		return len(parts) == 1
	case "openapi":
		return len(parts) == 2 && (parts[1] == "v2" || parts[1] == "v3") ||
			len(parts) == 4 && parts[1] == "v3" && parts[2] == "api" && parts[3] == "v1" ||
			len(parts) == 5 && parts[1] == "v3" && parts[2] == "apis" && len(validation.IsDNS1035Label(parts[4])) == 0
	case "api":
		if len(parts) == 1 {
			return true
		}
		if parts[1] != "v1" {
			return false
		}
		parts = parts[2:]
	case "apis":
		if len(parts) <= 2 {
			return true
		}
		if len(validation.IsDNS1035Label(parts[2])) != 0 {
			return false
		}
		parts = parts[3:]
	default:
		return false
	}
	if len(parts) >= 3 && parts[0] == "namespaces" {
		if len(validation.IsDNS1123Label(parts[1])) != 0 {
			return false
		}
		parts = parts[2:]
	}
	if len(parts) == 0 {
		return true // discovery for this API version
	}
	if len(validation.IsDNS1035Label(parts[0])) != 0 {
		return false
	}
	switch len(parts) {
	case 1, 2:
		return true
	case 3:
		switch parts[2] {
		case "status", "scale", "log", "exec", "attach", "eviction", "binding", "ephemeralcontainers", "finalize", "approval":
			return true
		}
	}
	return false
}

func commandTraceLine(line string, base *url.URL) (commandStep, int, bool) {
	if !strings.HasPrefix(line, "I") {
		return commandStep{}, 0, false
	}
	m := kubeResponse.FindStringSubmatch(line)
	if m == nil {
		m = kubeLegacy.FindStringSubmatch(line)
	}
	if m == nil {
		return commandStep{}, 0, false
	}
	u, err := url.Parse(m[2])
	if err != nil || !strings.EqualFold(u.Host, base.Host) || u.Scheme != base.Scheme || u.User != nil || u.Fragment != "" {
		return commandStep{}, 0, false
	}
	path, ok := strings.CutPrefix(u.EscapedPath(), strings.TrimSuffix(base.EscapedPath(), "/"))
	if !ok || !strings.HasPrefix(path, "/") {
		return commandStep{}, 0, false
	}
	if !safeCommandRoute(path) {
		path = "[other API path withheld]"
	}
	ms, err := strconv.ParseInt(m[4], 10, 64)
	if err != nil {
		return commandStep{}, 0, false
	}
	code, detail, status := 0, "No HTTP response observed.", "error"
	if match := httpStatusRE.FindStringSubmatch(m[3]); match != nil {
		code, _ = strconv.Atoi(match[1])
		detail = "HTTP " + match[1]
		if code < 400 {
			status = "ok"
		}
	}
	return commandStep{m[1] + " " + path, detail, status, &ms}, code, true
}

func appendCommandTrace(v *commandResult, raw string, base *url.URL, _ commandRequest, _ commandSpec) int {
	var r commandObservation
	for line := range strings.SplitSeq(raw, "\n") {
		if step, code, ok := commandTraceLine(line, base); ok {
			r.trace(step, code)
		}
	}
	if r.count == 0 {
		v.step("Request trace", "No recognizable Kubernetes HTTP round trips were reported by this kubectl invocation.", "info", nil)
	} else if r.count > commandMaxTrace {
		v.step("Request trace", fmt.Sprintf("Showing the last %d of %d observed requests.", commandMaxTrace, r.count), "info", nil)
	}
	for _, t := range r.steps {
		v.Steps = append(v.Steps, t.commandStep)
	}
	return r.lastStatus
}
