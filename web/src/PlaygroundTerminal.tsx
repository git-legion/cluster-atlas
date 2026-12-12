import { useLayoutEffect, useRef, useState } from 'react';
import type { Terminal, IDisposable } from '@xterm/xterm';
import { Plug, SquareTerminal, Unplug } from 'lucide-react';
import { DEMO, object } from './model';
import '@xterm/xterm/css/xterm.css';

type Props = { context: string; namespace: string; pod: string; container: string; shell: string; unavailable: string; uid?: string; autoConnect?: boolean };
type Status = { mode: 'idle' | 'opening' | 'ready' | 'ended' | 'error'; message: string };
const idle: Status = { mode: 'idle', message: 'Disconnected' };
const opening: Status = { mode: 'opening', message: 'Connecting…' };

// autoConnect is an initial action for a terminal mounted by an explicit click,
// never a policy to (re)connect in response to a snapshot or a later prop change.
export function PlaygroundTerminal({ context, namespace, pod, container, shell, unavailable, uid, autoConnect }: Props) {
  const key = JSON.stringify([context, namespace, pod, container, shell, uid]);
  const [attempt, setAttempt] = useState<{ key: string } | null>(() => autoConnect && !unavailable ? { key } : null);
  const [status, setStatus] = useState<Status>(() => attempt ? opening : idle);
  const host = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!attempt) return;
    if (attempt.key !== key || unavailable) { setAttempt(null); setStatus(idle); return; }
    // Keep keyboard focus here while opening; transfer it to xterm on ready
    // only if the user hasn't moved to a different control in the meantime.
    button.current?.focus();
    let active = true, finished = false, ready = false;
    let term: Terminal | undefined, socket: WebSocket | undefined, timer: number;
    const listeners: IDisposable[] = [];
    const release = () => {
      ready = false;
      window.clearTimeout(timer);
      listeners.splice(0).forEach(l => l.dispose());
      if (term) term.options.disableStdin = true;
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        if (socket.readyState < WebSocket.CLOSING) socket.close();
      }
    };
    const end = (mode: 'ended' | 'error', message: string) => {
      if (!active || finished) return;
      finished = true; release(); setStatus({ mode, message });
    };
    const send = (frame: object) => {
      if (!active || !ready || socket?.readyState !== WebSocket.OPEN) return;
      try { socket.send(JSON.stringify(frame)); }
      catch { end('error', 'Could not send terminal data. Connect again when ready.'); }
    };
    const pageHide = () => { end('ended', 'Disconnected on navigation'); setAttempt(null); };
    window.addEventListener('pagehide', pageHide);
    timer = window.setTimeout(() => end('error', 'Connection timed out. Check Pod availability and exec permission.'), 30000);
    // Let a synchronous unmount or StrictMode effect replay cancel this launch
    // before it imports the emulator, much less opens a socket.
    void Promise.resolve().then(async () => {
      if (!active || finished) return;
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import('@xterm/xterm'), import('@xterm/addon-fit'),
      ]);
      if (!active || finished || !host.current) return;
      term = new Terminal({
        disableStdin: true, screenReaderMode: true, cursorBlink: false, scrollback: 1000,
        fontFamily: 'Consolas, "Liberation Mono", monospace', fontSize: 13,
        theme: { background: '#14201e', foreground: '#e5f3e8', cursor: '#b3efc0', selectionBackground: '#365e50' },
        linkHandler: { activate: () => { /* Remote output is not a navigation surface. */ } },
      });
      const fit = new FitAddon();
      term.loadAddon(fit); term.open(host.current);
      if (term.textarea) {
        term.textarea.setAttribute('aria-label', `Terminal input for ${pod}/${container}. Shift Escape returns to session controls.`);
        term.textarea.setAttribute('autocomplete', 'off');
      }
      term.attachCustomKeyEventHandler(event => {
        if (event.key !== 'Escape' || !event.shiftKey) return true;
        if (event.type === 'keydown') { event.preventDefault(); button.current?.focus(); }
        return false;
      });
      fit.fit();
      listeners.push(term.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows })),
        term.onData(data => {
          // The server accepts 32 KiB JSON frames. Even control characters
          // expanded to six-byte escapes fit in 4K chunks; keep Unicode pairs intact.
          for (let start = 0; start < data.length;) {
            let end = Math.min(start + 4096, data.length);
            if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
            send({ type: 'input', data: data.slice(start, end) });
            start = end;
          }
        }));
      const refit = () => { if (active && !finished) fit.fit(); };
      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(refit);
        observer.observe(host.current); listeners.push({ dispose: () => observer.disconnect() });
      } else {
        window.addEventListener('resize', refit);
        listeners.push({ dispose: () => window.removeEventListener('resize', refit) });
      }
      const url = new URL('/api/playground/terminal', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.search = new URLSearchParams({ context, namespace, pod, container, shell }).toString();
      if (uid !== undefined) url.searchParams.set('uid', uid);
      socket = new WebSocket(url.toString());
      socket.onmessage = event => {
        if (!active || finished || !term) return;
        try {
          const msg = object(JSON.parse(event.data));
          if (msg.type === 'ready') {
            ready = true; window.clearTimeout(timer); term.options.disableStdin = false;
            send({ type: 'resize', cols: term.cols, rows: term.rows });
            setStatus({ mode: 'ready', message: context === DEMO ? 'Connected to simulation' : 'Connected to container' });
            if (document.activeElement === button.current) term.focus();
          } else if (msg.type === 'output' && typeof msg.data === 'string') term.write(msg.data);
          else if (msg.type === 'exit' && typeof msg.code === 'number') end(msg.code === 0 ? 'ended' : 'error', `Shell exited with code ${msg.code}.`);
          else if (msg.type === 'error' && typeof msg.message === 'string') end('error', msg.message);
          else end('error', 'Invalid terminal frame received.');
        } catch { end('error', 'Unreadable terminal frame received.'); }
      };
      socket.onerror = () => end('error', 'Connection failed. Check exec access, Pod availability, and the selected shell.');
      socket.onclose = () => end('ended', 'Connection closed without a shell exit status.');
    }).catch(() => end('error', 'Cannot open the terminal.'));
    return () => {
      active = false; release(); term?.dispose();
      window.removeEventListener('pagehide', pageHide);
    };
  }, [attempt, key, context, namespace, pod, container, shell, uid, unavailable]);

  const connecting = status.mode === 'opening' || status.mode === 'ready', demo = context === DEMO;
  return <section className="pg-card" aria-label="In-Pod terminal">
    <header className="pg-head"><span className="pg-icon"><SquareTerminal/></span><div><div className="pg-kicker">Container session</div><h2>In-Pod terminal</h2></div>
      <span className="pg-tag">{demo ? 'Simulated shell' : 'Interactive TTY'}</span></header>
    <p>{demo ? 'Demo shell simulation. Nothing runs in a real container.' : 'Runs a real shell inside the selected container with its permissions. Input goes directly to that shell, not to the Kubernetes command console.'}</p>
    <div className="pg-session-tools">
      <button ref={button} type="button" className={`pg-btn ${connecting ? '' : 'pg-primary'}`} disabled={!!unavailable}
        onClick={() => {
          if (connecting) { setAttempt(null); setStatus(idle); }
          else { setStatus(opening); setAttempt({ key }); }
        }}>{connecting ? <Unplug aria-hidden="true"/> : <Plug aria-hidden="true"/>}{connecting ? 'Disconnect' : demo ? 'Connect demo shell' : 'Connect terminal'}</button>
      <span className="pg-status" role="status" data-error={status.mode === 'error'}>{status.message}</span>
    </div>
    {unavailable && <p className="pg-notice">{unavailable}</p>}
    {attempt && <><p className="pg-hint">Session target: <code>{namespace}/{pod}:{container}</code> · <code>{shell}</code>. Press <kbd>Shift</kbd> + <kbd>Esc</kbd> to return to session controls.</p>
      <div className="pg-terminal-shell"><div ref={host} className="pg-terminal" role="group" aria-label="Interactive terminal"/></div></>}
  </section>;
}
