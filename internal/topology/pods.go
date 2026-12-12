package topology

// podSpec recognizes PodSpec only at stable Kubernetes API paths. In
// particular, arbitrary CR fields named "template", "secret", or "service"
// are not PodSpecs and are deliberately opaque.
func (b *builder) podSpec(n Node, spec map[string]any, path string, live bool) {
	b.local(n, "ServiceAccount", spec["serviceAccountName"], "uses-service-account", path+".serviceAccountName")
	if node := str(spec["nodeName"]); node != "" {
		relation := "requests-node"
		if live {
			relation = "scheduled-on"
		}
		b.reference(n, key{"", "Node", "", node}, "", relation, path+".nodeName", false)
	}
	for i, v := range list(spec["imagePullSecrets"]) {
		b.local(n, "Secret", obj(v)["name"], "pulls-with", indexed(path+".imagePullSecrets", i)+".name")
	}
	for i, v := range list(spec["volumes"]) {
		vol := obj(v)
		p := indexed(path+".volumes", i)
		b.local(n, "PersistentVolumeClaim", field(vol, "persistentVolumeClaim", "claimName"), "uses-claim", p+".persistentVolumeClaim.claimName")
		b.local(n, "ConfigMap", field(vol, "configMap", "name"), "reads-config", p+".configMap.name")
		b.local(n, "Secret", field(vol, "secret", "secretName"), "reads-secret", p+".secret.secretName")
		b.local(n, "Secret", field(vol, "csi", "nodePublishSecretRef", "name"), "reads-secret", p+".csi.nodePublishSecretRef.name")
		for j, src := range list(field(vol, "projected", "sources")) {
			sp := indexed(p+".projected.sources", j)
			b.local(n, "ConfigMap", field(obj(src), "configMap", "name"), "reads-config", sp+".configMap.name")
			b.local(n, "Secret", field(obj(src), "secret", "name"), "reads-secret", sp+".secret.name")
		}
	}
	for _, fieldName := range []string{"containers", "initContainers", "ephemeralContainers"} {
		for i, v := range list(spec[fieldName]) {
			container := obj(v)
			p := indexed(path+"."+fieldName, i)
			for j, src := range list(container["envFrom"]) {
				sp := indexed(p+".envFrom", j)
				b.local(n, "ConfigMap", field(obj(src), "configMapRef", "name"), "reads-config", sp+".configMapRef.name")
				b.local(n, "Secret", field(obj(src), "secretRef", "name"), "reads-secret", sp+".secretRef.name")
			}
			for j, env := range list(container["env"]) {
				sp := indexed(p+".env", j) + ".valueFrom"
				src := obj(obj(env)["valueFrom"])
				b.local(n, "ConfigMap", field(src, "configMapKeyRef", "name"), "reads-config", sp+".configMapKeyRef.name")
				b.local(n, "Secret", field(src, "secretKeyRef", "name"), "reads-secret", sp+".secretKeyRef.name")
			}
		}
	}
}
