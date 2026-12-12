package api

import (
	"bytes"
	"context"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"cluster-atlas/internal/cluster"
)

const (
	commandOutputLimit = 64 << 10
	commandTraceLimit  = 256 << 10
)

func runKubectl(parent context.Context, req commandRequest, spec commandSpec) commandResult {
	return executeKubectl(parent, req, spec, "", nil).commandResult
}

func executeKubectl(parent context.Context, req commandRequest, spec commandSpec, stdin string, stream *commandStream) commandStreamResult {
	ctx, stop := context.WithCancel(parent)
	defer stop()
	run := commandObservation{ctx: ctx, stream: stream, stop: stop}
	start := time.Now()
	var exitCode *int
	finish := func(msg string, ok bool) commandStreamResult {
		ms := time.Since(start).Milliseconds()
		status := "ok"
		if !ok {
			status = "error"
		}
		run.step(commandStep{"Command result", msg, status, &ms})
		v := commandStreamResult{Steps: run.steps, ExitCode: exitCode}
		v.OK = ok
		for _, t := range run.steps {
			v.commandResult.Steps = append(v.commandResult.Steps, t.commandStep)
		}
		v.Output = run.output.String()
		if !ok && (stream == nil || v.Output == "") {
			v.Output = msg
		} else if ok && stream == nil && spec.legacy && !spec.logs && v.Output == "" {
			v.Output = "kubectl returned no rows."
		}
		return v
	}
	target, err := cluster.CommandEndpoint(req.Context)
	if err != nil {
		return finish("Could not load the selected Kubernetes context.", false)
	}
	run.step(commandStep{"Command selection", "Validated kubectl arguments and resolved the selected Kubernetes context.", "ok", nil})
	path := os.Getenv("ATLAS_KUBECTL_PATH")
	if path == "" {
		path = "/usr/local/bin/kubectl"
	}
	if !filepath.IsAbs(path) {
		return finish("kubectl requires a configured absolute executable path.", false)
	}
	dir, err := os.MkdirTemp("", "atlas-command-")
	if err != nil {
		return finish("Could not prepare the kubectl discovery cache.", false)
	}
	defer os.RemoveAll(dir)
	args := append(target.Overrides, "--cache-dir="+dir)
	args = append(args, commandProcessArgs(req, spec)...)
	cmd := exec.CommandContext(ctx, path, args...)
	// kuberc aliases/default flags must not change the validated command.
	// Leave trusted kubeconfig credential providers and cert paths intact.
	cmd.Env = append(os.Environ(), "KUBECONFIG="+target.Kubeconfig, "KUBECTL_KUBERC=false", "KUBERC=off")
	cmd.WaitDelay = time.Second
	cmd.Stdin = strings.NewReader(stdin)
	started := make(chan struct{})
	stdout := commandPipe{run: &run, channel: "stdout", remaining: commandOutputLimit, started: started, withhold: commandSecretOutput(spec, stdin)}
	stderr := commandPipe{run: &run, channel: "stderr", remaining: commandTraceLimit, started: started, base: target.Base}
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if stream != nil {
		run.step(commandStep{"Client dispatch", "Dispatching the validated arguments to the configured kubectl executable.", "info", nil})
	}
	spawn := time.Now()
	if err = cmd.Start(); err != nil {
		if parent.Err() != nil {
			return finish(commandContextMessage(parent), false)
		}
		return finish("Could not start the configured kubectl executable.", false)
	}
	if stream != nil {
		ms := time.Since(spawn).Milliseconds()
		run.step(commandStep{"kubectl process started", "The operating system started kubectl.", "ok", &ms})
	}
	close(started)
	err = cmd.Wait() // joins both pipe writers before inspecting their state
	if code := cmd.ProcessState.ExitCode(); code >= 0 {
		exitCode = &code
	}
	if ctx.Err() == nil {
		stdout.flushTail()
		stderr.flushTail()
	}
	if run.count == 0 {
		run.step(commandStep{"Request trace", "No recognizable Kubernetes HTTP round trips were reported by this kubectl invocation.", "info", nil})
	} else if run.count > commandMaxTrace {
		run.step(commandStep{"Request trace", fmt.Sprintf("The result retains the last %d of %d observed requests.", commandMaxTrace, run.count), "info", nil})
	}
	switch {
	case run.exceeded:
		return finish("Command exceeded the output or trace limit; further output withheld.", false)
	case parent.Err() != nil:
		return finish(commandContextMessage(parent), false)
	case err != nil:
		if run.lastStatus >= 400 {
			return finish(fmt.Sprintf("kubectl failed. The last observed HTTP response was %d.", run.lastStatus), false)
		}
		if exitCode != nil {
			return finish(fmt.Sprintf("kubectl exited with code %d.", *exitCode), false)
		}
		return finish("kubectl did not exit successfully.", false)
	}
	return finish("kubectl exited successfully.", true)
}

