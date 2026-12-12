package api

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	klogLine             = regexp.MustCompile(`^[IWEF][0-9]{4}\s+[0-9:.]+\s+[0-9]+\s+`)
	sensitiveCommandText = regexp.MustCompile(`(?i)([a-z][a-z0-9+.-]*://|bearer\b|basic\s+[a-z0-9+/=]+|authorization\b|(?:passw(?:or)?d|passwd|secret|token|credential|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?key|cookie|signature|kubeconfig)["'\s:=]|[?&][a-z0-9_.%-]+=|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.|[a-z0-9+/=_-]{80,})`)
	privateDataKey       = regexp.MustCompile(`(?i)^\s*["']?(?:data|stringData|client-certificate-data|client-key-data|certificate-authority-data|\.dockerconfigjson)["']?\s*:`)
	manifestSecretKind   = regexp.MustCompile(`(?im)(?:^|[{,\s])["']?kind["']?\s*:\s*["']?secret(?:list)?(?:["',}\s]|$)`)
	sensitiveEnvName     = regexp.MustCompile(`(?i)["']?name["']?\s*:\s*["']?[a-z0-9._-]*(?:password|passwd|secret|token|credential|api[-_]?key|private[-_]?key)["']?\s*,?\s*$`)
	serverError          = regexp.MustCompile(`^Error from server \((AlreadyExists|NotFound|Forbidden|Unauthorized|Invalid|BadRequest|Conflict|Expired|Gone|Timeout|ServerTimeout|TooManyRequests|ServiceUnavailable|InternalError|MethodNotAllowed|NotAcceptable|RequestEntityTooLarge|UnsupportedMediaType|Unknown)\):\s*(.*)$`)
	resourceError        = regexp.MustCompile(`^[a-z][a-z0-9.-]{0,252} "[a-z0-9][a-z0-9.-]{0,252}" (?:already exists|not found|is invalid|is forbidden)$`)
	cliError             = regexp.MustCompile(`(?i)^error: (?:exactly one (?:name|argument) is required(?:, got [0-9]+)?|(?:a resource|a resource and a resource name|a pod name|a container name) (?:is|must be) (?:required|specified)(?: for this command)?|no objects passed to [a-z]+|timed out waiting for (?:the |any )?condition(?: on [a-z0-9./-]+)?|unable to find container named "[a-z0-9.-]+"|the server doesn't have a resource type "[a-z0-9.-]+"|at least one [a-z ]+ (?:is required|must be specified))\.?$`)
	noResources          = regexp.MustCompile(`^No resources found(?: in [a-z0-9-]+ namespace)?\.$`)
)

// A projection such as "get secret/s -o jsonpath=..." can print only an
// opaque value, with no recognizable key or other line-level marker.
// Suppress the value at the command boundary in that case. Ordinary
// metadata tables and mutation acknowledgements still carry useful output.
func commandSecretOutput(spec commandSpec, stdin string) bool {
	if len(spec.native) == 0 {
		return false
	}
	if spec.native[0] == "create" && len(spec.native) > 1 && spec.native[1] == "token" {
		return true
	}
	projecting := false
	target := false
	firstOperand := true
	for _, arg := range spec.native[1:] {
		if arg == "--" {
			break
		}
		if value, ok := strings.CutPrefix(arg, "--output="); ok {
			projecting = value != "name" && value != "wide"
		}
		if strings.HasPrefix(arg, "-") {
			continue
		}
		for part := range strings.SplitSeq(arg, ",") {
			resource, _, qualified := strings.Cut(part, "/")
			resource, _, _ = strings.Cut(resource, ".")
			if (firstOperand || qualified) && (strings.EqualFold(resource, "secret") || strings.EqualFold(resource, "secrets")) {
				target = true
			}
		}
		firstOperand = false
	}
	return projecting && (target || spec.stdinManifest && manifestSecretKind.MatchString(stdin))
}

// stderr mixes CLI results with klog, HTTP diagnostics, credential helper
// stderr, arbitrary admission messages, and sometimes entire manifests.
// Only recognize user-facing kubectl diagnostics; never relay arbitrary
// stderr just because it has no familiar credential marker.
func commandStderr(line string) (string, bool) {
	if m := serverError.FindStringSubmatch(line); m != nil {
		if resourceError.MatchString(m[2]) && !strings.HasPrefix(m[2], "secrets ") {
			return line, true
		}
		return "Error from server (" + m[1] + "): diagnostic details withheld.", true
	}
	if cliError.MatchString(line) || noResources.MatchString(line) {
		return line, true
	}
	if strings.HasPrefix(line, "error:") || strings.HasPrefix(line, "Error from server") {
		return "kubectl reported an error (diagnostic details withheld).", true
	}
	return "", false
}

type commandRedactor struct {
	pem          bool
	continuation bool
	block        bool
	indent       int
	jsonBlock    bool
}

func (r *commandRedactor) line(line string) string {
	const hidden = "[Sensitive output withheld]"
	trim := strings.TrimSpace(line)
	indent := len(line) - len(strings.TrimLeft(line, " \t"))
	if strings.Contains(line, "-----BEGIN ") {
		r.pem = true
	}
	if r.pem || strings.Contains(line, "-----END ") {
		if strings.Contains(line, "-----END ") {
			r.pem = false
		}
		return hidden
	}
	if r.block {
		if trim == "" || indent > r.indent || r.jsonBlock && strings.HasPrefix(trim, "}") {
			if indent <= r.indent && strings.HasPrefix(trim, "}") {
				r.block = false
			}
			return hidden
		}
		r.block = false
	}
	if privateDataKey.MatchString(line) {
		r.jsonBlock = strings.HasSuffix(trim, "{")
		r.block = r.jsonBlock || strings.HasSuffix(trim, ":") || strings.HasSuffix(trim, "|") || strings.HasSuffix(trim, ">")
		r.indent = indent
		return hidden
	}
	if trim == "" && r.continuation {
		return ""
	}
	control := !utf8.ValidString(line) || strings.IndexFunc(line, func(c rune) bool {
		return c != '\t' && (unicode.IsControl(c) || unicode.Is(unicode.Cf, c))
	}) != -1
	sensitive := sensitiveCommandText.MatchString(line)
	hide := r.continuation || sensitive || control || klogLine.MatchString(trim)
	lower := strings.ToLower(trim)
	r.continuation = sensitiveEnvName.MatchString(line) || sensitive && (strings.HasSuffix(lower, "bearer") || strings.HasSuffix(lower, "basic") ||
		strings.HasSuffix(lower, ":") || strings.HasSuffix(lower, "="))
	if sensitive && (strings.HasSuffix(lower, "|") || strings.HasSuffix(lower, ">")) {
		r.block, r.jsonBlock, r.indent = true, false, indent
	}
	if hide {
		return hidden
	}
	return line
}

func commandText(raw string) string {
	var r commandRedactor
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	for i := range lines {
		lines[i] = r.line(lines[i])
	}
	return strings.Join(lines, "\n")
}
