package api

import (
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	commandJSONLimit  = 8 << 10
	commandInputLimit = 256 << 10
	commandMediaType  = "application/x-ndjson"
)

type commandCountingReader struct {
	io.Reader
	n int
}

func (c *commandCountingReader) Read(p []byte) (int, error) {
	n, err := c.Reader.Read(p)
	c.n += n
	return n, err
}

type commandTimedStep struct {
	commandStep
	At *time.Time `json:"at,omitempty"`
}

// Keep the legacy result and its wire format intact. Stream clients also get
// observation times, and the actual process exit code when one is available.
type commandStreamResult struct {
	commandResult
	Steps    []commandTimedStep `json:"steps"`
	ExitCode *int               `json:"exitCode,omitempty"`
}

// POST /api/playground/command uses the existing JSON request and accepts
// an optional stdin string (256 KiB UTF-8; other request data stays 8 KiB).
// With Accept: application/x-ndjson it flushes each observed step/output,
// then one result; invalid requests and busy slots remain ordinary HTTP
// JSON errors. Execution is capped at five minutes, stdout/display text at
// 64 KiB, and raw stderr at 256 KiB. Only the last 48 HTTP observations are
// retained in the final result. An "at" is Atlas's observation time, while
// an HTTP duration is the elapsed time reported by kubectl itself.
type commandFrame struct {
	Type   string               `json:"type"`
	Step   *commandTimedStep    `json:"step,omitempty"`
	Stream string               `json:"stream,omitempty"`
	Text   string               `json:"text,omitempty"`
	Result *commandStreamResult `json:"result,omitempty"`
}

type commandStream struct {
	mu      sync.Mutex
	encoder *json.Encoder
	client  *http.ResponseController
	cancel  context.CancelFunc
	failed  bool
}

func beginCommandStream(w http.ResponseWriter, r *http.Request, cancel context.CancelFunc) *commandStream {
	w.Header().Add("Vary", "Accept")
	for _, accept := range r.Header.Values("Accept") {
		for _, part := range strings.Split(accept, ",") {
			typ, params, err := mime.ParseMediaType(strings.TrimSpace(part))
			if err != nil || typ != commandMediaType {
				continue
			}
			if value, ok := params["q"]; ok {
				q, err := strconv.ParseFloat(value, 64)
				if err != nil || !(q > 0 && q <= 1) {
					continue
				}
			}
			w.Header().Set("Content-Type", commandMediaType)
			w.Header().Set("X-Accel-Buffering", "no")
			return &commandStream{encoder: json.NewEncoder(w), client: http.NewResponseController(w), cancel: cancel}
		}
	}
	return nil
}

// stdout and stderr arrive on separate goroutines. The JSON line and flush
// form a single operation; a disconnected or stalled reader stops kubectl.
func (s *commandStream) send(f commandFrame) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failed {
		return
	}
	_ = s.client.SetWriteDeadline(time.Now().Add(5 * time.Second))
	err := s.encoder.Encode(f)
	if err == nil {
		err = s.client.Flush()
	}
	if err != nil {
		s.failed = true
		s.cancel()
		return
	}
	_ = s.client.SetWriteDeadline(time.Time{})
}

func (s *commandStream) fixture(v commandResult) commandStreamResult {
	r := commandStreamResult{commandResult: v}
	for _, step := range v.Steps {
		// Fixture steps have no measured process/transport times.
		t := commandTimedStep{commandStep: step}
		r.Steps = append(r.Steps, t)
		s.send(commandFrame{Type: "step", Step: &t})
	}
	if v.Output != "" {
		channel := "stdout"
		if !v.OK {
			channel = "stderr"
		}
		s.send(commandFrame{Type: "output", Stream: channel, Text: v.Output})
	}
	return r
}
