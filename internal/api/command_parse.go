package api

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"k8s.io/apimachinery/pkg/util/validation"
)

var errCommandSyntax = errors.New("Use a supported noninteractive kubectl command. Local files, plugins, shell operators and connection overrides are not supported.")

// Split words, do not evaluate them. Adjacent quoted and unquoted segments
// form one word, including empty quotes. There is no shell, expansion, glob,
// command substitution, pipe, or redirection in either the parser or runner.
func commandWords(line string) ([]string, error) {
	if len(line) > 8<<10 || !utf8.ValidString(line) {
		return nil, errCommandSyntax
	}
	var words []string
	var word strings.Builder
	var quote rune
	var started, escape bool
	for i, c := range line {
		if c != '\t' && (unicode.IsControl(c) || unicode.Is(unicode.Cf, c) || c == '\u2028' || c == '\u2029') {
			return nil, errCommandSyntax
		}
		switch {
		case escape:
			if quote == '"' && !strings.ContainsRune("\"\\`$", c) {
				word.WriteByte('\\')
			}
			word.WriteRune(c)
			escape = false
		case c == '\\' && quote != '\'':
			started, escape = true, true
		case quote != 0:
			if c == quote {
				quote = 0
			} else {
				word.WriteRune(c)
			}
		case c == '\'' || c == '"':
			started, quote = true, c
		case c == ' ' || c == '\t':
			if started {
				words = append(words, word.String())
				word.Reset()
				started = false
			}
		case strings.ContainsRune("|&;<>`", c) || c == '$' && strings.HasPrefix(line[i:], "$("):
			return nil, errCommandSyntax
		default:
			started = true
			word.WriteRune(c)
		}
	}
	if quote != 0 || escape {
		return nil, errCommandSyntax
	}
	if started {
		words = append(words, word.String())
	}
	if len(words) < 2 || len(words) > 256 || words[0] != "kubectl" {
		return nil, errCommandSyntax
	}
	return words[1:], nil
}

// Decode shorthand into an explicit long argument. Never forward a raw
// short-option group for pflag to reinterpret.
var commandShorthands = map[string]string{
	"-n": "namespace", "-A": "all-namespaces", "-o": "output", "-f": "filename",
	"-c": "container", "-l": "selector", "-L": "label-columns", "-q": "quiet", "-w": "watch",
}

// kubectl's built-in aliases. Normalize before selecting a grammar, never
// pass an unresolved alias to the executable for plugin dispatch.
var commandAliases = map[string]string{
	"create deploy": "create deployment", "create ns": "create namespace", "create sa": "create serviceaccount",
	"create cm": "create configmap", "create pdb": "create poddisruptionbudget", "create pc": "create priorityclass",
	"top po": "top pod", "top no": "top node", "set sa": "set serviceaccount",
}

func optionParts(word, path string) (name, value string, inline bool) {
	if len(word) > 2 && word[1] != '-' && word[2] != '=' && strings.ContainsRune("onlLcfpr", rune(word[1])) {
		name, _, _ := optionParts(word[:2], path)
		// Follow/previous are booleans on logs, not attached values.
		if name != "" && name != "follow" && name != "previous" {
			return name, word[2:], true
		}
	}
	key, value, inline := strings.Cut(word, "=")
	if strings.HasPrefix(key, "--") {
		return key[2:], value, inline
	}
	if key == "-f" && path == "logs" {
		return "follow", value, inline
	}
	if key == "-l" && path == "run" {
		return "labels", value, inline
	}
	if key == "-r" && path == "create deployment" {
		return "replicas", value, inline
	}
	if key == "-R" && path == "explain" {
		return "recursive", value, inline
	}
	if key == "-p" {
		if path == "logs" {
			return "previous", value, inline
		}
		return "patch", value, inline
	}
	return commandShorthands[key], value, inline
}

