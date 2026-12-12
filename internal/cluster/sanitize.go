package cluster

import (
	"regexp"
	"strings"

	"k8s.io/apimachinery/pkg/util/validation"
)

// Use a positive field projection rather than searching arbitrary strings
// for passwords. For example, an Event message, a command-line argument,
// ConfigMap entry, or a CRD field named "result" may contain a credential.
// Unsupported kinds remain useful graph nodes with identity and ownership;
// their opaque spec/status are never published.
const metadataFields = `name namespace uid resourceVersion generation creationTimestamp deletionTimestamp
	labels.$labels ownerReferences.apiVersion ownerReferences.kind ownerReferences.name ownerReferences.uid
	ownerReferences.controller ownerReferences.blockOwnerDeletion`

const statusFields = `phase.$code conditions.type.$code conditions.status.$code conditions.reason.$code conditions.lastTransitionTime
	replicas readyReplicas availableReplicas updatedReplicas observedGeneration active succeeded failed`

const refFields = `apiVersion apiGroup kind name namespace uid`
const backendFields = `service.name service.port.number service.port.name serviceName servicePort resource.apiGroup resource.kind resource.name`
const containerFields = `name image.$image imagePullPolicy ports.name ports.protocol ports.containerPort
	env.name env.value.$mask env.valueFrom.configMapKeyRef.name env.valueFrom.configMapKeyRef.key
	env.valueFrom.secretKeyRef.name env.valueFrom.secretKeyRef.key env.valueFrom.fieldRef.fieldPath
	envFrom.configMapRef.name envFrom.secretRef.name volumeMounts.name volumeMounts.readOnly`

func under(prefix, paths string) string {
	fields := strings.Fields(paths)
	for i := range fields {
		fields[i] = prefix + "." + fields[i]
	}
	return strings.Join(fields, " ")
}

func join(fields ...string) string { return strings.Join(fields, " ") }

type projection struct {
	mode   string
	fields map[string]*projection
}

func shape(fields ...string) *projection {
	root := new(projection)
	for _, path := range strings.Fields(join(fields...)) {
		cur := root
		for _, key := range strings.Split(path, ".") {
			if strings.HasPrefix(key, "$") {
				cur.mode = key
				break
			}
			if cur.fields == nil {
				cur.fields = map[string]*projection{}
			}
			if cur.fields[key] == nil {
				cur.fields[key] = new(projection)
			}
			cur = cur.fields[key]
		}
	}
	return root
}

var metadataOnly = shape(under("metadata", metadataFields))
var manifestShapes = buildShapes()

func buildShapes() map[string]*projection {
	out := map[string]*projection{}
	add := func(kinds string, fields ...string) {
		p := shape(under("metadata", metadataFields), join(fields...))
		for _, k := range strings.Fields(kinds) {
			out[k] = p
		}
	}
	podSpec := join(`nodeName serviceAccountName restartPolicy imagePullSecrets.name
		volumes.name volumes.persistentVolumeClaim.claimName volumes.configMap.name volumes.secret.secretName
		volumes.csi.nodePublishSecretRef.name volumes.projected.sources.configMap.name volumes.projected.sources.secret.name`,
		under("containers", containerFields), under("initContainers", containerFields), under("ephemeralContainers", containerFields))
	template := join(under("template.spec", podSpec), "template.metadata.labels.$labels")
	status := under("status", statusFields)
	containerStatus := `name ready started restartCount state.waiting.reason.$code state.terminated.reason.$code state.terminated.exitCode`
	add("/Pod", under("spec", podSpec), status, "status.podIP status.podIPs.ip status.hostIP status.startTime", under("status.containerStatuses", containerStatus),
		under("status.initContainerStatuses", containerStatus), under("status.ephemeralContainerStatuses", containerStatus))
	add("apps/Deployment apps/StatefulSet apps/DaemonSet apps/ReplicaSet /ReplicationController batch/Job",
		under("spec", template), `spec.replicas spec.serviceName spec.selector.matchLabels.$selector
		spec.parallelism spec.completions spec.suspend`, status)
	add("batch/CronJob", under("spec.jobTemplate.spec", template), "spec.schedule spec.suspend", status)
	add("/Namespace /Node", status)
	add("/ComponentStatus", "conditions.type conditions.status")
	add("metrics.k8s.io/NodeMetrics metrics.k8s.io/PodMetrics", "timestamp window usage.cpu usage.memory containers.name containers.usage.cpu containers.usage.memory")
	lb := "status.loadBalancer.ingress.ip status.loadBalancer.ingress.hostname"
	add("/Service", `spec.type spec.selector.$selector spec.clusterIP spec.clusterIPs spec.externalName spec.externalIPs
		spec.ports.name spec.ports.port spec.ports.nodePort spec.ports.targetPort spec.ports.protocol spec.ports.appProtocol`, lb)
	add("/ServiceAccount", "imagePullSecrets.name", under("secrets", refFields))
	add("/PersistentVolume /PersistentVolumeClaim", `spec.storageClassName spec.volumeMode spec.accessModes spec.volumeName
		spec.capacity.storage spec.resources.requests.storage`, under("spec.claimRef", refFields), status)
	add("storage.k8s.io/StorageClass", "provisioner reclaimPolicy allowVolumeExpansion volumeBindingMode")
	add("networking.k8s.io/Ingress extensions/Ingress", under("spec.defaultBackend", backendFields), under("spec.backend", backendFields),
		under("spec.rules.http.paths.backend", backendFields), "spec.ingressClassName spec.rules.host spec.rules.http.paths.path spec.rules.http.paths.pathType spec.tls.secretName spec.tls.hosts", lb)
	peer := `ipBlock.cidr ipBlock.except namespaceSelector.$policySelector podSelector.$policySelector`
	add("networking.k8s.io/NetworkPolicy", "spec.policyTypes spec.podSelector.$policySelector",
		under("spec.ingress.from", peer), under("spec.egress.to", peer),
		under("spec.ingress.ports", "port endPort protocol"), under("spec.egress.ports", "port endPort protocol"))
	add("discovery.k8s.io/EndpointSlice", `addressType endpoints.addresses endpoints.nodeName endpoints.conditions.ready endpoints.conditions.serving endpoints.conditions.terminating
		ports.name ports.protocol ports.port`, under("endpoints.targetRef", refFields))
	add("/Endpoints", under("subsets.addresses.targetRef", refFields), under("subsets.notReadyAddresses.targetRef", refFields),
		"subsets.addresses.ip subsets.notReadyAddresses.ip subsets.ports.name subsets.ports.port subsets.ports.protocol")
	add("rbac.authorization.k8s.io/RoleBinding rbac.authorization.k8s.io/ClusterRoleBinding", under("roleRef", refFields), under("subjects", refFields))
	add("rbac.authorization.k8s.io/Role rbac.authorization.k8s.io/ClusterRole", "rules.verbs rules.apiGroups rules.resources rules.resourceNames")
	add("/Event events.k8s.io/Event", "type.$code reason.$code count eventTime lastTimestamp deprecatedLastTimestamp series.lastObservedTime series.count", under("regarding", refFields), under("related", refFields), under("involvedObject", refFields))
	add("apiextensions.k8s.io/CustomResourceDefinition", "spec.group spec.scope spec.names.kind spec.names.plural spec.versions.name spec.versions.served spec.versions.storage", status)
	return out
}

