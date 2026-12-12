// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HomeConsole } from '../src/HomeConsole';
import { DEMO, type Resource } from '../src/model';

const pod = (name = 'web-a', namespace = 'shop', uid = 'pod-a', state = 'running'): Resource => ({
  id: `Pod/${namespace}/${name}`, name, namespace, kind: 'Pod', apiVersion: 'v1', labels: { app: 'web' }, status: 'Ready',
  manifest: { metadata: { uid }, spec: { containers: [{ name: 'app' }, { name: 'sidecar' }] },
    status: { phase: 'Running', containerStatuses: [{ name: 'app', state: { [state]: {} } }, { name: 'sidecar', state: { running: {} } }] } },
});
const deployment: Resource = { ...pod('web'), id: 'deployment', kind: 'Deployment', apiVersion: 'apps/v1', manifest: { metadata: { uid: 'deploy-uid' } } };
const nodes = [deployment, pod(), pod('worker', 'elsewhere', 'elsewhere-uid'), pod('web-z', 'shop', 'rogue')];
const props = (resources = nodes, namespace = 'shop', context = 'team/one') => ({ context, namespace, resources });
const stamp = '2026-12-10T12:05:00Z';
const member = { name: 'web-a', uid: 'pod-a', containers: ['app', 'sidecar'] };
const sample = (uid = 'pod-a', pods = [member]) => ({
  uid, simulated: false, observedAt: stamp, metricAt: stamp, cpuMilli: 123, memoryBytes: 64 * 2 ** 20,
  measuredPods: pods.length, podCount: pods.length, events: [], pods,
});
const select = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name, { exact: true }), { target: { value } });
const button = (name: string) => screen.getByRole('button', { name, exact: true }) as HTMLButtonElement;
const click = (name: string) => fireEvent.click(button(name));
const advance = (n: number) => act(() => { vi.advanceTimersByTime(n); });
function setup(resources = nodes, namespace = 'shop', context = 'team/one') {
  const pending: ((res: Response) => void)[] = [];
  const fetch = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(resolve => pending.push(resolve)));
  vi.stubGlobal('fetch', fetch); vi.stubGlobal('WebSocket', FakeSocket);
  const view = render(<HomeConsole {...props(resources, namespace, context)}/>);
  return { view, fetch, send: (i: number, data: unknown, status = 200) =>
    act(async () => pending[i](new Response(JSON.stringify(data), { status }))) };
}
class FakeSocket {
  static OPEN = 1; static CLOSING = 2; static instances: FakeSocket[] = [];
  readyState = 1; close = vi.fn(); send = vi.fn();
  constructor(public url: string) { FakeSocket.instances.push(this); }
}
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  options = {}; onData = () => ({ dispose: vi.fn() }); onResize = this.onData;
  open = vi.fn(); dispose = vi.fn(); loadAddon = vi.fn(); attachCustomKeyEventHandler = vi.fn();
} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit = vi.fn(); } }));
afterEach(() => { cleanup(); FakeSocket.instances = []; vi.unstubAllGlobals(); vi.useRealTimers(); });

