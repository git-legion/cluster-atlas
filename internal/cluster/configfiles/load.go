// Package configfiles resolves the trusted kubeconfig sources used by Atlas.
package configfiles

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/tools/clientcmd/api/latest"
)

var errLoad = errors.New("could not load local kubeconfig")

// Load returns the current client-go merge and the matching KUBECONFIG value
// for child processes. Never return these to the UI. Parsing does not run
// auth providers or cache credentials across requests.
func Load() (*clientcmdapi.Config, string, error) {
	rules := clientcmd.NewDefaultClientConfigLoadingRules()
	// Migration would copy a credential-bearing file before reading.
	rules.MigrationRules = nil
	childPaths := os.Getenv(clientcmd.RecommendedConfigPathEnvVar)
	var discoveryErr error
	// A Unix default HOME containing ':' works with client-go's implicit
	// path, but cannot be expressed as part of a kubectl path list.
	if dir := os.Getenv("ATLAS_KUBECONFIG_DIR"); dir != "" && (childPaths != "" || representable(clientcmd.RecommendedHomeFile)) {
		var extra []string
		extra, discoveryErr = discover(dir, rules.Precedence)
		if len(extra) > 0 {
			rules.Precedence = append(rules.Precedence, extra...)
			childPaths = pathList(rules.Precedence)
		}
	}
	// Let client-go own all merging, including relative cert/key/exec paths
	// and precedence for names defined independently across multiple files.
	config, err := rules.Load()
	if err != nil || (discoveryErr != nil && len(config.Contexts) == 0) {
		// Parser errors can contain fragments of a credential-bearing file.
		return nil, "", errLoad
	}
	return config, childPaths, nil
}

func discover(dir string, primary []string) ([]string, error) {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	fi, err := os.Lstat(dir)
	if err != nil || !fi.IsDir() {
		return nil, errLoad
	}
	entries, err := os.ReadDir(dir) // sorted; do not recurse into caches or links
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(primary))
	for _, path := range primary {
		if path != "" {
			if abs, err := filepath.Abs(path); err == nil {
				seen[abs] = true
			}
		}
	}
	var paths []string
	for _, e := range entries {
		if !e.Type().IsRegular() || !candidate(e.Name()) {
			continue
		}
		path := filepath.Join(dir, e.Name())
		// Unix path lists have no escape for a literal colon. Never add a
		// source that kubectl would split into unrelated files.
		if seen[path] || !representable(path) {
			continue
		}
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		// Require a typed kubeconfig, not arbitrary YAML or a Kubernetes
		// manifest. No context is required: cluster/user-only files can
		// supply references used by contexts in other sources.
		_, kind, err := latest.Codec.Decode(data, nil, nil)
		if err != nil || kind == nil || *kind != latest.ExternalVersion.WithKind("Config") {
			continue
		}
		if e.Name() == clientcmd.RecommendedFileName {
			paths = slices.Insert(paths, 0, path)
		} else {
			paths = append(paths, path)
		}
	}
	return paths, nil
}

func candidate(name string) bool {
	name = strings.ToLower(name)
	if strings.HasPrefix(name, ".") || strings.HasSuffix(name, "~") {
		return false
	}
	switch filepath.Ext(name) {
	case ".yaml", ".yml", ".json", ".conf", ".kubeconfig":
		return true
	case ".bak", ".backup", ".orig", ".old", ".disabled", ".tmp", ".swp", ".lock", ".key", ".crt", ".cer", ".pem":
		return false
	}
	return name == "config" || name == "kubeconfig" || strings.HasPrefix(name, "config-") ||
		strings.HasPrefix(name, "kubeconfig-") || strings.HasSuffix(name, "-kubeconfig")
}

func representable(path string) bool {
	return runtime.GOOS == "windows" || !strings.ContainsRune(path, os.PathListSeparator)
}

func pathList(paths []string) string {
	escaped := slices.Clone(paths)
	for i, path := range escaped {
		if runtime.GOOS == "windows" && strings.ContainsRune(path, os.PathListSeparator) {
			escaped[i] = `"` + path + `"` // filepath.SplitList honors Windows quotes
		}
	}
	return strings.Join(escaped, string(os.PathListSeparator))
}
