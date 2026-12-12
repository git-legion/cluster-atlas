package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"cluster-atlas/internal/cluster"
	"github.com/gorilla/websocket"
	"k8s.io/client-go/tools/remotecommand"
)

const (
	terminalFrame        = 32 << 10
	terminalSessions     = 4
	terminalWriteTimeout = 5 * time.Second
)

type terminalRunner func(context.Context, cluster.TerminalTarget, remotecommand.StreamOptions) (int, error)

func (a *App) registerTerminal() {
	a.mux.Handle("GET /api/playground/terminal", a.terminalHandler(cluster.PodTerminal))
}

// Require the browser's serialized origin, matching the actual TLS state and
// loopback Host including port. Never trust proxy headers, null or no Origin.
func playgroundOrigin(r *http.Request) bool {
	if site := r.Header.Get("Sec-Fetch-Site"); site == "cross-site" || site == "same-site" {
		return false
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	origins := r.Header.Values("Origin")
	if len(origins) != 1 || !strings.EqualFold(origins[0], scheme+"://"+r.Host) {
		return false
	}
	u, err := url.Parse(origins[0])
	if err != nil || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || !strings.EqualFold(u.Host, r.Host) {
		return false
	}
	return strings.EqualFold(u.Hostname(), "localhost") || net.ParseIP(u.Hostname()).IsLoopback()
}

func terminalSelection(r *http.Request) (cluster.TerminalTarget, bool) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	t := cluster.TerminalTarget{Context: q.Get("context"), Namespace: q.Get("namespace"), Pod: q.Get("pod"), Container: q.Get("container"), Shell: q.Get("shell"), UID: q.Get("uid")}
	if err != nil || !t.Valid() {
		return t, false
	}
	for key, v := range q {
		switch key {
		case "context", "namespace", "pod", "container", "shell", "uid":
		default:
			return t, false
		}
		if len(v) != 1 || v[0] == "" {
			return t, false
		}
	}
	return t, true
}

func (a *App) terminalHandler(run terminalRunner) http.HandlerFunc {
	slots := make(chan struct{}, terminalSessions)
	up := websocket.Upgrader{CheckOrigin: playgroundOrigin, HandshakeTimeout: terminalWriteTimeout}
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || !playgroundOrigin(r) {
			fail(w, http.StatusForbidden, "Open the terminal directly in Cluster Atlas.")
			return
		}
		if !websocket.IsWebSocketUpgrade(r) {
			fail(w, http.StatusBadRequest, "A WebSocket connection is required.")
			return
		}
		t, ok := terminalSelection(r)
		if !ok {
			fail(w, http.StatusBadRequest, "Select a context, namespace, Pod, container and shell (sh or bash).")
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			fail(w, http.StatusTooManyRequests, "All terminal sessions are in use.")
			return
		}
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		if t.Context == Demo {
			a.serveTerminal(r, ws, t, demoTerminal)
		} else {
			a.serveTerminal(r, ws, t, run)
		}
	}
}

var (
	errTerminalInput    = errors.New("Invalid terminal input frame.")
	errTerminalFlood    = errors.New("Terminal input exceeded the session buffer.")
	errTerminalConnect  = errors.New("Timed out connecting to the Pod terminal.")
	errTerminalLifetime = errors.New("The terminal session reached its time limit.")
)

func (a *App) serveTerminal(r *http.Request, ws *websocket.Conn, t cluster.TerminalTarget, run terminalRunner) {
	parent, stop := a.monitorContext(r)
	defer stop()
	bounded, end := context.WithTimeoutCause(parent, 30*time.Minute, errTerminalLifetime)
	defer end()
	ctx, cancel := context.WithCancelCause(bounded)
	defer cancel(nil)
	timer := time.AfterFunc(20*time.Second, func() { cancel(errTerminalConnect) })
	defer timer.Stop()
	s := &terminalSession{ctx: ctx, conn: ws, cancel: cancel, timer: timer, input: make(chan string, 16), size: make(chan remotecommand.TerminalSize, 1)}
	ws.SetReadLimit(terminalFrame)
	// A browser answers pings even when no keystrokes are sent.
	touch := func(string) error { return ws.SetReadDeadline(time.Now().Add(75 * time.Second)) }
	_ = touch("")
	ws.SetPongHandler(touch)
	go s.readFrames()
	go s.keepalive()
	code, err := run(ctx, t, remotecommand.StreamOptions{Stdin: s, Stdout: s, Tty: true, TerminalSizeQueue: s})
	s.finish(code, err)
}

type terminalFrameIn struct {
	Type string  `json:"type"`
	Data *string `json:"data"`
	Cols *uint16 `json:"cols"`
	Rows *uint16 `json:"rows"`
}

func (s *terminalSession) readFrames() {
	for {
		kind, p, err := s.conn.ReadMessage()
		if err != nil {
			s.cancel(nil)
			return
		}
		var f terminalFrameIn
		d := json.NewDecoder(bytes.NewReader(p))
		d.DisallowUnknownFields()
		if kind != websocket.TextMessage || !utf8.Valid(p) || d.Decode(&f) != nil || d.Decode(&struct{}{}) != io.EOF {
			s.cancel(errTerminalInput)
			return
		}
		switch {
		case f.Type == "input" && f.Data != nil && f.Cols == nil && f.Rows == nil:
			if *f.Data == "" {
				continue
			}
			select {
			case <-s.ctx.Done():
				return
			case s.input <- *f.Data:
			default:
				s.cancel(errTerminalFlood)
				return
			}
		case f.Type == "resize" && f.Data == nil && f.Cols != nil && f.Rows != nil && *f.Cols > 0 && *f.Rows > 0:
			// Single producer; while Kubernetes is busy keep only the latest size.
			select {
			case <-s.size:
			default:
			}
			s.size <- remotecommand.TerminalSize{Width: *f.Cols, Height: *f.Rows}
		default:
			s.cancel(errTerminalInput)
			return
		}
	}
}

func (s *terminalSession) keepalive() {
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-tick.C:
			if s.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(terminalWriteTimeout)) != nil {
				s.cancel(nil)
				return
			}
		}
	}
}
