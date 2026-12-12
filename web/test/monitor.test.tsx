// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Monitor } from '../src/Monitor';
import { DEMO, makeIndex, type Resource } from '../src/model';

const pod = (name = 'web', namespace = 'one', uid = 'first'): Resource => ({
  id: `Pod/${namespace}/${name}`, name, namespace, kind: 'Pod', apiVersion: 'v1', labels: {}, status: 'Running',
  manifest: { metadata: { uid }, spec: { containers: [{ name: 'app', ports: [{ containerPort: 8080 }, { containerPort: 443 }] }, { name: 'sidecar' }] },
    status: { conditions: [{ type: 'Ready', status: 'True' }] } },
});
const service: Resource = { ...pod('edge'), kind: 'Service', id: 'Service/one/edge', status: 'Available',
  manifest: { spec: { type: 'LoadBalancer', ports: [{ port: 80 }, { port: 443 }] }, status: { loadBalancer: { ingress: [{ hostname: 'edge.example.test' }] } } } };
const props = (resources: Resource[] = [pod()], context = 'test/ctx', namespace = '') => ({
  resources, index: makeIndex({ nodes: resources, edges: [], warnings: [], updatedAt: '' }), namespace, context, onSelect: vi.fn(), onFocus: vi.fn(),
});
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
function deferredFetch() {
  const pending: ((res: Response) => void)[] = [];
  const fetch = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(resolve => pending.push(resolve)));
  vi.stubGlobal('fetch', fetch);
  return { fetch, send: (i: number, response: Response) => act(async () => pending[i](response)) };
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const expandPod = () => click(/^web one/);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('supports keyboard tabs, local data search, pagination, scope, and resource actions', () => {
  const all = [...Array.from({ length: 11 }, (_, i) => pod(`web${i}`)), pod('elsewhere', 'two'), service,
    { ...pod('route'), kind: 'Ingress', apiVersion: 'networking.k8s.io/v1' }, { ...pod('global', ''), kind: 'IngressClass', apiVersion: 'networking.k8s.io/v1' }];
  const p = props(all, 'ctx', 'one');
  render(<Monitor {...p} partial/>);
  expect(screen.getAllByRole('listitem')).toHaveLength(10);
  expect(screen.queryByText('elsewhere')).toBeNull();
  click('Next monitor page');
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'web3 ready' } });
  click(/^web3 /); click('Inspect resource'); click('Focus connections');
  expect(p.onSelect).toHaveBeenCalledWith(all[3].id);
  expect(p.onFocus).toHaveBeenCalledWith(all[3].id);
  fireEvent.keyDown(screen.getByRole('tab', { name: 'Pods' }), { key: 'ArrowRight' });
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Services' }));
  expect(screen.getByText('Unknown · limited inventory')).toBeTruthy();
  click(/^edge /);
  const published = screen.getByRole('link', { name: /https:\/\/edge\.example\.test/ });
  expect(published.getAttribute('rel')).toBe('noopener noreferrer');
  fireEvent.keyDown(document.activeElement!, { key: 'End' });
  // Keyboard activation stays available even if a resource action moved focus.
  fireEvent.click(screen.getByRole('tab', { name: 'Network' }));
  expect(screen.getByText('route')).toBeTruthy();
  expect(screen.queryByText('global')).toBeNull();
});

