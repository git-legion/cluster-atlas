package api

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode"

	"cluster-atlas/internal/cluster"
	"k8s.io/client-go/tools/remotecommand"
)

// A deliberately small in-memory line editor and command dispatcher. It
// neither interprets shell syntax nor accesses the filesystem, network or OS.
func demoTerminal(ctx context.Context, t cluster.TerminalTarget, streams remotecommand.StreamOptions) (int, error) {
	matches := false
	for _, p := range demoMetricPods {
		if p.namespace == t.Namespace && p.name == t.Pod && (t.UID == "" || t.UID == p.uid) {
			matches = true
			break
		}
	}
	if !matches || t.Container != "api" || t.Pod == demoBackoffPod {
		return 0, cluster.TerminalError("Demo fixture: select a running catalog Pod and its api container.")
	}
	const prompt = "demo$ "
	if _, err := fmt.Fprintf(streams.Stdout, "Demo fixture: simulated %s terminal in %s/%s (%s). No commands run on a host or cluster.\r\nType help for fixture commands.\r\n%s", t.Shell, t.Namespace, t.Pod, t.Container, prompt); err != nil {
		return 0, err
	}
	in, out := bufio.NewReader(streams.Stdin), bufio.NewWriter(streams.Stdout)
	var line []rune
	var overflow, afterCR bool
	for {
		r, _, err := in.ReadRune()
		if err != nil {
			if err == io.EOF {
				return 0, nil
			}
			return 0, err
		}
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		if r == '\n' && afterCR {
			afterCR = false
			continue
		}
		afterCR = r == '\r'
		switch r {
		case '\r', '\n':
			out.WriteString("\r\n")
			if overflow {
				out.WriteString("Demo fixture: line too long.\r\n")
			} else if msg, exit, code := demoCommand(t, string(line)); exit {
				out.WriteString("exit\r\n")
				return code, out.Flush()
			} else {
				out.WriteString(msg)
			}
			line, overflow = line[:0], false
			out.WriteString(prompt)
		case '\b', '\x7f':
			if len(line) > 0 && !overflow {
				line = line[:len(line)-1]
				out.WriteString("\b \b")
			}
		case '\x03':
			line, overflow = line[:0], false
			out.WriteString("^C\r\n" + prompt)
		case '\x04':
			if len(line) == 0 {
				out.WriteString("exit\r\n")
				return 0, out.Flush()
			}
		default:
			if unicode.IsPrint(r) {
				if len(line) < 1024 {
					line = append(line, r)
					out.WriteRune(r)
				} else {
					overflow = true
				}
			}
		}
		if in.Buffered() == 0 {
			if err := out.Flush(); err != nil {
				return 0, err
			}
		}
	}
}

func demoCommand(t cluster.TerminalTarget, line string) (output string, exit bool, code int) {
	args := strings.Fields(line)
	if len(args) == 0 {
		return
	}
	switch args[0] {
	case "help":
		output = "Fixture commands: help, echo, pwd, ls, hostname, whoami, clear, exit [0-255]\r\n"
	case "echo":
		output = strings.Join(args[1:], " ") + "\r\n"
	case "pwd":
		output = "/app\r\n"
	case "ls":
		output = "catalog  config\r\n"
	case "hostname":
		output = t.Pod + "\r\n"
	case "whoami":
		output = "demo\r\n"
	case "clear":
		output = "\x1b[2J\x1b[H"
	case "exit":
		if len(args) == 1 {
			return "", true, 0
		}
		if len(args) == 2 {
			if n, err := strconv.ParseUint(args[1], 10, 8); err == nil {
				return "", true, int(n)
			}
		}
		output = "Usage: exit [0-255]\r\n"
	default:
		output = "Demo fixture: unknown command; type help.\r\n"
	}
	return
}