// Prefix/scope flags also work before the verb. Move them AFTER the matched
// built-in command path, so no user-controlled option can affect dispatch.
func commandPath(args []string) (string, []string, error) {
	path := ""
	var before []string
	for len(args) > 0 {
		if strings.HasPrefix(args[0], "-") {
			name, _, inline := optionParts(args[0], path)
			switch name {
			case "namespace", "container", "output", "all-namespaces":
				n := 1
				if !inline && name != "all-namespaces" {
					n++
				}
				if len(args) < n {
					return "", nil, errCommandSyntax
				}
				before, args = append(before, args[:n]...), args[n:]
				continue
			}
		}
		next := args[0]
		if path != "" {
			next = path + " " + next
		}
		if canonical, ok := commandAliases[next]; ok {
			next = canonical
		}
		if !commandPrefixes[next] || strings.Contains(args[0], " ") {
			break
		}
		path, args = next, args[1:]
	}
	if _, ok := commandPolicyByPath[path]; !ok {
		return "", nil, errCommandSyntax
	}
	return path, append(before, args...), nil
}

func parseCommand(r commandRequest) (commandSpec, error) {
	if strings.TrimSpace(r.Context) == "" || len(r.Context) > 1024 || strings.IndexFunc(r.Context, unicode.IsControl) != -1 ||
		r.Namespace != "" && len(validation.IsDNS1123Label(r.Namespace)) != 0 {
		return commandSpec{}, errors.New("Select a valid context and namespace.")
	}
	args, err := commandWords(r.Command)
	if err != nil {
		return commandSpec{}, err
	}
	if args[len(args)-1] == "--help" || args[len(args)-1] == "-h" {
		topic := strings.Join(args[:len(args)-1], " ")
		if canonical, ok := commandAliases[topic]; ok {
			topic = canonical
		}
		if topic == "" || commandPrefixes[topic] {
			return commandSpec{native: append(strings.Fields(topic), "--help")}, nil
		}
	}
	path, args, err := commandPath(args)
	if err != nil {
		return commandSpec{}, err
	}
	rule := commandPolicyByPath[path]
	s := commandSpec{native: strings.Fields(path), clusterWrite: rule.write, logs: path == "logs"}
	var pos, remote []string
	opts := map[string]string{}
	for len(args) > 0 {
		word := args[0]
		args = args[1:]
		if word == "--" {
			switch path {
			case "run", "exec", "create job", "create cronjob", "create deployment":
				if len(args) == 0 || args[0] == "" {
					return commandSpec{}, errCommandSyntax
				}
				remote = args
			default:
				return commandSpec{}, errCommandSyntax
			}
			break
		}
		if !strings.HasPrefix(word, "-") {
			pos = append(pos, word)
			continue
		}
		key, value, inline := optionParts(word, path)
		takesValue, allowed := rule.options[key]
		if key == "namespace" {
			takesValue, allowed = true, true
		}
		if !allowed {
			flag, _, _ := strings.Cut(word, "=")
			if displayFlag.MatchString(flag) {
				return commandSpec{}, fmt.Errorf("Option %s is not enabled for kubectl %s in the Playground. Use the selected context and namespace; for manifest input use -f -.", flag, path)
			}
			return commandSpec{}, errCommandSyntax
		}
		if !inline {
			if !takesValue {
				value = "true"
			} else {
				if len(args) == 0 {
					return commandSpec{}, errCommandSyntax
				}
				value, args = args[0], args[1:]
			}
		}
		if !takesValue && value != "true" && value != "false" || takesValue && !validCommandOption(path, key, value) {
			return commandSpec{}, errCommandSyntax
		}
		if _, seen := opts[key]; seen && !repeatableOption(key, path) {
			return commandSpec{}, errCommandSyntax
		}
		opts[key] = value
		switch key {
		case "namespace":
			if value == "" || value != r.Namespace {
				return commandSpec{}, errors.New("The namespace flag must match the selected namespace.")
			}
			continue // selected namespace is injected by argv()
		case "all-namespaces":
			s.allNamespaces = value == "true"
		case "filename":
			s.stdinManifest = true
		case "container":
			s.container = value
		}
		// Encode even values beginning with '-' unambiguously as ONE argument.
		s.native = append(s.native, "--"+key+"="+value)
	}
	if s.allNamespaces && opts["namespace"] != "" || path == "exec" && len(remote) == 0 ||
		!validCommandOperands(rule.form, path, pos, opts) {
		return commandSpec{}, errCommandSyntax
	}
	if r.Namespace == "" && !s.allNamespaces && !namespaceIndependent(path, pos) {
		return commandSpec{}, errors.New("Select a namespace, or use --all-namespaces on a command that supports it.")
	}
	s.native = append(s.native, pos...)
	if remote != nil {
		s.native = append(s.native, "--")
		s.native = append(s.native, remote...)
	}
	delete(opts, "namespace")
	switch {
	case path == "run" && opts["image"] != "" && len(opts) == 1 && remote == nil:
		s.simulatedRun = pos[0]
	case path == "get" && len(pos) <= 2 && (len(opts) == 0 || len(opts) == 1 && opts["output"] == "wide"):
		resource, known := commandResources[pos[0]]
		if known && (len(pos) == 1 || len(validation.IsDNS1123Subdomain(pos[1])) == 0) {
			s.resource, s.legacy, s.wide = resource, true, opts["output"] == "wide"
			if len(pos) == 2 {
				s.name = pos[1]
			}
		}
	case path == "logs" && len(pos) == 1 && len(validation.IsDNS1123Subdomain(pos[0])) == 0 &&
		(len(opts) == 0 || len(opts) == 1 && s.container != ""):
		s.resource, s.legacy, s.name = commandResources["pods"], true, pos[0]
	}
	return s, nil
}

