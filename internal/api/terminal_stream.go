package api

import (
	"context"
	"errors"
	"io"
	"sync"
	"time"
	"unicode/utf8"

	"cluster-atlas/internal/cluster"
	"github.com/gorilla/websocket"
	"k8s.io/client-go/tools/remotecommand"
)

type terminalSession struct {
	ctx    context.Context
	cancel context.CancelCauseFunc
	timer  *time.Timer
	conn   *websocket.Conn
	input  chan string
	size   chan remotecommand.TerminalSize
	unread string // consumed only by the upstream stdin copier

	// stdin, stdout and resize are driven by separate client-go goroutines.
	// Only the holder may write a data frame or change write deadlines.
	mu            sync.Mutex
	ready, closed bool
	pending       []byte // up to three bytes of an unfinished UTF-8 rune
}

type terminalEvent struct {
	Type    string `json:"type"`
	Data    string `json:"data,omitempty"`
	Code    *int   `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

func (s *terminalSession) sendLocked(event terminalEvent) error {
	_ = s.conn.SetWriteDeadline(time.Now().Add(terminalWriteTimeout))
	if err := s.conn.WriteJSON(event); err != nil {
		s.cancel(nil)
		return io.ErrClosedPipe
	}
	return nil
}

// client-go starts its stream copiers only after negotiation AND creation of
// the Kubernetes streams. Thus a quiet shell gets ready on its first stdin
// read or resize wait; an RBAC denial or failed upgrade never emits ready.
func (s *terminalSession) readyLocked() error {
	if s.closed || s.ctx.Err() != nil {
		return io.ErrClosedPipe
	}
	if !s.ready {
		if !s.timer.Stop() {
			return io.ErrClosedPipe
		}
		if err := s.sendLocked(terminalEvent{Type: "ready"}); err != nil {
			return err
		}
		s.ready = true
	}
	return nil
}

func (s *terminalSession) started() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.readyLocked() == nil
}

func (s *terminalSession) Read(p []byte) (int, error) {
	if !s.started() {
		return 0, io.EOF
	}
	if len(p) == 0 {
		return 0, nil
	}
	if s.unread == "" {
		select {
		case <-s.ctx.Done():
			return 0, io.EOF
		case s.unread = <-s.input:
		}
	}
	n := copy(p, s.unread)
	s.unread = s.unread[n:]
	return n, nil
}

func (s *terminalSession) Next() *remotecommand.TerminalSize {
	if !s.started() {
		return nil
	}
	select {
	case <-s.ctx.Done():
		return nil
	case size := <-s.size:
		return &size
	}
}

func (s *terminalSession) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.readyLocked(); err != nil {
		return 0, err
	}
	for n := 0; n < len(p); {
		const chunk = 8 << 10
		end := min(n+chunk, len(p))
		b := append(s.pending, p[n:end]...)
		cut := len(b)
		for i := max(0, len(b)-(utf8.UTFMax-1)); i < len(b); i++ {
			if !utf8.FullRune(b[i:]) {
				cut = i
				break
			}
		}
		if cut != 0 {
			if err := s.sendLocked(terminalEvent{Type: "output", Data: string(b[:cut])}); err != nil {
				return n, err
			}
		}
		s.pending = append(s.pending[:0], b[cut:]...)
		n = end
	}
	return len(p), nil
}

func (s *terminalSession) finish(code int, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	cause := context.Cause(s.ctx)
	if cause != nil && errors.Is(cause, context.Canceled) {
		return // browser closed or service stopped
	}
	if s.ready && len(s.pending) > 0 {
		_ = s.sendLocked(terminalEvent{Type: "output", Data: "\uFFFD"})
	}
	var safe cluster.TerminalError
	switch {
	case cause == errTerminalConnect || cause == errTerminalLifetime || cause == errTerminalInput || cause == errTerminalFlood:
		_ = s.sendLocked(terminalEvent{Type: "error", Message: cause.Error()})
	case errors.As(err, &safe):
		_ = s.sendLocked(terminalEvent{Type: "error", Message: safe.Error()})
	case err != nil || !s.ready:
		_ = s.sendLocked(terminalEvent{Type: "error", Message: "The terminal connection failed."})
	default:
		_ = s.sendLocked(terminalEvent{Type: "exit", Code: &code})
	}
	_ = s.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(terminalWriteTimeout))
}
