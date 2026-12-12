package topology

import (
	"fmt"
	"sort"
	"strings"
)

func indexed(path string, i int) string { return fmt.Sprintf("%s[%d]", path, i) }

func (b *builder) relate(n Node) {
	m := n.Manifest
	if ns, ok := b.nodes[key{"", "Namespace", "", n.Namespace}]; ok && n.Namespace != "" {
		b.add(ns, n, "contains", "metadata.namespace")
	}
	for i, v := range list(field(m, "metadata", "ownerReferences")) {
		r := obj(v)
		api := str(r["apiVersion"])
		if api == "" {
			continue
		}
		k := key{groupOf(api), str(r["kind"]), n.Namespace, str(r["name"])}
		if _, ok := b.nodes[k]; !ok && k.ns != "" {
			// A namespaced dependent can have a cluster-scoped owner.
			cluster := key{k.group, k.kind, "", k.name}
			if _, observed := b.nodes[cluster]; observed {
				k = cluster
			}
		}
		b.reference(n, k, str(r["uid"]), "owns", indexed("metadata.ownerReferences", i), true)
	}

	switch groupOf(n.APIVersion) + "/" + n.Kind {
	case "/Service":
		b.service(n)
	case "networking.k8s.io/Ingress", "extensions/Ingress":
		b.ingress(n)
	case "discovery.k8s.io/EndpointSlice":
		b.slice(n)
	case "/Endpoints":
		b.endpoints(n)
	case "/Pod":
		b.podSpec(n, obj(m["spec"]), "spec", true)
	case "apps/Deployment", "apps/StatefulSet", "apps/DaemonSet", "apps/ReplicaSet", "batch/Job", "/ReplicationController":
		b.podSpec(n, obj(field(m, "spec", "template", "spec")), "spec.template.spec", false)
	case "batch/CronJob":
		b.podSpec(n, obj(field(m, "spec", "jobTemplate", "spec", "template", "spec")), "spec.jobTemplate.spec.template.spec", false)
	case "/ServiceAccount":
		for i, v := range list(m["imagePullSecrets"]) {
			b.local(n, "Secret", obj(v)["name"], "pulls-with", indexed("imagePullSecrets", i)+".name")
		}
		for i, v := range list(m["secrets"]) {
			r := obj(v)
			// Local to the account, even though the wire type is ObjectReference.
			b.reference(n, key{"", "Secret", n.Namespace, str(r["name"])}, str(r["uid"]), "references-secret", indexed("secrets", i), false)
		}
	case "/PersistentVolumeClaim":
		b.reference(n, key{"", "PersistentVolume", "", str(field(m, "spec", "volumeName"))}, "", "claims-volume", "spec.volumeName", false)
		b.storageClass(n)
	case "/PersistentVolume":
		b.storageClass(n)
		r := obj(field(m, "spec", "claimRef"))
		b.reference(n, key{"", "PersistentVolumeClaim", str(r["namespace"]), str(r["name"])}, str(r["uid"]), "reserved-for", "spec.claimRef", false)
	case "rbac.authorization.k8s.io/RoleBinding", "rbac.authorization.k8s.io/ClusterRoleBinding":
		b.roleBinding(n)
	case "/Event", "events.k8s.io/Event":
		for _, path := range []string{"involvedObject", "regarding", "related"} {
			r := obj(m[path])
			if r != nil {
				// For events, an empty namespace is valid (e.g. a Node event).
				b.objectRef(n, r, "", "related-to", path, false)
			}
		}
	}
}

func (b *builder) objectRef(n Node, r map[string]any, defaultNS, relation, evidence string, reverse bool) {
	name, kind := str(r["name"]), str(r["kind"])
	if name == "" || kind == "" {
		return
	}
	ns := str(r["namespace"])
	if ns == "" {
		ns = defaultNS
	}
	uid, api := str(r["uid"]), str(r["apiVersion"])
	if api == "" {
		// Controllers sometimes omit apiVersion in endpoint targetRefs. A
		// matching UID disambiguates the group; a kind/name alone does not.
		var matches []key
		for _, k := range b.byUID[uid] {
			if k.kind == kind && k.ns == ns && k.name == name {
				matches = append(matches, k)
			}
		}
		if len(matches) == 1 {
			b.reference(n, matches[0], uid, relation, evidence, reverse)
		} else if b.diagnose {
			b.missing = append(b.missing, UnresolvedRef{n.ID, "", kind, ns, name, uid, relation, evidence, "undetermined-api-group"})
		}
		return
	}
	b.reference(n, key{groupOf(api), kind, ns, name}, uid, relation, evidence, reverse)
}

