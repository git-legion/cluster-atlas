package cluster

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"cluster-atlas/internal/cluster/configfiles"
	"cluster-atlas/internal/transport"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"
)

// TerminalTarget names one namespaced Pod/container. No command, flags, API
// address, credential, or path can be supplied by the browser.
type TerminalTarget struct{ Context, Namespace, Pod, Container, Shell, UID string }

// TerminalError carries only fixed, user-facing messages. Never convert an
// upstream error, response body, or terminal output to this type.
type TerminalError string

func (e TerminalError) Error() string { return string(e) }

func (t TerminalTarget) Valid() bool {
	return validTarget(t.Context, t.Namespace, t.Pod) && len(validation.IsDNS1123Label(t.Container)) == 0 &&
		(t.Shell == "sh" || t.Shell == "bash") && len(t.UID) <= 128 && strings.TrimSpace(t.UID) == t.UID
}

// PodTerminal opens one TTY as the kubeconfig identity: GET pods to validate
// the selection, then POST pods/exec (RBAC create). No authorization preflight
// can stand in for the API server's authorization on that actual request.
func PodTerminal(ctx context.Context, t TerminalTarget, streams remotecommand.StreamOptions) (int, error) {
	if !t.Valid() {
		return 0, TerminalError("Select a valid Pod, namespace, container and shell.")
	}
	config, _, err := configfiles.Load()
	if err != nil {
		return 0, TerminalError("Could not load local kubeconfig.")
	}
	selected := config.Contexts[t.Context]
	if selected == nil {
		return 0, TerminalError("Kubernetes context not found in local kubeconfig.")
	}
	cfg, err := clientcmd.NewNonInteractiveClientConfig(*config, t.Context, &clientcmd.ConfigOverrides{}, nil).ClientConfig()
	if err != nil {
		return 0, TerminalError("Could not configure the selected Kubernetes context.")
	}
	// As for inventory, authentication is determined only by the locally
	// mounted kubeconfig. Terminal input is passed only to pods/exec.
	cfg.AuthConfigPersister = nil
	cfg.NextProtos = []string{"http/1.1"} // SPDY uses an HTTP/1.1 Upgrade.
	transport.HostLoopback(cfg)
	base, _, err := rest.DefaultServerUrlFor(cfg)
	if err != nil {
		return 0, TerminalError("Invalid Kubernetes server address.")
	}
	client, err := rest.HTTPClientFor(cfg)
	if err != nil {
		return 0, TerminalError("Could not configure Kubernetes API transport.")
	}
	c := *client
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	r := reader{base, &c}
	path := "/api/v1/namespaces/" + t.Namespace + "/pods/" + t.Pod
	var pod rolloutObject
	readCtx, cancel := context.WithTimeout(ctx, requestTimeout)
	err = r.getJSON(readCtx, path, nil, "application/json", &pod, objectBytes)
	cancel()
	if err != nil {
		if AccessStatus(err) == http.StatusForbidden {
			return 0, TerminalError("Kubernetes denied access to read this Pod (get pods).")
		}
		if AccessStatus(err) == http.StatusNotFound {
			return 0, TerminalError("The selected Pod was not found.")
		}
		return 0, TerminalError("Could not read the selected Pod.")
	}
	if pod.Kind != "Pod" || pod.APIVersion != "v1" || pod.Meta.Namespace != t.Namespace || pod.Meta.Name != t.Pod {
		return 0, TerminalError("Kubernetes returned an unexpected Pod identity.")
	}
	// Kubernetes pods/exec is name-based and has no UID precondition. Reject a
	// replacement seen in the validation GET before attempting the exec POST.
	if t.UID != "" && t.UID != pod.Meta.UID {
		return 0, TerminalError("The selected Pod identity no longer matches. Select the Pod again.")
	}
	_, running := pod.containerNames()
	if !slices.Contains(running, t.Container) {
		return 0, TerminalError("The selected Pod and container must be running.")
	}
	u := *base
	u.Path = strings.TrimSuffix(u.Path, "/") + path + "/exec"
	u.RawPath, u.Fragment = "", ""
	u.RawQuery = url.Values{"command": {"/bin/" + t.Shell}, "container": {t.Container}, "stdin": {"true"}, "stdout": {"true"}, "tty": {"true"}}.Encode()
	rt := client.Transport
	if rt == nil {
		rt = http.DefaultTransport
	}
	upgrade := &terminalUpgrade{base: rt}
	defer upgrade.close()
	executor, err := remotecommand.NewSPDYExecutorRejectRedirects(upgrade, upgrade, http.MethodPost, &u)
	if err == nil {
		streams.Tty, streams.Stderr = true, nil // stderr is merged into the TTY.
		err = executor.StreamWithContext(ctx, streams)
	}
	if err == nil {
		return 0, nil
	}
	var exit utilexec.ExitError
	if errors.As(err, &exit) && exit.Exited() {
		return exit.ExitStatus(), nil
	}
	if ctx.Err() != nil {
		return 0, ctx.Err()
	}
	if upgrade.status == http.StatusForbidden {
		return 0, TerminalError("Kubernetes denied this terminal (create pods/exec).")
	}
	return 0, TerminalError("Could not open or maintain the Kubernetes terminal. Check the selected shell and pods/exec access.")
}
