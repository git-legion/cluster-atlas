package configfiles

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
)

func write(t *testing.T, dir, name, data string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func contextFile(name, cluster string) string {
	return fmt.Sprintf("apiVersion: v1\nkind: Config\ncontexts: [{name: %s, context: {cluster: %s, user: identity}}]\n", name, cluster)
}

func TestMergeAndSources(t *testing.T) {
	first, second, extra := t.TempDir(), t.TempDir(), t.TempDir()
	t.Setenv("ATLAS_KUBECONFIG_DIR", extra)
	p := write(t, first, "any.explicit-name", contextFile("same", "local")+`clusters:
- name: local
  cluster: {server: "https://127.0.0.1:6443", certificate-authority: local.crt}
current-context: same
`)
	q := write(t, second, "second", contextFile("same", "wrong")+`users:
- name: identity
  user: {client-certificate: client.crt, client-key: client.key}
current-context: wrong
`)
	main := write(t, extra, "config", contextFile("remote", "cloud"))
	a := write(t, extra, "a.yaml", contextFile("remote", "wrong")+`clusters:
- name: cloud
  cluster: {server: "https://cloud.example", certificate-authority: cloud.crt}
- name: local
  cluster: {server: "https://wrong.example"}
`)
	b := write(t, extra, "b.conf", contextFile("same", "wrong"))
	c := write(t, extra, "config-team.eu", contextFile("team", "cloud"))
	d := write(t, extra, "identity.kubeconfig", `apiVersion: v1
kind: Config
users: [{name: identity, user: {username: wrong}}]
`)
	e := write(t, extra, "last.yml", contextFile("remote", "wrong"))
	missing := filepath.Join(first, "absent")
	t.Setenv("KUBECONFIG", pathList([]string{missing, p, q, p}))
	for _, file := range []struct{ name, data string }{
		{"broken.yaml", "users: [private-error-canary"},
		{"manifest.yaml", "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: ignored}"},
		{"app.yml", "contexts: [{name: unrelated, context: {cluster: oops}}]"},
		{"kuberc.json", `{"apiVersion":"kubectl.config.k8s.io/v1beta1","kind":"Preference"}`},
		{"config.bak", contextFile("backup", "cloud")},
		{"config-team.yaml.bak", contextFile("old", "cloud")},
		{"config-team.key", contextFile("key", "cloud")},
		{"README.txt", contextFile("readme", "cloud")},
		{".hidden.yaml", contextFile("hidden", "cloud")},
	} {
		write(t, extra, file.name, file.data)
	}
	sub := filepath.Join(extra, "nested")
	if err := os.Mkdir(sub, 0700); err != nil {
		t.Fatal(err)
	}
	write(t, sub, "config", contextFile("nested", "cloud"))
	config, child, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(filepath.SplitList(child), []string{missing, p, q, main, a, b, c, d, e}) {
		t.Fatal("wrong file order, duplicate source, or non-config passed to kubectl")
	}
	if len(config.Contexts) != 3 || config.Contexts["same"].Cluster != "local" ||
		config.Contexts["remote"].Cluster != "cloud" || config.Contexts["team"].Cluster != "cloud" || config.CurrentContext != "same" {
		t.Fatal("context or current-context precedence changed")
	}
	local, remote, id := config.Clusters["local"], config.Clusters["cloud"], config.AuthInfos["identity"]
	if local.Server != "https://127.0.0.1:6443" || remote.Server != "https://cloud.example" ||
		local.CertificateAuthority != filepath.Join(first, "local.crt") || remote.CertificateAuthority != filepath.Join(extra, "cloud.crt") ||
		id.ClientCertificate != filepath.Join(second, "client.crt") || id.ClientKey != filepath.Join(second, "client.key") || id.Username != "" {
		t.Fatal("cluster/user precedence or source-relative credential paths changed")
	}
	// Hot add, edit and removal; only the explicitly selected paths remain
	// strict. An invalid optional file must not take other contexts offline.
	write(t, extra, "config", "garbled: [")
	if err := os.Remove(c); err != nil {
		t.Fatal(err)
	}
	write(t, extra, "fresh-kubeconfig", contextFile("fresh", "cloud"))
	config, _, err = Load()
	if err != nil || len(config.Contexts) != 3 || config.Contexts["fresh"] == nil || config.Contexts["team"] != nil || config.Contexts["remote"].Cluster != "wrong" {
		t.Fatal("file updates were not reflected on reload")
	}
	write(t, second, "second", "users: [private-error-canary")
	if _, _, err := Load(); err == nil || strings.Contains(err.Error(), "canary") {
		t.Fatal("missing or unsafe explicit configuration error")
	}
}

func TestDefaultFileAndOptionalDirectory(t *testing.T) {
	dir := t.TempDir()
	orig := clientcmd.RecommendedHomeFile
	t.Cleanup(func() { clientcmd.RecommendedHomeFile = orig })
	clientcmd.RecommendedHomeFile = write(t, dir, "config", contextFile("default", "local"))
	t.Setenv("KUBECONFIG", "")
	t.Setenv("ATLAS_KUBECONFIG_DIR", "")
	write(t, dir, "team.yaml", contextFile("directory", "cloud"))
	config, child, err := Load()
	if err != nil || len(config.Contexts) != 1 || config.Contexts["default"] == nil || child != "" {
		t.Fatal("changing the default file selection or implicitly scanning its directory")
	}
	t.Setenv("ATLAS_KUBECONFIG_DIR", dir)
	config, child, err = Load()
	if err != nil || len(config.Contexts) != 2 || len(filepath.SplitList(child)) != 2 {
		t.Fatal("did not preserve the default file or deduplicate it against discovery")
	}
	t.Setenv("ATLAS_KUBECONFIG_DIR", filepath.Join(dir, "absent"))
	config, _, err = Load()
	if err != nil || len(config.Contexts) != 1 {
		t.Fatal("unavailable optional directory hid a healthy standard config")
	}
	t.Setenv("KUBECONFIG", filepath.Join(dir, "missing"))
	t.Setenv("ATLAS_KUBECONFIG_DIR", "")
	config, _, err = Load()
	if err != nil || len(config.Contexts) != 0 {
		t.Fatal("explicit missing file must not fall through to the default")
	}
}

func TestDiscoverySkipsLinks(t *testing.T) {
	dir, outside := t.TempDir(), t.TempDir()
	t.Setenv("KUBECONFIG", filepath.Join(dir, "absent"))
	t.Setenv("ATLAS_KUBECONFIG_DIR", dir)
	other := write(t, outside, "config", contextFile("outside", "cloud"))
	if err := os.Symlink(other, filepath.Join(dir, "linked.yaml")); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("symlinks unavailable: %v", err)
		}
		t.Fatal(err)
	}
	config, _, err := Load()
	if err != nil || len(config.Contexts) != 0 {
		t.Fatal("followed a discovered link")
	}
}

