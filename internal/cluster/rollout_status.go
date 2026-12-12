package cluster

import "k8s.io/apimachinery/pkg/util/validation"

// The graph and the exec handshake use the same test. A declaration alone
// is sufficient for log selection, but not for opening a shell.
func (o *rolloutObject) containerNames() (declared, running []string) {
	declared, running = []string{}, []string{}
	collect := func(spec []namedContainer, statuses []rolloutContainerStatus) {
		current := make(map[string]bool)
		if o.Status.Phase == "Running" && o.Meta.DeletionTimestamp == nil {
			for _, s := range statuses {
				if s.State.Running != nil {
					current[s.Name] = true
				}
			}
		}
		for _, c := range spec {
			if len(validation.IsDNS1123Label(c.Name)) != 0 {
				continue
			}
			declared = append(declared, c.Name)
			if current[c.Name] {
				running = append(running, c.Name)
			}
		}
	}
	collect(o.Spec.Containers, o.Status.ContainerStatuses)
	collect(o.Spec.InitContainers, o.Status.InitStatuses)
	collect(o.Spec.EphemeralContainers, o.Status.EphemeralStatuses)
	return
}

func (o *rolloutObject) pod() RolloutPod {
	p := RolloutPod{UID: o.Meta.UID, Name: o.Meta.Name, Phase: "Unknown"}
	p.Containers, p.RunningContainers = o.containerNames()
	switch o.Status.Phase {
	case "Pending", "Running", "Succeeded", "Failed":
		p.Phase = o.Status.Phase
	}
	if len(validation.IsDNS1123Subdomain(o.Spec.NodeName)) == 0 {
		p.NodeName = o.Spec.NodeName
	}
	if owner := o.controller(); owner != nil {
		p.OwnerUID = string(owner.UID)
	}
	// Running is not Ready: all containers can be running while a custom
	// readiness gate or a readiness probe still blocks PodReady.
	if conditionCode.MatchString(o.Status.Reason) {
		p.Reason = o.Status.Reason
	}
	for _, list := range [][]rolloutContainerStatus{o.Status.InitStatuses, o.Status.ContainerStatuses} {
		for _, c := range list {
			if p.Reason != "" {
				break
			}
			if s := c.State.Waiting; s != nil && conditionCode.MatchString(s.Reason) {
				p.Reason = s.Reason
			} else if s := c.State.Terminated; s != nil && (s.ExitCode != 0 || p.Phase == "Succeeded") && conditionCode.MatchString(s.Reason) {
				p.Reason = s.Reason
			}
		}
	}
	for _, c := range o.Status.Conditions {
		if c.Type == "Ready" && c.Status == "True" && p.Phase == "Running" && o.Meta.DeletionTimestamp == nil {
			p.Ready = true
		}
		if p.Reason == "" && c.Status == "False" && (c.Type == "PodScheduled" || c.Type == "Ready" || c.Type == "Initialized") && conditionCode.MatchString(c.Reason) {
			p.Reason = c.Reason
		}
	}
	return p
}

func (v *Rollout) controllerStatus(o rolloutObject) {
	v.Desired = 1 // Kubernetes defaults spec.replicas to one; explicit zero is meaningful.
	if o.Spec.Replicas != nil {
		v.Desired = *o.Spec.Replicas
	}
	s := &o.Status
	v.Ready = s.ReadyReplicas
	if o.Meta.DeletionTimestamp != nil {
		v.Phase = "Terminating"
		return
	}
	// The controller status is not evidence that the latest spec has been
	// reconciled until observedGeneration catches up.
	if o.Meta.Generation <= 0 || s.ObservedGeneration != o.Meta.Generation {
		v.Phase = "WaitingForController"
		v.Warnings = append(v.Warnings, "The controller has not confirmed the current generation; ready is its last reported count.")
		return
	}
	if v.Kind == "Deployment" && o.Spec.Paused {
		v.Phase = "Paused"
		return
	}
	for _, c := range s.Conditions {
		if (c.Type == "Progressing" && c.Status == "False" && c.Reason == "ProgressDeadlineExceeded") || (c.Type == "ReplicaFailure" && c.Status == "True") {
			v.Phase = "Failed"
			warning := c.Type
			if conditionCode.MatchString(c.Reason) {
				warning += ": " + c.Reason
			}
			v.Warnings = append(v.Warnings, warning+".")
			return
		}
	}
	v.Phase = "Progressing"
	atScale := v.Ready == v.Desired && s.Replicas == v.Desired
	allUpdated := s.UpdatedReplicas == v.Desired
	if v.Kind == "Deployment" {
		// During a rolling update even all desired replicas being ready can
		// refer to the old revision. Also wait out surge and minReadySeconds.
		if atScale && allUpdated && s.AvailableReplicas == v.Desired {
			v.Phase = "Complete"
		}
		return
	}
	if !atScale || (o.Spec.MinReadySeconds > 0 && s.AvailableReplicas != v.Desired) {
		return
	}
	switch {
	case v.Desired == 0 || (allUpdated && s.UpdateRevision != "" && s.UpdateRevision == s.CurrentRevision):
		v.Phase = "Complete"
	case o.Spec.UpdateStrategy.Type == "OnDelete":
		v.Phase = "OnDelete"
	case o.Spec.UpdateStrategy.RollingUpdate.Partition > 0 && s.UpdatedReplicas >= v.Desired-o.Spec.UpdateStrategy.RollingUpdate.Partition:
		v.Phase = "Partitioned"
	}
}
