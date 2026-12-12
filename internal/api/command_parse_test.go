package api

import (
	"slices"
	"strings"
	"testing"
)

func TestNativeCommandArgv(t *testing.T) {
	tests := []struct {
		cmd  string
		want []string
	}{
		{`kubectl -n shop get widgets.example.io -o json`, []string{"get", "--output=json", "widgets.example.io"}},
		{`kubectl get pod/p -o jsonpath='{.metadata.name}{"\n"}'`, []string{"get", `--output=jsonpath={.metadata.name}{"\n"}`, "pod/p"}},
		{`kubectl get pods,services -l 'tier in (api,web)' -o yaml`, []string{"get", "--selector=tier in (api,web)", "--output=yaml", "pods,services"}},
		{`kubectl patch deployment/web -p '{"spec":{"replicas":2}}' --type merge`, []string{"patch", `--patch={"spec":{"replicas":2}}`, "--type=merge", "deployment/web"}},
		{`kubectl annotate pod/p note='a | b; $(id) > f' empty=""`, []string{"annotate", "pod/p", "note=a | b; $(id) > f", "empty="}},
		{`kubectl run nginx-pod --image=nginx`, []string{"run", "--image=nginx", "nginx-pod"}},
		{`kubectl -n shop create deployment web --image nginx --replicas=3`, []string{"create", "deployment", "--image=nginx", "--replicas=3", "web"}},
		{`kubectl create configmap settings --from-literal 'answer=hello world' --from-literal x=y`, []string{"create", "configmap", "--from-literal=answer=hello world", "--from-literal=x=y", "settings"}},
		{`kubectl exec deploy/web -c app -- echo '' "two words" -n other --kubeconfig=/data/cfg`, []string{"exec", "--container=app", "deploy/web", "--", "echo", "", "two words", "-n", "other", "--kubeconfig=/data/cfg"}},
		{`kubectl run p --image=unit --command -- /bin/test --server=remote -it 'some | text'`, []string{"run", "--image=unit", "--command=true", "p", "--", "/bin/test", "--server=remote", "-it", "some | text"}},
		{`kubectl create deployment test --image=app -- mytool --as remote`, []string{"create", "deployment", "--image=app", "test", "--", "mytool", "--as", "remote"}},
		{`kubectl -o wide get po`, []string{"get", "pods", "--output=wide"}},
		{`kubectl -nshop get po -lapp=frontend -ojson`, []string{"get", "--selector=app=frontend", "--output=json", "po"}},
		{`kubectl -c api logs p`, []string{"logs", "p", "--tail=200", "--limit-bytes=65536", "--container=api"}},
		{`kubectl get deployments.apps --selector "--server=remote"`, []string{"get", "--selector=--server=remote", "deployments.apps"}},
	}
	for _, tt := range tests {
		t.Run(tt.cmd, func(t *testing.T) {
			r := commandRequest{"trusted context", "shop", tt.cmd}
			s, err := parseCommand(r)
			if err != nil {
				t.Fatal(err)
			}
			want := append([]string{"--context=trusted context", "--request-timeout=8s", "--v=6", "--namespace=shop"}, tt.want...)
			if got := s.argv(r); !slices.Equal(got, want) {
				t.Fatalf("got %#v, want %#v", got, want)
			}
		})
	}
}

func TestNativeCommandCoverage(t *testing.T) {
	for _, tt := range []struct {
		write bool
		cmds  []string
	}{
		{false, []string{
			"get secret example -o yaml", "get widgets.v1.example.org -o custom-columns=NAME:.metadata.name",
			"get services -w", "logs deploy/web --previous --tail 10", "logs pod/p -f", "describe widgets.example.io w",
			"rollout status deploy/web --timeout=10s", "rollout history deploy/web", "explain deployment.spec.template",
			"top pods --containers", "top node", "auth can-i get pods --subresource log", "auth can-i get /metrics",
			"auth can-i --list", "wait --for=condition=Ready pod/p --timeout=15s", "version -o json", "api-resources --namespaced=false",
		}},
		{true, []string{
			"delete widgets.example.org/widget --wait=false", "scale deploy/web --replicas 4", "label pod/p team=infra --overwrite",
			"annotate deployment/web example.org/old-", "rollout restart deployment/web", "rollout undo deployment/web --to-revision=2",
			"set image deploy/web web=registry.example/team/web:v2", "patch pod/p --type=json --patch='[]'",
			"create namespace staging", "create job bootstrap --from=cronjob/init", "set resources deploy/web --limits cpu=1",
			"create secret generic name --from-literal=user=example",
		}},
	} {
		for _, cmd := range tt.cmds {
			s, err := parseCommand(commandRequest{"test", "shop", "kubectl " + cmd})
			if err != nil || s.clusterWrite != tt.write {
				t.Errorf("%s: write=%v, err=%v", cmd, s.clusterWrite, err)
			}
		}
	}
	for _, verb := range []string{"apply", "create", "replace", "delete"} {
		r := commandRequest{"test", "shop", "kubectl " + verb + " -f -"}
		s, err := parseCommand(r)
		if err != nil || !s.clusterWrite || !s.stdinManifest || !slices.Contains(s.argv(r), "--filename=-") {
			t.Errorf("%s: stdin manifest not preserved: %#v %v", verb, s, err)
		}
	}
	for _, ns := range []string{"shop", ""} {
		r := commandRequest{"test", ns, "kubectl -A get widgets.example.org"}
		s, err := parseCommand(r)
		if err != nil || !s.allNamespaces || slices.Contains(s.argv(r), "--namespace="+ns) || !slices.Contains(s.argv(r), "--all-namespaces=true") {
			t.Errorf("namespace %q: %#v %v", ns, s, err)
		}
	}
}