it('shows actual charts on landing, samples only one namespaced workload at 5 or 10 s, and leaves logs/exec off', async () => {
  vi.useFakeTimers();
  const { fetch, send } = setup();
  expect(screen.getByRole('link', { name: 'Logs' }).getAttribute('href')).toBe('#home-logs');
  expect(screen.getByRole('link', { name: 'Terminal' }).getAttribute('href')).toBe('#home-terminal');
  for (const name of ['CPU usage', 'Memory usage', 'Activity per poll']) expect(screen.getByRole('region', { name, exact: true })).toBeTruthy();
  expect(screen.queryByRole('option', { name: /worker/ })).toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/telemetry?context=team%2Fone&namespace=shop&kind=Pod&name=web-a&uid=pod-a']);
  await send(0, sample());
  expect(screen.getByRole('slider', { name: 'Inspect CPU usage' }).getAttribute('aria-valuetext')).toContain('123 mCPU');
  expect(screen.getByRole('slider', { name: 'Inspect Memory usage' }).getAttribute('aria-valuetext')).toContain('64 MiB');
  advance(4999); expect(fetch).toHaveBeenCalledTimes(1); advance(1); await send(1, sample());
  select('Refresh interval', '10000'); await send(2, sample()); advance(9999); expect(fetch).toHaveBeenCalledTimes(3);
  advance(1); expect(fetch).toHaveBeenCalledTimes(4); expect(fetch.mock.calls.every(([u]) => u.startsWith('/api/telemetry?'))).toBe(true);
  expect(FakeSocket.instances).toHaveLength(0);
  select('Monitored workload', deployment.id);
  expect(fetch.mock.calls[3][1].signal?.aborted).toBe(true); expect(screen.queryByRole('slider')).toBeNull();
  expect(fetch.mock.calls[4][0]).toContain('&kind=Deployment&name=web&uid=deploy-uid');
  await send(4, sample('deploy-uid')); expect(screen.getByRole('slider', { name: 'Inspect CPU usage' })).toBeTruthy();
  expect(button('Read & follow logs').disabled).toBe(true);
});

it('uses only confirmed Deployment members, pins log reads to Pod UID, and discards stale tails and samples on source or scope changes', async () => {
  vi.useFakeTimers();
  const { view, fetch, send } = setup();
  select('Monitored workload', deployment.id); await send(1, sample('deploy-uid'));
  const source = screen.getByLabelText('Container source') as HTMLSelectElement;
  expect([...source.options].map(o => o.textContent)).toEqual(['Choose a Pod / container', 'web-a / app', 'web-a / sidecar']);
  select('Container source', '["pod-a","app"]');
  expect(screen.queryByRole('slider')).toBeNull(); await send(2, sample('deploy-uid'));
  click('Read & follow logs'); await send(3, sample('deploy-uid'));
  expect(fetch.mock.calls[4][0]).toBe('/api/pod-logs?context=team%2Fone&namespace=shop&name=web-a&container=app&uid=pod-a');
  await send(4, { text: '<img> first source\n' });
  expect(screen.getByLabelText('Telemetry log tail').textContent).toBe('<img> first source\n');
  advance(5000); await send(5, sample('deploy-uid')); // second tail in flight
  select('Container source', '["pod-a","sidecar"]');
  expect(fetch.mock.calls[6][1].signal?.aborted).toBe(true); expect(screen.queryByRole('slider')).toBeNull();
  await send(6, { text: 'STALE' }); expect(screen.queryByText('STALE')).toBeNull(); expect(screen.queryByLabelText('Telemetry log tail')).toBeNull();
  await send(7, sample('deploy-uid')); advance(5000); await send(8, sample('deploy-uid'));
  expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/pod-logs'))).toHaveLength(2);
  click('Read & follow logs'); await send(9, sample('deploy-uid'));
  view.rerender(<HomeConsole {...props([deployment, pod('web-a', 'shop', 'replacement')])}/>);
  expect(fetch.mock.calls[10][1].signal?.aborted).toBe(true);
  await send(10, { text: 'OLD POD' });
  expect(screen.queryByRole('slider')).toBeNull(); expect(button('Read & follow logs').disabled).toBe(true);
  expect(button('Connect terminal').disabled).toBe(true); expect(screen.queryByText('OLD POD')).toBeNull();
  view.rerender(<HomeConsole {...props(nodes, 'elsewhere', 'team/two')}/>);
  expect(fetch.mock.calls[11][1].signal?.aborted).toBe(true);
  expect(fetch.mock.calls[12][0]).toContain('context=team%2Ftwo&namespace=elsewhere&kind=Pod&name=worker&uid=elsewhere-uid');
  await send(11, sample('deploy-uid')); expect(screen.queryByText('123 mCPU')).toBeNull();
  expect(FakeSocket.instances).toHaveLength(0);
});

