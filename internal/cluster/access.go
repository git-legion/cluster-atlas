package cluster

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/util/validation"
)

const (
	previewBytes = 64 << 10
	logLines     = 200
	objectBytes  = 4 << 20
)

type LogPreview struct {
	Text      string `json:"text"`
	Truncated bool   `json:"truncated"`
}

type ResponsePreview struct {
	Status      int    `json:"status"`
	ContentType string `json:"contentType"`
	Text        string `json:"text"`
	Truncated   bool   `json:"truncated"`
}

type invalidSelection string

func (e invalidSelection) Error() string { return string(e) }

// AccessStatus maps sanitized read failures to the local JSON error contract.
func AccessStatus(err error) int {
	var upstream httpStatus
	var invalid invalidSelection
	switch {
	case errors.As(err, &invalid):
		return http.StatusBadRequest
	case errors.Is(err, errContextNotFound):
		return http.StatusNotFound
	case errors.Is(err, context.DeadlineExceeded):
		return http.StatusGatewayTimeout
	case errors.Is(err, context.Canceled):
		return http.StatusRequestTimeout
	case errors.As(err, &upstream) && upstream >= 400 && upstream <= 599:
		return int(upstream)
	default:
		return http.StatusBadGateway
	}
}

func validTarget(contextName, namespace, name string) bool {
	return contextName != "" && len(contextName) <= 1024 && validNamespace(namespace) && len(validation.IsDNS1123Subdomain(name)) == 0
}

// PodLogs uses only pods/log permission. Kubernetes validates the requested
// container against the Pod; do not broaden access to an implicit container.
func PodLogs(parent context.Context, contextName, namespace, name, container string, previous bool) (LogPreview, error) {
	return PodLogsForUID(parent, contextName, namespace, name, container, previous, "")
}

