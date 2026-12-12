// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Playground } from '../src/Playground';
import { DEMO, makeIndex, type Resource } from '../src/model';

const pod = (name = 'web', namespace = 'shop', uid = 'first'): Resource => ({
  id: `Pod/${namespace}/${name}`, name, namespace, kind: 'Pod', apiVersion: 'v1', labels: {}, status: 'Ready',
  manifest: { metadata: { uid }, spec: { containers: [{ name: 'app' }, { name: 'sidecar' }] }, status: { phase: 'Running' } },
});
const event = (reason: string): Resource => ({ ...pod('event'), id: reason, kind: 'Event', apiVersion: 'events.k8s.io/v1',
  manifest: { type: 'Warning', reason, regarding: { kind: 'Pod', name: 'web' } } });
const props = (nodes: Resource[] = [pod()], namespace = '', context = 'team/one') => ({
  index: makeIndex({ nodes, edges: [], warnings: [], updatedAt: '' }), context, namespace, phase: 'live', updatedAt: '2026-10-10T00:00:00Z', warnings: [] as string[],
});
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name, exact: true }));
const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const button = (name: string) => screen.getByRole('button', { name, exact: true }) as HTMLButtonElement;
const output = () => screen.getByLabelText('Kubernetes command output');
const result = (output = 'result', ok = true) => ({ output, ok, simulated: false,
  steps: [{ label: 'API response', detail: ok ? 'HTTP 200' : 'HTTP 403', status: ok ? 'ok' : 'error', durationMs: 0 }] });
function needsFetch() {
  const pending: ((res: Response) => void)[] = [];
  const fetch = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(resolve => pending.push(resolve)));
  vi.stubGlobal('fetch', fetch);
  return { fetch, send: (i: number, data: unknown, status = 200) => act(async () => pending[i](new Response(JSON.stringify(data), { status }))) };
}
class FakeSocket {
  static OPEN = 1; static CLOSING = 2; static instances: FakeSocket[] = [];
  readyState = 1;
  constructor(public url: string) { FakeSocket.instances.push(this); }
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null; onerror: (() => void) | null = null;
  send = vi.fn(); close = vi.fn(() => { this.readyState = 3; });
  frame(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(data) })); }
}
const mocks = vi.hoisted(() => ({ terms: [] as any[], fit: vi.fn(), stopInputs: vi.fn(), stopResize: vi.fn(), stopObserver: vi.fn() }));
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  cols = 90; rows = 24;
  constructor(public options: object) { mocks.terms.push(this); }
  dispose = vi.fn(); write = vi.fn(); open = vi.fn(); loadAddon = vi.fn(); focus = vi.fn();
  input?: (data: string) => void; resized?: (size: object) => void;
  key?: (e: KeyboardEvent) => boolean;
  onData(fn: (data: string) => void) { this.input = fn; return { dispose: mocks.stopInputs }; }
  onResize(fn: (size: object) => void) { this.resized = fn; return { dispose: mocks.stopResize }; }
  attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) { this.key = fn; }
} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit = mocks.fit; } }));
beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('ResizeObserver', class { observe = vi.fn(); disconnect = mocks.stopObserver; });
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('Unexpected request'); }));
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers();
  FakeSocket.instances = []; mocks.terms.length = 0;
});

it('keeps global scope authoritative, updates event evidence without polling, and tolerates missing or partial inventory', () => {
  const notRunning: Resource = { ...pod('pending'), status: 'Pending', manifest: { status: { phase: 'Pending' } } };
  const view = render(<Playground {...props([notRunning, pod('other', 'elsewhere'), event('BackOff')], 'shop')} warnings={['Cannot list Services']}/>);
  expect(screen.queryByLabelText('Playground namespace')).toBeNull();
  expect(screen.queryByText(/other · Ready/)).toBeNull();
  expect(screen.getByText('BackOff')).toBeTruthy();
  expect(screen.getByText(/Inventory may be partial/)).toBeTruthy();
  expect(button('Connect terminal').disabled).toBe(true);
  expect(button('Run kubectl get pods').disabled).toBe(false);
  const node: Resource = { ...pod('node', ''), id: 'node', kind: 'Node', manifest: { status: { conditions: [{ type: 'Ready', status: 'False' }] } } };
  const ns: Resource = { ...pod('shop', ''), id: 'ns', kind: 'Namespace', manifest: { status: { phase: 'Active' } } };
  view.rerender(<Playground {...props([pod(), node, ns, event('Scheduled')], 'shop')}/>);
  expect(screen.queryByText('BackOff')).toBeNull();
  expect(screen.getByText('Scheduled')).toBeTruthy();
  expect(screen.getByText('0 ready · 1 not ready')).toBeTruthy(); expect(screen.getByText('Active')).toBeTruthy();
  expect(button('Connect terminal').disabled).toBe(false);
  view.rerender(<Playground {...props([], '', DEMO)} phase="error" updatedAt=""/>);
  expect(screen.getByText('Offline demo · simulated')).toBeTruthy();
  expect(button('Connect demo shell').disabled).toBe(true);
  expect(button('Read log tail').disabled).toBe(true);
  expect(button('Run kubectl get pods').disabled).toBe(true);
  expect(screen.getByLabelText('Playground namespace')).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled(); expect(FakeSocket.instances).toHaveLength(0);
});