func TestPathsContainingListSeparator(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ATLAS_KUBECONFIG_DIR", dir)
	primary := write(t, dir, "primary", contextFile("primary", "cloud"))
	t.Setenv("KUBECONFIG", primary)
	extra := write(t, dir, "config-team"+string(os.PathListSeparator)+"east", contextFile("extra", "cloud"))
	config, child, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		if !slices.Equal(filepath.SplitList(child), []string{primary, extra}) || config.Contexts["extra"] == nil {
			t.Fatal("quoted Windows path was split into unrelated files")
		}
	} else if child != primary || config.Contexts["extra"] != nil {
		t.Fatal("accepted an unrepresentable Unix path")
	}
}

func TestListNeverExecutesCredentialProvider(t *testing.T) {
	if marker := os.Getenv("ATLAS_TEST_DISCOVERY_MARKER"); marker != "" {
		if err := os.WriteFile(marker, []byte("executed"), 0600); err != nil {
			t.Fatal(err)
		}
		return
	}
	dir := t.TempDir()
	marker := filepath.Join(dir, "marker")
	t.Setenv("ATLAS_KUBECONFIG_DIR", dir)
	t.Setenv("KUBECONFIG", filepath.Join(dir, "absent"))
	write(t, dir, "cluster.yaml", contextFile("offline", "cloud")+fmt.Sprintf(`clusters: [{name: cloud, cluster: {server: "https://example.invalid"}}]
users:
- name: identity
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: %q
      args: ["-test.run=^TestListNeverExecutesCredentialProvider$"]
      env: [{name: ATLAS_TEST_DISCOVERY_MARKER, value: %q}]
      interactiveMode: Never
`, os.Args[0], marker))
	config, _, err := Load()
	if err != nil || config.Contexts["offline"] == nil {
		t.Fatal("could not list the offline context")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("listing contexts ran an exec credential provider")
	}
}