func repeatableOption(key, path string) bool {
	switch key {
	case "env", "annotations", "from-literal", "label-columns", "tcp", "for", "rule", "annotation", "serviceaccount", "group", "resource", "resource-name", "verb", "non-resource-url":
		return true
	case "image":
		return path == "create deployment"
	}
	return false
}

func validCommandOption(path, key, value string) bool {
	switch key {
	case "filename":
		return value == "-"
	case "subresource":
		if path == "auth can-i" { // An attribute in a review, not an API URL.
			return len(validation.IsDNS1123Label(value)) == 0
		}
		return value == "status" || value == "scale"
	case "container":
		return len(validation.IsDNS1123Label(value)) == 0
	case "output":
		switch path {
		case "explain":
			return value == "plaintext" || value == "plaintext-openapiv2"
		case "delete":
			return value == "name"
		case "version":
			return value == "json" || value == "yaml"
		}
		switch value {
		case "json", "yaml", "kyaml", "wide", "name":
			return true
		}
		// The separate *-file formats open arbitrary host files. Never accept
		// arbitrary formats or a standalone --template value.
		format, text, inline := strings.Cut(value, "=")
		return inline && text != "" && slices.Contains([]string{"jsonpath", "jsonpath-as-json", "go-template", "custom-columns"}, format)
	default:
		return value != ""
	}
}

