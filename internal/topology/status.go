package topology

import (
	"encoding/json"
	"strconv"
)

func integer(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int64:
		return n, true
	case float64:
		i := int64(n)
		return i, float64(i) == n
	case json.Number:
		i, err := strconv.ParseInt(string(n), 10, 64)
		return i, err == nil
	}
	return 0, false
}

func condition(status map[string]any, name string) map[string]any {
	for _, v := range list(status["conditions"]) {
		if c := obj(v); str(c["type"]) == name {
			return c
		}
	}
	return nil
}

func nodeStatus(k key, m map[string]any) string {
	if str(field(m, "metadata", "deletionTimestamp")) != "" {
		return "Terminating"
	}
	status := obj(m["status"])
	switch k.group + "/" + k.kind {
	case "/ComponentStatus":
		switch str(condition(m, "Healthy")["status"]) {
		case "True":
			return "Healthy"
		case "False":
			return "Unhealthy"
		case "Unknown":
			return "Unknown"
		}
	case "/Event", "events.k8s.io/Event":
		if t := str(m["type"]); t != "" {
			return t
		}
	case "/Pod":
		phase := str(status["phase"])
		if phase == "Failed" || phase == "Succeeded" {
			return phase
		}
		for _, path := range []string{"initContainerStatuses", "containerStatuses"} {
			for _, c := range list(status[path]) {
				if why := str(field(obj(c), "state", "waiting", "reason")); why != "" {
					return why
				}
			}
		}
		if phase == "Running" {
			if ready := str(condition(status, "Ready")["status"]); ready == "False" {
				return "NotReady"
			} else if ready == "True" {
				return "Ready"
			}
		}
	case "apps/Deployment":
		if c := condition(status, "Progressing"); str(c["status"]) == "False" {
			if reason := str(c["reason"]); reason != "" {
				return reason
			}
		}
		if c := condition(status, "Available"); str(c["status"]) == "False" {
			return "Unavailable"
		}
		fallthrough
	case "apps/StatefulSet", "apps/ReplicaSet":
		want, ok := integer(field(m, "spec", "replicas"))
		if ready, seen := integer(status["readyReplicas"]); seen && ok {
			if ready == want {
				if want == 0 {
					return "ScaledDown"
				}
				return "Ready"
			}
			return "Progressing"
		}
	case "batch/Job":
		for _, name := range []string{"Failed", "Complete"} {
			if str(condition(status, name)["status"]) == "True" {
				return name
			}
		}
	}
	if phase := str(status["phase"]); phase != "" {
		return phase
	}
	switch str(condition(status, "Ready")["status"]) {
	case "True":
		return "Ready"
	case "False":
		return "NotReady"
	case "Unknown":
		return "Unknown"
	}
	return "Observed"
}