func (b *builder) service(n Node) {
	if str(field(n.Manifest, "spec", "type")) == "ExternalName" {
		return
	}
	raw := field(n.Manifest, "spec", "selector")
	selector := stringMap(raw)
	if len(selector) == 0 {
		return
	}
	if m, ok := raw.(map[string]any); ok && len(m) != len(selector) {
		return // An invalid selector must not degrade into a broader match.
	}
	var candidates []Node
	var description []string
	for label, value := range selector {
		bucket := b.pods[labelKey{n.Namespace, label, value}]
		if len(bucket) == 0 {
			return
		}
		if candidates == nil || len(bucket) < len(candidates) {
			candidates = bucket
		}
		description = append(description, label+"="+value)
	}
	sort.Strings(description)
	evidence := "spec.selector matches metadata.labels: " + strings.Join(description, ", ")
	for _, pod := range candidates {
		match := true
		for label, value := range selector {
			if actual, ok := pod.Labels[label]; !ok || actual != value {
				match = false
				break
			}
		}
		if match {
			b.add(n, pod, "selects", evidence)
		}
	}
}

func (b *builder) ingress(n Node) {
	backend := func(v any, path string) {
		be := obj(v)
		b.local(n, "Service", field(be, "service", "name"), "routes-to", path+".service.name")
		b.local(n, "Service", be["serviceName"], "routes-to", path+".serviceName")
		if r := obj(be["resource"]); r != nil {
			b.reference(n, key{str(r["apiGroup"]), str(r["kind"]), n.Namespace, str(r["name"])}, "", "routes-to", path+".resource", false)
		}
	}
	spec := obj(n.Manifest["spec"])
	backend(spec["defaultBackend"], "spec.defaultBackend")
	backend(spec["backend"], "spec.backend")
	for i, rule := range list(spec["rules"]) {
		for j, path := range list(field(obj(rule), "http", "paths")) {
			backend(obj(path)["backend"], indexed(indexed("spec.rules", i)+".http.paths", j)+".backend")
		}
	}
	for i, tls := range list(spec["tls"]) {
		b.local(n, "Secret", obj(tls)["secretName"], "terminates-tls-with", indexed("spec.tls", i)+".secretName")
	}
}

func (b *builder) slice(n Node) {
	const serviceLabel = "kubernetes.io/service-name"
	b.reference(n, key{"", "Service", n.Namespace, n.Labels[serviceLabel]}, "", "has-endpoint-slice", "metadata.labels[kubernetes.io/service-name]", true)
	for i, ep := range list(n.Manifest["endpoints"]) {
		m := obj(ep)
		base := indexed("endpoints", i)
		conditions := obj(m["conditions"])
		relation := "unknown-readiness-endpoint"
		evidence := base + ".targetRef (conditions.ready unspecified)"
		if ready, ok := conditions["ready"].(bool); ok {
			if ready {
				relation = "ready-endpoint"
			} else {
				relation = "not-ready-endpoint"
			}
			evidence = fmt.Sprintf("%s.targetRef (conditions.ready=%t)", base, ready)
		}
		if terminating, _ := conditions["terminating"].(bool); terminating {
			relation = "terminating-endpoint"
			evidence += " (conditions.terminating=true)"
		}
		// addresses, hostname, and nodeName are not pod identities. External
		// backends may have no targetRef; that is not a missing pod.
		b.objectRef(n, obj(m["targetRef"]), n.Namespace, relation, evidence, false)
	}
}

func (b *builder) endpoints(n Node) {
	// Unlike EndpointSlices, the core Endpoints API explicitly associates by
	// namespace and identical Service name, not by selector or IP address.
	b.reference(n, key{"", "Service", n.Namespace, n.Name}, "", "has-endpoints", "core Endpoints metadata.namespace and metadata.name", true)
	for i, v := range list(n.Manifest["subsets"]) {
		for _, field := range []string{"addresses", "notReadyAddresses"} {
			relation := "ready-endpoint"
			if field == "notReadyAddresses" {
				relation = "not-ready-endpoint"
			}
			for j, addr := range list(obj(v)[field]) {
				path := indexed(indexed("subsets", i)+"."+field, j) + ".targetRef"
				b.objectRef(n, obj(obj(addr)["targetRef"]), n.Namespace, relation, path, false)
			}
		}
	}
}

func (b *builder) storageClass(n Node) {
	b.reference(n, key{"storage.k8s.io", "StorageClass", "", str(field(n.Manifest, "spec", "storageClassName"))}, "", "uses-storage-class", "spec.storageClassName", false)
}

func (b *builder) roleBinding(n Node) {
	role := obj(n.Manifest["roleRef"])
	const rbac = "rbac.authorization.k8s.io"
	if str(role["apiGroup"]) == rbac {
		switch str(role["kind"]) {
		case "Role":
			if n.Kind == "RoleBinding" {
				b.reference(n, key{rbac, "Role", n.Namespace, str(role["name"])}, "", "binds-role", "roleRef", false)
			}
		case "ClusterRole":
			b.reference(n, key{rbac, "ClusterRole", "", str(role["name"])}, "", "binds-role", "roleRef", false)
		}
	}
	for i, v := range list(n.Manifest["subjects"]) {
		r := obj(v)
		// Users and groups are authentication identities, not API objects.
		if str(r["kind"]) != "ServiceAccount" || str(r["apiGroup"]) != "" {
			continue
		}
		ns := str(r["namespace"])
		if ns == "" {
			ns = n.Namespace
		}
		if ns != "" {
			b.reference(n, key{"", "ServiceAccount", ns, str(r["name"])}, "", "binds-subject", indexed("subjects", i), false)
		}
	}
}