func sanitize(raw map[string]any, x resource) map[string]any {
	// Virtual resources such as ComponentStatus and metrics may have no UID.
	if metaString(raw, "name") == "" ||
		(x.namespaced && !validNamespace(metaString(raw, "namespace"))) {
		return nil
	}
	p := manifestShapes[x.group+"/"+x.kind]
	if p == nil || x.plural == "secrets" {
		p = metadataOnly
	}
	object := p.copy(raw).(map[string]any)
	// List items frequently omit TypeMeta. Discovery, not a guessed
	// singular name, is authoritative (including custom resource Kinds).
	object["kind"], object["apiVersion"] = x.kind, x.apiVersion()
	return object
}

func (p *projection) copy(v any) any {
	switch p.mode {
	case "$policySelector":
		// An empty selector means "all". Keep omitted constraints visibly
		// redacted rather than silently broadening their displayed meaning.
		raw, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		result := map[string]any{}
		if labels, ok := raw["matchLabels"].(map[string]any); ok {
			projected := (&projection{mode: "$labels"}).copy(labels).(map[string]any)
			if len(projected) != len(labels) {
				projected["<redacted>"] = "[REDACTED]"
			}
			result["matchLabels"] = projected
		}
		if exprs, ok := raw["matchExpressions"].([]any); ok {
			list := make([]any, 0, len(exprs))
			for _, e := range exprs {
				m, _ := e.(map[string]any)
				key, _ := m["key"].(string)
				if sensitiveLabel(key) || len(validation.IsQualifiedName(key)) != 0 {
					list = append(list, map[string]any{"key": "<redacted>", "values": []any{"[REDACTED]"}})
				} else {
					list = append(list, policyExpression.copy(m))
				}
			}
			result["matchExpressions"] = list
		}
		return result
	case "$mask":
		return "[REDACTED]"
	case "$code":
		if s, ok := v.(string); ok && conditionCode.MatchString(s) {
			return s
		}
		return nil
	case "$image":
		// The API accepts malformed images. A registry URL with embedded
		// userinfo or a query string is not a publishable image reference.
		if s, ok := v.(string); ok && !strings.Contains(s, "://") && imageReference.MatchString(s) {
			return s
		}
		return "[REDACTED]"
	case "$labels", "$selector":
		labels, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		m := map[string]any{}
		for k, value := range labels {
			s, ok := value.(string)
			if !ok || sensitiveLabel(k) || len(validation.IsValidLabelValue(s)) != 0 || len(validation.IsQualifiedName(k)) != 0 {
				if p.mode == "$selector" {
					// Dropping just one constraint would broaden a selector.
					return nil
				}
				continue
			}
			m[k] = s
		}
		return m
	}
	switch value := v.(type) {
	case []any:
		a := make([]any, 0, len(value))
		for _, item := range value {
			if x := p.copy(item); x != nil {
				a = append(a, x)
			}
		}
		return a
	case map[string]any:
		if p.fields == nil {
			return nil
		}
		m := map[string]any{}
		for key, child := range p.fields {
			if value, ok := value[key]; ok {
				if x := child.copy(value); x != nil {
					m[key] = x
				}
			}
		}
		return m
	case string, int64, float64, bool:
		if p.fields == nil {
			return value
		}
	}
	return nil
}

var normalizeLabel = strings.NewReplacer("-", "", ".", "", "/", "", "_", "")
var conditionCode = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_./-]{0,127}$`)
var policyExpression = shape("key operator.$code values")
var imageReference = regexp.MustCompile(`^[A-Za-z0-9_.:/\[\]-]+(@[A-Za-z0-9_.+-]+:[a-fA-F0-9]{32,})?$`)

func sensitiveLabel(key string) bool {
	k := normalizeLabel.Replace(strings.ToLower(key))
	for _, marker := range []string{"password", "passwd", "secret", "token", "credential", "apikey", "accesskey", "privatekey", "authorization", "kubeconfig"} {
		if strings.Contains(k, marker) {
			return true
		}
	}
	return false
}