// A streaming HTTP request is expected to stay open. Apply the route's
// five-minute process deadline rather than the standard eight-second HTTP
// timeout to watches/follows, waits, rollouts and noninteractive remote exec.
func commandProcessArgs(req commandRequest, spec commandSpec) []string {
	args := spec.argv(req)
	if spec.legacy || len(spec.native) == 0 {
		return args
	}
	long := spec.native[0] == "wait" || spec.native[0] == "exec" || spec.native[0] == "rollout" && len(spec.native) > 1 && spec.native[1] == "status"
	for _, arg := range spec.native {
		if arg == "--" {
			break
		}
		switch arg {
		case "--watch=true", "--watch-only=true", "--follow=true":
			long = true
		}
	}
	if long {
		// Modify only an injected global flag, never a user/remote argument.
		for i, arg := range args {
			if !strings.HasPrefix(arg, "--") {
				break
			}
			if strings.HasPrefix(arg, "--request-timeout=") {
				args[i] = "--request-timeout=0"
				break
			}
		}
	}
	return args
}

func commandContextMessage(ctx context.Context) string {
	if ctx.Err() == context.DeadlineExceeded {
		return "Command timed out."
	}
	return "Command canceled."
}

type commandObservation struct {
	mu         sync.Mutex
	ctx        context.Context
	stream     *commandStream
	stop       func()
	output     strings.Builder
	steps      []commandTimedStep
	traceStart int
	count      int
	lastStatus int
	exceeded   bool
}

func (r *commandObservation) step(s commandStep) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.stepLocked(s)
}

func (r *commandObservation) stepLocked(s commandStep) {
	now := time.Now().UTC()
	t := commandTimedStep{commandStep: s, At: &now}
	r.steps = append(r.steps, t)
	r.stream.send(commandFrame{Type: "step", Step: &t})
}

func (r *commandObservation) trace(s commandStep, status int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.count == 0 {
		r.traceStart = len(r.steps)
	} else if r.count >= commandMaxTrace {
		copy(r.steps[r.traceStart:], r.steps[r.traceStart+1:])
		r.steps = r.steps[:len(r.steps)-1]
	}
	r.count++
	r.lastStatus = status
	r.stepLocked(s)
}

func (r *commandObservation) limitLocked() {
	if !r.exceeded {
		r.exceeded = true
		r.stop()
	}
}

func (r *commandObservation) text(channel, text string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(text) > commandOutputLimit-r.output.Len() {
		r.limitLocked()
		return
	}
	if !r.exceeded {
		r.output.WriteString(text)
		r.stream.send(commandFrame{Type: "output", Stream: channel, Text: text})
	}
}

// os/exec gives each pipe a single writer. Only publish complete lines (or
// the last unterminated line on process exit), so chunk boundaries cannot
// split a credential marker from the remainder of its line.
type commandPipe struct {
	run       *commandObservation
	channel   string
	remaining int
	started   <-chan struct{}
	base      *url.URL
	tail      []byte
	redactor  commandRedactor
	withhold  bool
	notified  bool
}

func (p *commandPipe) Write(b []byte) (int, error) {
	<-p.started
	n := len(b)
	if n > p.remaining {
		p.run.mu.Lock()
		p.run.limitLocked()
		p.run.mu.Unlock()
		p.remaining = 0
		return n, nil
	}
	p.remaining -= n
	for len(b) > 0 {
		if p.run.ctx != nil && p.run.ctx.Err() != nil {
			return n, nil
		}
		i := bytes.IndexByte(b, '\n')
		if i < 0 {
			p.tail = append(p.tail, b...)
			break
		}
		line := append(p.tail, b[:i]...)
		p.line(strings.TrimSuffix(string(line), "\r"), "\n")
		p.tail = line[:0]
		b = b[i+1:]
	}
	return n, nil
}

func (p *commandPipe) flushTail() {
	if len(p.tail) > 0 {
		p.line(string(p.tail), "")
		p.tail = nil
	}
}

func (p *commandPipe) line(line, ending string) {
	if p.withhold {
		if !p.notified {
			p.run.text(p.channel, "[Secret output withheld]\n")
			p.notified = true
		}
		return
	}
	if p.channel == "stderr" {
		if s, code, ok := commandTraceLine(line, p.base); ok {
			p.run.trace(s, code)
			return
		}
		if p.run.stream == nil {
			return
		}
		var ok bool
		if line, ok = commandStderr(line); !ok {
			return
		}
	}
	if text := p.redactor.line(line) + ending; text != "" {
		p.run.text(p.channel, text)
	}
}