it('sends typed commands as scoped POSTs, exposes server stages, cancels and drops stale runs', async () => {
  const { fetch, send } = needsFetch();
  const nodes = [pod(), pod('worker', 'west')];
  const view = render(<Playground {...props(nodes)}/>);
  choose('Kubernetes command', 'kubectl get pods -n wrong'); click('Run');
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('/api/playground/command');
  expect(init).toMatchObject({ method: 'POST', mode: 'same-origin', headers: { 'X-Atlas-Action': 'playground', 'Content-Type': 'application/json' } });
  expect(JSON.parse(String(init.body))).toEqual({ context: 'team/one', namespace: 'shop', command: 'kubectl get pods -n wrong' });
  await send(0, { error: 'Namespace must match.' }, 400);
  expect(output().textContent).toBe('Namespace must match.');
  click('Run kubectl get svc');
  await send(1, result('<script>plain text</script>', false), 403);
  expect(output().children).toHaveLength(0); expect(output().textContent).toBe('<script>plain text</script>');
  const flow = within(screen.getByRole('region', { name: 'Command flow' }));
  expect(flow.getByText('Measured: 0 ms')).toBeTruthy();
  expect(flow.getByRole('listitem').getAttribute('data-tone')).toBe('error');
  click('Run kubectl get pods'); click('Cancel');
  expect(fetch.mock.calls[2][1].signal?.aborted).toBe(true);
  await send(2, result('stale')); expect(output().textContent).toContain('Server completion is unknown');
  choose('Command history', '1'); expect(output().textContent).toBe('Namespace must match.');
  click('Run kubectl get pods'); choose('Playground namespace', 'west');
  expect(fetch.mock.calls[3][1].signal?.aborted).toBe(true);
  expect((screen.getByLabelText('Command history') as HTMLSelectElement).disabled).toBe(true);
  await send(3, result('stale')); expect(screen.queryByText('stale')).toBeNull();
  click('Run kubectl get pods'); view.unmount(); expect(fetch.mock.calls[4][1].signal?.aborted).toBe(true);
});

it('bounds history in memory, labels simulations and keeps final measured stages on a long trace', async () => {
  const store = vi.spyOn(Storage.prototype, 'setItem');
  try {
    const { send } = needsFetch();
    render(<Playground {...props([pod()], '', DEMO)}/>);
    const starter = button('Run kubectl get pods');
    for (let i = 0; i < 13; i++) {
      fireEvent.click(starter);
      await send(i, { ...result(`${i}`), simulated: true, steps: Array.from({ length: 51 }, (_, n) =>
        ({ label: `Stage ${n}`, detail: 'Fixture', status: 'info', durationMs: n })) });
    }
    const h = screen.getByLabelText('Command history') as HTMLSelectElement;
    expect(h.options).toHaveLength(12); expect(h.options[11].value).toBe('2');
    expect(screen.getByText('Simulated trace')).toBeTruthy(); expect(screen.getByText('Stage 50')).toBeTruthy();
    expect(screen.queryByText(/^Measured:/)).toBeNull();
    click('Clear history'); expect(h.disabled).toBe(true);
    expect(store).not.toHaveBeenCalled();
  } finally { store.mockRestore(); }
});

it('reads logs only on demand; follows without overlap, aborts on UID replacement, and never retransmits old output', async () => {
  vi.useFakeTimers();
  const { fetch, send } = needsFetch();
  const view = render(<Playground {...props()}/>);
  choose('Playground container', 'sidecar'); click('Read log tail');
  expect(fetch.mock.calls[0][0]).toBe('/api/pod-logs?context=team%2Fone&namespace=shop&name=web&container=sidecar');
  fireEvent.click(screen.getByLabelText('Follow every 5 s'));
  act(() => vi.advanceTimersByTime(6000)); expect(fetch).toHaveBeenCalledTimes(1);
  await send(0, { text: '<img src=x>', truncated: true });
  expect(screen.getByLabelText('Container log text').children).toHaveLength(0);
  act(() => vi.advanceTimersByTime(5000)); expect(fetch).toHaveBeenCalledTimes(2);
  view.rerender(<Playground {...props([pod('web', 'shop', 'replacement')])}/>);
  expect(fetch.mock.calls[1][1].signal?.aborted).toBe(true);
  await send(1, { text: 'STALE' }); expect(screen.queryByText('STALE')).toBeNull();
  act(() => vi.advanceTimersByTime(30000)); expect(fetch).toHaveBeenCalledTimes(2);
  click('Read log tail'); await send(2, { text: 'new tail' });
  click('Refresh logs'); click('Close log tail'); expect(fetch.mock.calls[3][1].signal?.aborted).toBe(true);
  click('Read log tail'); act(() => vi.advanceTimersByTime(20000));
  expect(screen.getByRole('alert').textContent).toContain('timed out');
  expect(fetch.mock.calls[4][1].signal?.aborted).toBe(true);
});