// Validate the shape, not a closed list of Kubernetes resources. The server
// and kubectl's REST mapper own resource discovery (including CRDs and aliases).
var operandAtom = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$`)
var displayFlag = regexp.MustCompile(`^--?[a-zA-Z][a-zA-Z-]{0,40}$`)

func resourceOperand(arg string) bool {
	for _, ref := range strings.Split(arg, ",") {
		kind, name, named := strings.Cut(ref, "/")
		if !operandAtom.MatchString(kind) || named && !operandAtom.MatchString(name) {
			return false
		}
	}
	return true
}

func validCommandOperands(form operandForm, path string, pos []string, opts map[string]string) bool {
	switch form {
	case noOperands:
		return len(pos) == 0
	case oneName, optionalName:
		return form == optionalName && len(pos) == 0 || len(pos) == 1 && len(validation.IsDNS1123Subdomain(pos[0])) == 0
	case manifestOnly:
		return len(pos) == 0 && opts["filename"] == "-"
	case resourcesOrManifest:
		if opts["filename"] != "" {
			return len(pos) == 0
		}
	case resourcesOrSelector:
		if len(pos) == 0 {
			return opts["selector"] != ""
		}
		if path == "logs" && len(pos) > 2 {
			return false
		}
	case oneResource:
		if len(pos) != 1 {
			return false
		}
	case accessReview:
		if opts["list"] == "true" {
			return len(pos) == 0
		}
		return len(pos) == 2 && (operandAtom.MatchString(pos[0]) || pos[0] == "*") &&
			(resourceOperand(pos[1]) || pos[1] == "*" || strings.HasPrefix(pos[1], "/"))
	case taintChanges:
		// Kubectl itself validates taint syntax and Node names. None of its
		// positional operands designate local files or another executable.
		return len(pos) >= 2 && (pos[0] == "node" || pos[0] == "nodes" || pos[0] == "no")
	case metadataChanges, imageChanges:
		var refs, changes int
		for _, word := range pos {
			key, value, assignment := strings.Cut(word, "=")
			if assignment || form == metadataChanges && strings.HasSuffix(key, "-") {
				if !assignment {
					key = strings.TrimSuffix(key, "-")
				}
				if form == imageChanges {
					if value == "" || key != "*" && len(validation.IsDNS1123Label(key)) > 0 {
						return false
					}
				} else if len(validation.IsQualifiedName(key)) > 0 {
					return false
				}
				changes++
			} else if changes == 0 && resourceOperand(word) {
				refs++
			} else {
				return false
			}
		}
		return refs != 0 && (changes != 0 || opts["list"] == "true" || path == "set env" && (opts["from"] != "" || opts["env"] != ""))
	}
	if len(pos) == 0 {
		return false
	}
	for _, arg := range pos {
		if !resourceOperand(arg) {
			return false
		}
	}
	return true
}

// With no selected namespace, never fall back silently to the namespace in
// kubeconfig. Unknown resources still work in a selected namespace or with -A.
func namespaceIndependent(path string, pos []string) bool {
	switch path {
	case "api-versions", "api-resources", "version", "explain", "auth whoami", "top node", "top nodes",
		"create namespace", "cordon", "uncordon", "drain", "taint", "cluster-info", "create clusterrole", "create clusterrolebinding", "create priorityclass", "certificate approve", "certificate deny":
		return true
	case "get", "describe", "delete", "label", "annotate", "patch", "wait":
		if len(pos) == 0 {
			return false
		}
		// TYPE [NAME...] only names one resource type. TYPE/NAME lists can mix
		// types, so check every explicitly supplied type, including comma lists.
		for i, arg := range pos {
			if strings.Contains(arg, "=") || i > 0 && !strings.Contains(arg, "/") {
				continue
			}
			for _, ref := range strings.Split(arg, ",") {
				resource, _, _ := strings.Cut(ref, "/")
				switch strings.ToLower(resource) {
				case "ns", "namespace", "namespaces", "no", "node", "nodes", "pv", "persistentvolume", "persistentvolumes",
					"crd", "crds", "customresourcedefinition", "customresourcedefinitions", "customresourcedefinitions.apiextensions.k8s.io",
					"clusterrole", "clusterroles", "clusterroles.rbac.authorization.k8s.io",
					"clusterrolebinding", "clusterrolebindings", "clusterrolebindings.rbac.authorization.k8s.io",
					"sc", "storageclass", "storageclasses", "storageclasses.storage.k8s.io":
				default:
					return false
				}
			}
		}
		return true
	}
	return false
}
