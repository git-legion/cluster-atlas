package api

import "strings"

// Each entry describes a built-in kubectl leaf, never an arbitrary command or
// plugin. A trailing colon means the option takes exactly one value. Options
// are scoped to leaves: e.g. -f means stdin manifest on apply, not follow on
// logs. Additions must account for local effects, not just Kubernetes RBAC.
type operandForm uint8

const (
	noOperands operandForm = iota
	oneName
	optionalName
	oneResource
	resources
	resourcesOrSelector
	manifestOnly
	resourcesOrManifest
	metadataChanges
	imageChanges
	accessReview
	taintChanges
)

type commandPolicy struct {
	form    operandForm
	options map[string]bool // true: takes a value, false: boolean
	write   bool
}

var commandPolicyByPath, commandPrefixes = buildCommandGrammar()

func buildCommandGrammar() (map[string]commandPolicy, map[string]bool) {
	rules := map[string]commandPolicy{}
	prefixes := map[string]bool{}
	add := func(path string, form operandForm, write bool, grammar string) {
		options := map[string]bool{}
		for _, opt := range strings.Fields(grammar) {
			name, takesValue := strings.CutSuffix(opt, ":")
			options[name] = takesValue
		}
		rules[path] = commandPolicy{form, options, write}
		for prefix := path; ; {
			prefixes[prefix] = true
			i := strings.LastIndexByte(prefix, ' ')
			if i < 0 {
				break
			}
			prefix = prefix[:i]
		}
	}
	const printFlags = " output: show-managed-fields allow-missing-template-keys "
	const mutation = " dry-run: field-manager: " + printFlags
	const create = mutation + " save-config validate: "
	const table = " no-headers sort-by: show-labels label-columns: "
	const selectFlags = " selector: all "
	add("get", resources, false, "all-namespaces selector: field-selector: chunk-size: ignore-not-found server-print subresource: watch watch-only output-watch-events"+
		printFlags+table)
	add("describe", resources, false, "all-namespaces selector: show-events chunk-size:")
	add("logs", resourcesOrSelector, false, "container: all-containers all-pods follow previous prefix timestamps tail: limit-bytes: since: since-time: selector: pod-running-timeout:")
	add("exec", oneResource, true, "container: quiet pod-running-timeout:")
	add("explain", oneResource, false, "api-version: recursive output:")
	add("api-resources", noOperands, false, "api-group: categories: verbs: namespaced cached sort-by: no-headers output:")
	add("api-versions", noOperands, false, "")
	add("version", noOperands, false, "client output:")
	add("events", noOperands, false, "all-namespaces for: types: no-headers watch"+printFlags)
	add("top pod", optionalName, false, "all-namespaces selector: field-selector: containers sum no-headers sort-by: use-protocol-buffers")
	add("top pods", optionalName, false, "all-namespaces selector: field-selector: containers sum no-headers sort-by: use-protocol-buffers")
	add("top node", optionalName, false, "selector: no-headers sort-by: show-capacity use-protocol-buffers")
	add("top nodes", optionalName, false, "selector: no-headers sort-by: show-capacity use-protocol-buffers")
	add("auth can-i", accessReview, false, "all-namespaces list quiet no-headers subresource:")
	add("auth whoami", noOperands, false, printFlags)
	add("wait", resourcesOrSelector, false, "all-namespaces for: timeout: field-selector:"+selectFlags+printFlags)

	add("run", oneName, true, "image: image-pull-policy: env: labels: annotations: port: expose restart: command quiet save-config overrides: override-type:"+mutation)
	add("create", manifestOnly, true, "filename:"+create)
	add("apply", manifestOnly, true, "filename: server-side force-conflicts validate: selector:"+mutation)
	add("replace", manifestOnly, true, "filename: force grace-period: cascade: timeout: wait"+create)
	add("delete", resourcesOrManifest, true, "filename: all-namespaces field-selector: force now grace-period: cascade: ignore-not-found timeout: wait dry-run: output:"+selectFlags)
	add("create deployment", oneName, true, "image: replicas: port:"+create)
	add("create job", oneName, true, "image: from:"+create)
	add("create cronjob", oneName, true, "image: schedule: restart:"+create)
	add("create configmap", oneName, true, "from-literal: append-hash"+create)
	add("create secret generic", oneName, true, "from-literal: type: append-hash"+create)
	add("create namespace", oneName, true, create)
	add("create serviceaccount", oneName, true, create)
	add("create service clusterip", oneName, true, "clusterip: tcp:"+create)
	add("create service nodeport", oneName, true, "node-port: tcp:"+create)
	add("create service loadbalancer", oneName, true, "tcp:"+create)
	add("create service externalname", oneName, true, "external-name: tcp:"+create)
	add("scale", resources, true, "replicas: current-replicas: resource-version: timeout: all selector: dry-run:"+printFlags)
	add("expose", resources, true, "name: port: target-port: protocol: selector: type: cluster-ip: external-ip: load-balancer-ip: labels: session-affinity:"+mutation)
	add("autoscale", resources, true, "min: max: cpu-percent: name:"+mutation)
	add("label", metadataChanges, true, "overwrite list resource-version: all-namespaces field-selector:"+selectFlags+mutation)
	add("annotate", metadataChanges, true, "overwrite list resource-version: all-namespaces field-selector:"+selectFlags+mutation)
	add("patch", resources, true, "patch: type: subresource:"+mutation)
	add("set image", imageChanges, true, selectFlags+mutation)
	add("set resources", resources, true, "containers: requests: limits:"+selectFlags+mutation)

	add("rollout status", resources, false, "timeout: watch revision: selector:")
	add("rollout history", resources, false, "revision: selector:"+printFlags)
	for _, sub := range []string{"restart", "pause", "resume"} {
		add("rollout "+sub, resources, true, "selector: field-manager:"+printFlags)
	}
	add("rollout undo", resources, true, "to-revision: selector:"+mutation)
	add("cordon", oneName, true, "dry-run:")
	add("uncordon", oneName, true, "dry-run:")
	// Other built-in operations that work entirely through the selected API.
	// Do not dispatch plugins or pass local input paths, editors or listeners.
	add("cluster-info", noOperands, false, "")
	add("drain", oneName, true, "delete-emptydir-data disable-eviction dry-run: force grace-period: ignore-daemonsets pod-selector: skip-wait-for-delete-timeout: timeout:")
	add("taint", taintChanges, true, "all overwrite selector:"+mutation)
	add("set env", metadataChanges, true, "all list overwrite selector: containers: env: from: keys: prefix: resolve"+mutation)
	add("set serviceaccount", resources, true, selectFlags+mutation)
	add("set subject", resources, true, "group: serviceaccount:"+selectFlags+mutation)
	add("set selector", metadataChanges, true, "resource-version:"+mutation)
	add("certificate approve", resources, true, "force"+printFlags)
	add("certificate deny", resources, true, "force"+printFlags)
	add("auth reconcile", manifestOnly, true, "filename: remove-extra-permissions remove-extra-subjects"+mutation)
	add("create poddisruptionbudget", oneName, true, "selector: min-available: max-unavailable:"+create)
	add("create quota", oneName, true, "hard: scopes:"+create)
	add("create priorityclass", oneName, true, "value: global-default description: preemption-policy:"+create)
	add("create ingress", oneName, true, "rule: annotation: class: default-backend:"+create)
	add("create role", oneName, true, "verb: resource: resource-name:"+create)
	add("create clusterrole", oneName, true, "verb: resource: resource-name: non-resource-url: aggregation-rule:"+create)
	add("create rolebinding", oneName, true, "role: clusterrole: group: serviceaccount:"+create)
	add("create clusterrolebinding", oneName, true, "clusterrole: group: serviceaccount:"+create)
	return rules, prefixes
}