func TestNativeCommandBoundary(t *testing.T) {
	for _, cmd := range []string{
		"plugin list", "foobar --option", "create foobar x", "create secret mystery x", "rollout foobar x", "set foobar x",
		"kustomize .", "diff -f -", "edit pod/p", "port-forward p 80:80", "proxy", "cp pod:/path local", "config view",
		"apply -k ./overlays", "apply --filename=.\\file", "delete -f https://example.invalid/a", "create -f -,-",
		"replace --raw=/api", "patch pod/p --patch-file secrets.json", "create --edit -f -",
		"create configmap a --from-file=foo", "create configmap a --from-env-file=.env", "create secret tls x --key local",
		"get pods -o jsonpath-file=cfg", "get pods -o custom-columns-file=cfg", "get pods -o go-template-file=cfg",
		"get pods --template=cfg", "get pods -o templatefile=cfg", "get pods --raw=/api", "get pods --subresource proxy",
		"exec -it pod/p -- sh", "exec pod/p --stdin -- cat", "exec pod/p --tty -- echo", "exec pod/p cat",
		"run x --image=foo --attach", "logs p -fin", "get pods -Asoops", "get pods -ojsonpath-file=cfg", "get pods -nother",
		"get pods -As=https://elsewhere", "get pods -Av=9", "get pods --context=other", "get pods --cluster=other",
		"get pods --user=other", "auth can-i list pods --as=other", "get pods --as-group group", "get pods --as-uid=1",
		"get pods --profile-output ./out", "get pods --certificate-authority ./ca", "get pods --client-key ./key",
		"get pods --client-certificate ./cert", "get pods --tls-server-name other", "get pods --cache-dir ./cache",
		"get pods --request-timeout=1h", "get pods --kuberc local", "get pods -o wide --", "get pods > out",
		"describe pods\nget secrets", "get pods -o 'json", "get pods -n shop --all-namespaces",
		"create -f - 'other plugin'", "get http://evil.example/x", "get ./local.yaml", "get --all_namespaces",
	} {
		if _, err := parseCommand(commandRequest{"test", "shop", "kubectl " + cmd}); err == nil {
			t.Errorf("accepted %q", cmd)
		}
	}
	for _, cmd := range []string{"get nodes,pods", "get nodes/n pods/p", "get widgets.example.io", "run p --image=nginx", "apply -f -"} {
		if _, err := parseCommand(commandRequest{"test", "", "kubectl " + cmd}); err == nil {
			t.Errorf("accepted unscoped %q", cmd)
		}
	}
}

func TestNativeDemoPreviewIsEphemeral(t *testing.T) {
	t.Setenv("ATLAS_KUBECTL_PATH", "no-process")
	app := testCommandApp()
	req := commandRequest{Demo, "shop", "kubectl run nginx-pod --image=nginx"}
	v := readCommand(t, app, req)
	if !v.OK || !v.Simulated || !strings.Contains(v.Output, "Demo simulation") || !strings.Contains(v.Output, "No Pod was created") {
		t.Fatalf("missing simulation: %#v", v)
	}
	for _, step := range v.Steps {
		if strings.Contains(step.Detail, "HTTP") || strings.Contains(step.Label, "POST") {
			t.Fatalf("invented a live call: %#v", step)
		}
	}
	req.Command = "kubectl get pod nginx-pod"
	if got := readCommand(t, app, req); got.OK || !strings.Contains(got.Output, "not found") {
		t.Fatal(got)
	}
	for _, cmd := range []string{"kubectl get pods -o json", "kubectl logs deploy/name", "kubectl rollout restart deploy/name"} {
		req.Command = cmd
		if got := readCommand(t, app, req); !got.Simulated || got.OK || !strings.Contains(got.Output, "requires a live context") {
			t.Fatal(got)
		}
	}
}