it('executes only after Connect and tears down the actual terminal on container, eligibility, workload UID and context changes', async () => {
  const { view } = setup();
  const connect = async () => {
    const n = FakeSocket.instances.length; click('Connect terminal');
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(n + 1));
    return FakeSocket.instances[n];
  };
  expect(FakeSocket.instances).toHaveLength(0);
  const ws = await connect(), url = new URL(ws.url);
  expect(url.pathname).toBe('/api/playground/terminal');
  expect(Object.fromEntries(url.searchParams)).toEqual({ context: 'team/one', namespace: 'shop', pod: 'web-a', container: 'app', shell: 'sh' });
  view.rerender(<HomeConsole {...props([pod('aaa', 'shop', 'new-first'), ...nodes])}/>);
  expect(ws.close).not.toHaveBeenCalled();
  select('Container source', '["pod-a","sidecar"]'); expect(ws.close).toHaveBeenCalledOnce();
  select('Terminal shell', 'bash'); const ws2 = await connect(); expect(new URL(ws2.url).searchParams.get('shell')).toBe('bash');
  view.rerender(<HomeConsole {...props([pod('web-a', 'shop', 'new-uid')])}/>);
  expect(ws2.close).toHaveBeenCalledOnce(); expect(screen.queryByLabelText('Interactive terminal')).toBeNull();
  const ws3 = await connect(); view.rerender(<HomeConsole {...props([pod('web-a', 'shop', 'new-uid', 'waiting')])}/>);
  expect(ws3.close).toHaveBeenCalledOnce(); expect(button('Connect terminal').disabled).toBe(true);
  select('Container source', '["new-uid","sidecar"]'); const ws4 = await connect();
  view.rerender(<HomeConsole {...props(nodes, 'shop', DEMO)}/>);
  expect(ws4.close).toHaveBeenCalledOnce(); expect(FakeSocket.instances).toHaveLength(4);
  expect(button('Connect demo shell')).toBeTruthy(); expect(screen.getByText(/Demo · simulated/)).toBeTruthy();
});

it('performs no reads for empty/unsupported scopes and can pin a UID reported by the demo server when absent from inventory', async () => {
  const { view, fetch, send } = setup(nodes, '');
  expect(fetch).not.toHaveBeenCalled();
  view.rerender(<HomeConsole {...props([{ ...pod(), apiVersion: 'example.com/v1' }])}/>);
  expect(screen.getByText(/No Pods or Deployments visible/)).toBeTruthy(); expect(fetch).not.toHaveBeenCalled();
  view.rerender(<HomeConsole {...props([pod('web-a', 'shop', '')], 'shop', DEMO)}/>);
  await send(0, { ...sample(), simulated: true });
  select('Container source', '["pod-a","app"]');
  expect(fetch.mock.calls[1][0]).toContain('uid=pod-a'); expect(button('Connect demo shell').disabled).toBe(false);
  await send(1, { ...sample(), simulated: true });
  expect(fetch.mock.calls.every(([url]) => url.startsWith('/api/telemetry'))).toBe(true);
  expect(FakeSocket.instances).toHaveLength(0);
});

it('retires telemetry, the log tail, and terminal eligibility when a UID disappears before the inventory catches up', async () => {
  vi.useFakeTimers();
  const { send, fetch } = setup();
  await send(0, sample()); click('Read & follow logs'); await send(1, sample()); await send(2, { text: 'old output' });
  advance(5000); await send(3, { error: 'Selected workload UID no longer exists.' }, 404);
  expect(screen.queryByRole('slider')).toBeNull(); expect(screen.queryByText('old output')).toBeNull();
  expect(button('Read & follow logs').disabled).toBe(true); expect(button('Connect terminal').disabled).toBe(true);
  await send(4, { error: 'Selected workload UID no longer exists.' }, 404);
  expect(screen.getByText('Selected workload UID no longer exists.')).toBeTruthy();
  expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/pod-logs'))).toHaveLength(1);
});