async function connect() {
  const n = FakeSocket.instances.length;
  click('Connect terminal');
  await waitFor(() => expect(FakeSocket.instances).toHaveLength(n + 1));
  return FakeSocket.instances[n];
}
it('gates TTY I/O on ready, fits/resizes, and disconnects without reconnecting when the target changes', async () => {
  const p = props([pod(), pod('worker')]);
  const view = render(<StrictMode><Playground {...p}/></StrictMode>);
  expect(FakeSocket.instances).toHaveLength(0);
  const ws = await connect(), term = mocks.terms[0];
  const url = new URL(ws.url);
  expect(url.pathname).toBe('/api/playground/terminal');
  expect(url.host).toBe(location.host); expect(url.protocol).toBe('ws:');
  expect(Object.fromEntries(url.searchParams)).toEqual({ context: 'team/one', namespace: 'shop', pod: 'web', container: 'app', shell: 'sh' });
  term.input('early'); expect(ws.send).not.toHaveBeenCalled();
  ws.frame({ type: 'ready' }); term.input('ls\r'); term.resized({ cols: 120, rows: 30 });
  expect(ws.send.mock.calls.map(c => JSON.parse(c[0]))).toEqual([
    { type: 'resize', cols: 90, rows: 24 }, { type: 'input', data: 'ls\r' }, { type: 'resize', cols: 120, rows: 30 },
  ]);
  const paste = '\x00'.repeat(4095) + '🌍' + 'x'.repeat(20000);
  term.input(paste);
  const chunks = ws.send.mock.calls.slice(3).map(c => c[0] as string);
  expect(chunks.every(f => new TextEncoder().encode(f).length <= 32768)).toBe(true);
  expect(chunks.map(f => JSON.parse(f).data).join('')).toBe(paste);
  ws.frame({ type: 'output', data: '\x1b[32mHello' }); expect(term.write).toHaveBeenCalledWith('\x1b[32mHello');
  expect(term.key(new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true }))).toBe(false);
  expect(document.activeElement).toBe(button('Disconnect'));
  view.rerender(<StrictMode><Playground {...props([pod('aaa'), pod(), pod('worker'), event('Update')])}/></StrictMode>);
  expect(ws.close).not.toHaveBeenCalled(); expect(FakeSocket.instances).toHaveLength(1);
  choose('Terminal shell', 'bash');
  expect(ws.close).toHaveBeenCalledOnce(); expect(term.dispose).toHaveBeenCalledOnce(); expect(mocks.stopObserver).toHaveBeenCalledOnce();
  expect(ws.onmessage).toBeNull(); expect(mocks.stopInputs).toHaveBeenCalledOnce(); expect(mocks.stopResize).toHaveBeenCalledOnce();
  expect(FakeSocket.instances).toHaveLength(1);
  const ws2 = await connect(); expect(new URL(ws2.url).searchParams.get('shell')).toBe('bash');
  choose('Playground container', 'sidecar'); expect(ws2.close).toHaveBeenCalledOnce();
  const ws3 = await connect(); choose('Playground Pod', pod('worker').id); expect(ws3.close).toHaveBeenCalledOnce();
  const ws4 = await connect();
  view.rerender(<StrictMode><Playground {...props([pod('worker', 'shop', 'replaced')])}/></StrictMode>);
  expect(ws4.close).toHaveBeenCalledOnce(); expect(FakeSocket.instances).toHaveLength(4);
  const ws5 = await connect(); click('Disconnect'); expect(ws5.close).toHaveBeenCalledOnce();
  const ws6 = await connect(); view.unmount(); expect(ws6.close).toHaveBeenCalledOnce();
});

it('keeps remote exit/error distinct and never reopens a session on failure or navigation', async () => {
  render(<Playground {...props()}/>);
  const ws = await connect();
  ws.frame({ type: 'error', message: 'Kubernetes denied create pods/exec.' });
  expect(screen.getByText('Kubernetes denied create pods/exec.')).toBeTruthy(); expect(ws.close).toHaveBeenCalledOnce();
  const ws2 = await connect(); ws2.frame({ type: 'ready' }); ws2.frame({ type: 'exit', code: 127 });
  expect(screen.getByText('Shell exited with code 127.')).toBeTruthy();
  const ws3 = await connect(); act(() => window.dispatchEvent(new Event('pagehide')));
  expect(ws3.close).toHaveBeenCalledOnce(); expect(FakeSocket.instances).toHaveLength(3);
  expect(screen.queryByLabelText('Interactive terminal')).toBeNull();
});
