package cluster

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestLogTailDoesNotFollowRecreatedStatefulPod(t *testing.T) {
	for _, changed := range []bool{false, true} {
		var reads atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/log") {
				fmt.Fprint(w, "container output")
				return
			}
			uid := "original"
			if reads.Add(1) == 2 && changed {
				uid = "replacement"
			}
			fmt.Fprintf(w, `{"metadata":{"namespace":"shop","name":"db-0","uid":%q}}`, uid)
		}))
		kubeconfig(t, server.URL)
		out, err := PodLogsForUID(context.Background(), "a-context", "shop", "db-0", "db", false, "original")
		server.Close()
		if reads.Load() != 2 || (changed && (out.Text != "" || AccessStatus(err) != 404)) || (!changed && (err != nil || out.Text != "container output")) {
			t.Fatalf("changed=%t: checks=%d output=%q err=%v", changed, reads.Load(), out.Text, err)
		}
	}
}