// StatefulSet Pods can be recreated with the same name. The log subresource
// has no UID precondition: bracket a pinned read with Pod identity checks
// and discard its output if a replacement occurred during the request.
func PodLogsForUID(parent context.Context, contextName, namespace, name, container string, previous bool, uid string) (LogPreview, error) {
	if !validTarget(contextName, namespace, name) || len(validation.IsDNS1123Label(container)) != 0 || len(uid) > 128 {
		return LogPreview{}, invalidSelection("Select a valid context, namespace, Pod and container.")
	}
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()
	r, _, err := contextReader(contextName)
	if err != nil {
		return LogPreview{}, err
	}
	path := "/api/v1/namespaces/" + namespace + "/pods/" + name
	check := func() error {
		if uid == "" {
			return nil
		}
		var pod struct {
			Metadata struct {
				UID       string `json:"uid"`
				Name      string `json:"name"`
				Namespace string `json:"namespace"`
			} `json:"metadata"`
		}
		if err := r.getJSON(ctx, path, nil, "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1,application/json", &pod, objectBytes); err != nil {
			return fmt.Errorf("Could not verify selected Pod identity: %w", err)
		}
		if pod.Metadata.UID != uid || pod.Metadata.Namespace != namespace || pod.Metadata.Name != name {
			return fmt.Errorf("Selected Pod was replaced or is no longer visible: %w", httpStatus(404))
		}
		return nil
	}
	if err := check(); err != nil {
		return LogPreview{}, err
	}
	q := url.Values{
		"container": {container}, "timestamps": {"true"},
		// One extra line/byte distinguishes a full preview from a clipped one.
		"tailLines": {strconv.Itoa(logLines + 1)}, "limitBytes": {strconv.Itoa(previewBytes + 1)},
	}
	if previous {
		q.Set("previous", "true")
	}
	resp, err := r.openGET(ctx, path+"/log", q, "text/plain, application/json")
	if err != nil {
		return LogPreview{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return LogPreview{}, fmt.Errorf("Kubernetes pods/log: %w", httpStatus(resp.StatusCode))
	}
	b, truncated, err := readPreview(ctx, resp)
	if err != nil {
		return LogPreview{}, err
	}
	if err := check(); err != nil {
		return LogPreview{}, err
	}
	// Keep the newest lines within the byte window without splitting the
	// entire body into a slice of strings. A final unterminated line counts.
	lines := bytes.Count(b, []byte{'\n'})
	if len(b) != 0 && b[len(b)-1] != '\n' {
		lines++
	}
	for ; lines > logLines; lines-- {
		b = b[bytes.IndexByte(b, '\n')+1:]
		truncated = true
	}
	return LogPreview{strings.ToValidUTF8(string(b), "?"), truncated}, nil
}

// Only decode the fields that decide where the *API server* will proxy.
// In particular no IP, externalName, hostPort, targetPort or nodePort is
// ever used as a dial destination or returned to the caller.
type accessPort struct {
	Name          string `json:"name"`
	Protocol      string `json:"protocol"`
	Port          int    `json:"port"`
	ContainerPort int    `json:"containerPort"`
}

type accessContainer struct {
	Ports []accessPort `json:"ports"`
}

type accessObject struct {
	Kind       string `json:"kind"`
	APIVersion string `json:"apiVersion"`
	Code       int    `json:"code"` // Only used for a Status envelope.
	Metadata   struct {
		Name      string `json:"name"`
		Namespace string `json:"namespace"`
	} `json:"metadata"`
	Spec struct {
		Ports               []accessPort      `json:"ports"`
		Containers          []accessContainer `json:"containers"`
		InitContainers      []accessContainer `json:"initContainers"`
		EphemeralContainers []accessContainer `json:"ephemeralContainers"`
	} `json:"spec"`
}

func (o *accessObject) proxyPort(port int) (string, error) {
	tcp := func(p accessPort) bool { return p.Protocol == "" || p.Protocol == "TCP" }
	if o.Kind == "Pod" {
		for _, containers := range [][]accessContainer{o.Spec.Containers, o.Spec.InitContainers, o.Spec.EphemeralContainers} {
			for _, c := range containers {
				for _, p := range c.Ports {
					if p.ContainerPort == port && tcp(p) {
						return strconv.Itoa(port), nil
					}
				}
			}
		}
	} else {
		// Service proxy resolves endpoint ports by *name*, including the
		// empty name of a single unnamed Service port. Do not use targetPort.
		var matches []accessPort
		for _, p := range o.Spec.Ports {
			if p.Port == port {
				matches = append(matches, p)
			}
		}
		for _, p := range matches {
			if !tcp(p) {
				continue
			}
			if p.Name != "" && len(validation.IsDNS1123Label(p.Name)) != 0 {
				return "", errors.New("invalid Kubernetes Service port name")
			}
			// A numeric name in the proxy ID would instead be interpreted
			// as a Service port number. Let Kubernetes resolve the number
			// to its name, provided its first matching entry is the TCP one.
			if p.Name != "" && strings.Trim(p.Name, "0123456789") == "" {
				if matches[0] != p {
					return "", invalidSelection("Ambiguous numeric Service port name.")
				}
				return strconv.Itoa(port), nil
			}
			return p.Name, nil
		}
	}
	return "", invalidSelection("The selected port is not a declared TCP port.")
}

// WorkloadResponse reads exactly GET /, through the Kubernetes subresource.
// The kubeconfig HTTP client never follows redirects, including those from a
// gateway in front of the API server. No browser headers are forwarded.
func WorkloadResponse(parent context.Context, contextName, namespace, name, kind string, port int, scheme string) (ResponsePreview, error) {
	if !validTarget(contextName, namespace, name) || port < 1 || port > 65535 || (scheme != "http" && scheme != "https") {
		return ResponsePreview{}, invalidSelection("Select a valid workload, numeric port and HTTP or HTTPS.")
	}
	var resource string
	switch kind {
	case "Pod":
		resource = "pods"
	case "Service":
		resource = "services"
		if len(validation.IsDNS1123Label(name)) != 0 {
			return ResponsePreview{}, invalidSelection("Invalid Kubernetes Service name.")
		}
	default:
		return ResponsePreview{}, invalidSelection("Select a Pod or Service.")
	}
	ctx, cancel := context.WithTimeout(parent, requestTimeout)
	defer cancel()
	r, _, err := contextReader(contextName)
	if err != nil {
		return ResponsePreview{}, err
	}
	base := "/api/v1/namespaces/" + namespace + "/" + resource + "/"
	var obj accessObject
	if err := r.getJSON(ctx, base+name, nil, "application/json", &obj, objectBytes); err != nil {
		return ResponsePreview{}, fmt.Errorf("Kubernetes %s: %w", resource, err)
	}
	if obj.Kind == "Status" && obj.APIVersion == "v1" {
		return ResponsePreview{}, statusError(obj.Code)
	}
	if obj.Kind != kind || obj.APIVersion != "v1" || obj.Metadata.Name != name || obj.Metadata.Namespace != namespace {
		return ResponsePreview{}, errors.New("Kubernetes returned an unexpected workload identity")
	}
	selected, err := obj.proxyPort(port)
	if err != nil {
		return ResponsePreview{}, err
	}
	resp, err := r.openGET(ctx, base+scheme+":"+name+":"+selected+"/proxy/", nil, "*/*")
	if err != nil {
		return ResponsePreview{}, err
	}
	defer resp.Body.Close()
	// A gateway/RBAC error is not proof of an application response. Bodies
	// on error paths can contain credentials, internal URLs or raw Status
	// messages. Only expose the code, even when a gateway returns HTML.
	if resp.StatusCode < 200 || resp.StatusCode >= 400 {
		return ResponsePreview{}, fmt.Errorf("Kubernetes %s/proxy: %w", resource, httpStatus(resp.StatusCode))
	}
	v := ResponsePreview{Status: resp.StatusCode}
	if resp.StatusCode >= 300 {
		// Do not expose a Location URL or its copy in a redirect body.
		return v, nil
	}
	b, truncated, err := readPreview(ctx, resp)
	if err != nil {
		return ResponsePreview{}, err
	}
	media := resp.Header.Get("Content-Type")
	if media == "" && len(b) > 0 {
		media = http.DetectContentType(b)
	}
	v.ContentType, _, _ = mime.ParseMediaType(media)
	if len(v.ContentType) > 128 {
		v.ContentType = ""
	}
	v.Truncated = truncated
	if len(b) > 0 && !isTextMedia(v.ContentType) {
		v.Text = "[Non-text response body omitted]"
	} else {
		v.Text = strings.ToValidUTF8(string(b), "?")
	}
	return v, nil
}

func isTextMedia(media string) bool {
	return strings.HasPrefix(media, "text/") || strings.HasSuffix(media, "+json") || strings.HasSuffix(media, "+xml") ||
		media == "application/json" || media == "application/xml" || media == "application/javascript"
}

func readPreview(ctx context.Context, resp *http.Response) ([]byte, bool, error) {
	b, err := io.ReadAll(io.LimitReader(resp.Body, previewBytes+1))
	if err != nil {
		if ctx.Err() != nil {
			return nil, false, ctx.Err()
		}
		return nil, false, errors.New("Kubernetes response interrupted")
	}
	if err := statusEnvelope(b); err != nil {
		return nil, false, err
	}
	if len(b) > previewBytes {
		return b[:previewBytes], true, nil
	}
	return b, false, nil
}

// A 2xx Status is still an API operation result, not a workload payload.
// Read envelope fields incrementally: the message itself may exceed our cap.
func statusEnvelope(b []byte) error {
	b = bytes.TrimSpace(b)
	if len(b) == 0 || b[0] != '{' {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	_, _ = dec.Token()
	var kind, version string
	var code int
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			break
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			break
		}
		switch key {
		case "kind":
			_ = json.Unmarshal(value, &kind)
		case "apiVersion":
			_ = json.Unmarshal(value, &version)
		case "code":
			_ = json.Unmarshal(value, &code)
		}
	}
	if kind == "Status" && (version == "v1" || (version == "" && len(b) > previewBytes)) {
		return statusError(code)
	}
	return nil
}

func statusError(code int) error {
	if code >= 400 && code <= 599 {
		return fmt.Errorf("Kubernetes Status: %w", httpStatus(code))
	}
	return errors.New("Kubernetes returned a Status object, not workload content")
}
