package cluster

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/util/httpstream"
	"k8s.io/apimachinery/pkg/util/httpstream/spdy"
	stream "k8s.io/apimachinery/pkg/util/remotecommand"
)

// Use client-go's authenticated HTTP transport for the POST and Go's
// context-cancellable HTTP/1 upgrade. The stock SPDY dialer performs a bare
// http.ReadResponse on its socket; a peer that accepts but never replies can
// otherwise pin a session slot even after the browser disconnects.
type terminalUpgrade struct {
	base   http.RoundTripper
	conn   *terminalConn
	status int
	stop   func() bool
}

type terminalConn struct {
	net.Conn
	body io.ReadWriteCloser // includes any stream bytes buffered during upgrade
}

func (c *terminalConn) Read(p []byte) (int, error)  { return c.body.Read(p) }
func (c *terminalConn) Write(p []byte) (int, error) { return c.body.Write(p) }
func (c *terminalConn) Close() error                { return c.body.Close() }

func (u *terminalUpgrade) RoundTrip(req *http.Request) (*http.Response, error) {
	var conn net.Conn
	trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) { conn = info.Conn }}
	r := req.Clone(httptrace.WithClientTrace(req.Context(), trace))
	r.Header.Set("Connection", "Upgrade")
	r.Header.Set("Upgrade", spdy.HeaderSpdy31)
	resp, err := u.base.RoundTrip(r)
	if err != nil {
		return nil, err
	}
	u.status = resp.StatusCode
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = resp.Body.Close()
		return nil, httpStatus(resp.StatusCode)
	}
	body, ok := resp.Body.(io.ReadWriteCloser)
	protocol := resp.Header.Get(httpstream.HeaderProtocolVersion)
	if conn == nil || !ok || !strings.EqualFold(resp.Header.Get("Upgrade"), spdy.HeaderSpdy31) ||
		(protocol != stream.StreamProtocolV4Name && protocol != stream.StreamProtocolV5Name) {
		_ = resp.Body.Close()
		return nil, errors.New("unsupported Kubernetes terminal stream")
	}
	u.conn = &terminalConn{Conn: conn, body: body}
	u.stop = context.AfterFunc(req.Context(), func() { _ = conn.Close() })
	resp.Body = http.NoBody // ownership transferred to the SPDY connection
	return resp, nil
}

func (u *terminalUpgrade) NewConnection(_ *http.Response) (httpstream.Connection, error) {
	return spdy.NewClientConnectionWithPings(u.conn, 5*time.Second)
}

func (u *terminalUpgrade) close() {
	if u.stop != nil {
		u.stop()
		_ = u.conn.Close()
	}
}