it('sends no read until opened, targets selected containers/previous and drops stale logs', async () => {
  const { fetch, send } = deferredFetch();
  const view = render(<Monitor {...props([pod('web'), pod('second')])}/>);
  expandPod();
  expect(fetch).not.toHaveBeenCalled();
  click('Pod logs');
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('/api/pod-logs?context=test%2Fctx&namespace=one&name=web&container=app&previous=false');
  expect(init.method).toBe('GET');
  fireEvent.change(screen.getByLabelText('Container'), { target: { value: 'sidecar' } });
  expect(init.signal?.aborted).toBe(true);
  fireEvent.click(screen.getByLabelText('Previous instance'));
  expect(fetch.mock.calls[2][0]).toContain('&container=sidecar&previous=true');
  await send(2, json({ text: '<img src=x onerror=alert(1)>', truncated: true }));
  await send(0, json({ text: 'STALE', truncated: false }));
  expect(screen.queryByText('STALE')).toBeNull();
  expect(screen.getByText('<img src=x onerror=alert(1)>').tagName).toBe('PRE');
  expect(screen.getByText(/Log tail received · Truncated/)).toBeTruthy();
  click('Refresh logs');
  click(/^second one/);
  expect(fetch.mock.calls[3][1].signal?.aborted).toBe(true);
  expect(screen.queryByLabelText('Container log text')).toBeNull();
  await send(3, json({ text: 'wrong pod', truncated: false }));
  expandPod(); click('Pod logs');
  view.rerender(<Monitor {...props([pod('web', 'one', 'replacement')])}/>);
  expect(fetch.mock.calls[4][1].signal?.aborted).toBe(true);
  expect(screen.queryByRole('region', { name: 'Log viewer' })).toBeNull();
  expandPod(); click('Pod logs');
  view.rerender(<Monitor {...props([pod()], 'another', 'one')}/>);
  expect(fetch.mock.calls[5][1].signal?.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('polls only after completion, supports stopping follow, cancels on close and times out', async () => {
  vi.useFakeTimers();
  const { fetch, send } = deferredFetch();
  render(<Monitor {...props()}/>);
  expandPod(); click('Pod logs');
  fireEvent.click(screen.getByLabelText('Follow every 5 s'));
  act(() => vi.advanceTimersByTime(6000));
  expect(fetch).toHaveBeenCalledTimes(1);
  await send(0, json({ text: 'line', truncated: false }));
  act(() => vi.advanceTimersByTime(5000));
  expect(fetch).toHaveBeenCalledTimes(2);
  await send(1, json({ text: 'new line', truncated: false }));
  expect(screen.queryByText('line')).toBeNull();
  fireEvent.click(screen.getByLabelText('Follow every 5 s'));
  act(() => vi.advanceTimersByTime(6000));
  expect(fetch).toHaveBeenCalledTimes(2);
  click('Refresh logs');
  act(() => vi.advanceTimersByTime(20000));
  expect(fetch.mock.calls[2][1].signal?.aborted).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('timed out');
  click('Refresh logs');
  click('Close reader');
  expect(fetch.mock.calls[3][1].signal?.aborted).toBe(true);
  act(() => vi.advanceTimersByTime(30000));
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each([['Pod', pod()], ['Service', service]] as const)('previews %s root responses as text only and invalidates on port, scheme and scope', async (kind, n) => {
  const { fetch, send } = deferredFetch();
  const view = render(<Monitor {...props([n])}/>);
  click(new RegExp(`^${n.name} one`)); click('Response preview');
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Port'), { target: { value: '443' } });
  click('Read response');
  expect(fetch.mock.calls[0][0]).toBe(`/api/workload-response?context=test%2Fctx&namespace=one&name=${n.name}&kind=${kind}&port=443&scheme=https`);
  fireEvent.change(screen.getByLabelText('Scheme'), { target: { value: 'http' } });
  expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  click('Read response');
  await send(0, json({ text: 'stale response', status: 200, contentType: 'text/plain', truncated: false }));
  await send(1, json({ text: '<b>body</b>', status: 404, contentType: 'text/html', truncated: true }));
  expect(screen.queryByText('stale response')).toBeNull();
  const pre = screen.getByLabelText('Response body (plain text)');
  expect(pre.innerHTML).toBe('&lt;b&gt;body&lt;/b&gt;');
  expect(screen.getByText(/HTTP 404 · text\/html · Truncated/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Port'), { target: { value: kind === 'Pod' ? '8080' : '80' } });
  expect(screen.queryByLabelText('Response body (plain text)')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
  click('Read response');
  view.rerender(<Monitor {...props([n], 'test/ctx', 'other')}/>);
  expect(fetch.mock.calls[2][1].signal?.aborted).toBe(true);
  expect(screen.queryByRole('region', { name: 'HTTP response preview' })).toBeNull();
});

it('labels demo reads and error recovery; makes no requests to published hosts', async () => {
  const { fetch, send } = deferredFetch();
  render(<Monitor {...props([pod(), service], DEMO)}/>);
  expandPod(); click('Simulated logs');
  expect(within(screen.getByRole('region', { name: 'Log viewer' })).getByText('Simulated')).toBeTruthy();
  await send(0, json({ error: 'Logs unavailable for this container.' }, 403));
  expect(screen.getByRole('alert').textContent).toBe('Logs unavailable for this container.');
  fireEvent.click(screen.getByRole('tab', { name: 'Services' }));
  click(/^edge /); click('Simulated response preview'); click('Read simulated response');
  expect(fetch.mock.calls.map(c => c[0])).toEqual([
    '/api/pod-logs?context=__demo__&namespace=one&name=web&container=app&previous=false',
    '/api/workload-response?context=__demo__&namespace=one&name=edge&kind=Service&port=80&scheme=http',
  ]);
});
