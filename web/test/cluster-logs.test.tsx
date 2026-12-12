// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClusterLogs } from '../src/ClusterLogs';
import { chronological, logInventory, MAX_EVENTS, MAX_LINE_CHARS, MAX_LOGS, podLine, tailDelta } from '../src/cluster-log-data';
import { CONCURRENCY, INTERVAL, ROUND_SIZE, TIMEOUT } from '../src/cluster-log-poller';
import { DEMO, makeIndex, type Dict, type Resource } from '../src/model';

function res(kind: string, name: string, apiVersion: string, uid: string, namespace = 'shop', manifest: Dict = {}): Resource {
  return { kind, name, apiVersion, id: JSON.stringify([apiVersion, namespace, kind, name]), namespace, status: '', labels: {},
    manifest: { metadata: { uid, name, namespace }, ...manifest } };
}
const pod = (name = 'web', id = 'p', ns = 'shop', spec: Dict = { containers: [{ name: 'app' }] }) => res('Pod', name, 'v1', id, ns, { spec });
const controller = (x: Resource) => ({ kind: x.kind, name: x.name, apiVersion: x.apiVersion, uid: (x.manifest.metadata as Dict).uid, controller: true });
const stamp = '2026-03-01T04:05:06.123456789Z';
function event(name: string, ref: Dict, fields: Dict = {}, api = 'events.k8s.io/v1', ns = 'shop') {
  return res('Event', name, api, `ev-${name}`, ns, { regarding: ref, eventTime: stamp, type: 'Normal', reason: 'Updated', ...fields });
}
const ref = (kind = 'Service', name = 'web', apiVersion = 'v1', namespace = 'shop') => ({ kind, name, namespace, apiVersion });
const idx = (...nodes: Resource[]) => makeIndex({ nodes, edges: [], updatedAt: '', warnings: [] });
const props = { context: 'team/one', namespace: '', index: idx(), partial: false, loaded: true };
const requests: { q: URLSearchParams; init: RequestInit; resolve: (r: Response) => void; reject: () => void }[] = [];
let respectAbort = true;
beforeEach(() => {
  vi.useFakeTimers(); respectAbort = true;
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    const parsed = new URL(url, 'http://local');
    expect(parsed.pathname).toBe('/api/pod-logs');
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    requests.push({ q: parsed.searchParams, init, resolve, reject: abort });
    if (respectAbort) init.signal!.addEventListener('abort', abort, { once: true });
  })));
});
const send = async (i: number, body: unknown, status = 200) =>
  act(async () => requests[i].resolve(new Response(JSON.stringify(body), { status })));
const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
function visible(yes: boolean) {
  Object.defineProperty(document, 'hidden', { value: !yes, configurable: true });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
}
afterEach(async () => {
  cleanup(); await act(async () => requests.forEach(r => r.reject())); requests.length = 0;
  Reflect.deleteProperty(document, 'hidden'); vi.unstubAllGlobals(); vi.useRealTimers();
});

it('attributes a Pod only through verified same-namespace controller identities, including the ReplicaSet chain', () => {
  const p = pod(), d = res('Deployment', 'catalog', 'apps/v1', 'd'), rs = res('ReplicaSet', 'web-rs', 'apps/v1', 'rs');
  (p.manifest.metadata as Dict).ownerReferences = [controller(rs)];
  (rs.manifest.metadata as Dict).ownerReferences = [controller(d)];
  let info = logInventory(idx(p, d, rs), '');
  expect([...info.streams.values()][0].owner).toBe('Deployment/catalog');
  (rs.manifest.metadata as Dict).ownerReferences = [{ ...controller(d), uid: 'old-deployment' }];
  expect([...logInventory(idx(p, d, rs), '').streams.values()][0].owner).toBe('ReplicaSet/web-rs');
  for (const bad of [{ ...controller(rs), controller: false }, { ...controller(rs), uid: 'old' }, { ...controller(rs), apiVersion: 'custom.io/v1' }]) {
    (p.manifest.metadata as Dict).ownerReferences = [bad];
    expect([...logInventory(idx(p, d, rs), '').streams.values()][0].owner).toBe('');
  }
  (p.manifest.metadata as Dict).ownerReferences = [controller(rs)];
  const otherRs = res('ReplicaSet', rs.name, 'apps/v1', 'rs', 'other');
  info = logInventory(idx(p, otherRs, d), '');
  expect([...info.streams.values()][0].owner).toBe('');
});

it('uses actual Event subjects, observation/creation clocks, API group and series counts; never state-change guesses', () => {
  const service = event('svc', ref(), { series: { count: 6, lastObservedTime: '2026-03-02T03:04:05Z' }, note: 'unprojected' });
  const core = { ...service, id: 'alternate', apiVersion: 'v1', manifest: { ...service.manifest, series: undefined,
    regarding: undefined, involvedObject: ref() } };
  const events = [service, core, event('dep', ref('Deployment', 'app', 'apps/v1')),
    event('ep', ref('EndpointSlice', 'endpoints', 'discovery.k8s.io/v1')),
    event('impersonator', ref('Deployment', 'custom', 'custom.io/v1')), event('pod', ref('Pod')),
    event('job', ref('Job', 'import', 'batch/v1')), event('missing', ref(), { eventTime: 'invalid' }),
    event('created', ref('ConfigMap'), { eventTime: '', metadata: { creationTimestamp: stamp } }),
    event('cluster', ref('Node', 'worker', 'v1', ''), {}, 'v1', 'default'),
    event('foreign', ref('Service', 'wrong-namespace', 'v1', 'other')),
    event('fake-event', ref(), {}, 'custom.io/v1')];
  const data = logInventory(idx(...events, pod()), 'shop');
  expect(data.missingTime).toBe(1);
  expect(data.events.map(r => r.category).sort()).toEqual(['deployment', 'network', 'other', 'other', 'podEvent', 'service', 'workload']);
  expect(data.events.at(-1)).toMatchObject({ category: 'service', clock: 'Event time', at: '2026-03-02T03:04:05Z',
    source: 'Service/web', message: 'Normal · Updated · 6 occurrences' });
  expect(data.events.find(r => r.source === 'ConfigMap/web')?.clock).toBe('Event created');
  expect(logInventory(idx(...events), '').events.find(r => r.source === 'Node/worker')?.namespace).toBe('Cluster-scoped');
  expect(JSON.stringify(data.events)).not.toContain('unprojected');
});

it('recovers only the new suffix of an overlapping read without collapsing repeated identical occurrences', () => {
  const a = `${stamp} same`, b = `${stamp} other`;
  const old = tailDelta(undefined, `${b}\n${a}\n${a}\n`);
  expect(old.lines).toEqual([b, a, a]);
  expect(tailDelta(old.fingerprint, `${a}\n${a}\n${a}\n${b}\n`).lines).toEqual([a, b]);
  expect(tailDelta(old.fingerprint, `${b}\n${a}\n${a}\n`).lines).toEqual([]);
  expect(tailDelta(old.fingerprint, `rotated\n`).gap).toBe(true);
  expect(tailDelta(undefined, 'two blanks\n\n\n').lines).toEqual(['two blanks', '', '']);
  const stream = [...logInventory(idx(pod()), '').streams.values()][0];
  const early = podLine(`${stamp} a`, stream, stamp, 1), late = podLine(`${stamp.replace('789', '790')} b`, stream, stamp, 2);
  expect(chronological(early, late)).toBeLessThan(0);
  expect(podLine('x'.repeat(8000), stream, stamp, 3)).toMatchObject({ at: stamp, clock: 'Read time', message: 'x'.repeat(MAX_LINE_CHARS) + '… [line clipped]' });
});

it('rotates all eligible sources fairly with bounded concurrency, including init, ephemeral and sidecar containers', async () => {
  const pods = Array.from({ length: 10 }, (_, i) => pod(`p${i}`, `uid-${i}`, i % 2 ? 'books' : 'shop'));
  pods.push(pod('multi', 'multi-uid', 'books', { containers: [{ name: 'app' }, { name: 'sidecar' }], initContainers: [{ name: 'init' }], ephemeralContainers: [{ name: 'debug' }] }));
  const view = render(<ClusterLogs {...props} index={idx(...pods)}/>);
  expect(requests).toHaveLength(CONCURRENCY);
  const drained = async (round: number) => {
    for (let i = round * ROUND_SIZE; i < (round + 1) * ROUND_SIZE; i++) {
      expect(requests.length - i).toBeLessThanOrEqual(CONCURRENCY);
      expect(Object.fromEntries(requests[i].q)).toMatchObject({ context: 'team/one', namespace: expect.any(String), uid: expect.any(String), container: expect.any(String) });
      expect(requests[i].init).toMatchObject({ method: 'GET', cache: 'no-store', credentials: 'same-origin' });
      await send(i, { text: `${stamp} line-${i}` });
    }
  };
  await drained(0); await tick(INTERVAL - 1); expect(requests).toHaveLength(ROUND_SIZE);
  // Equivalent fresh snapshots should never reset the rotating cursor.
  view.rerender(<ClusterLogs {...props} index={idx(...pods)}/>); await tick(1); await drained(1);
  await tick(INTERVAL);
  expect(new Set(requests.slice(0, 14).map(r => r.q.toString())).size).toBe(14);
  expect(requests.slice(0, 14).filter(r => r.q.get('name') === 'multi').map(r => r.q.get('container'))).toEqual(['app', 'sidecar', 'init', 'debug']);
});

it('hides replaced UIDs immediately, aborts removed reads and ignores late replies across scopes and unmount', async () => {
  respectAbort = false;
  const book = pod('web', 'b', 'books'), shop = pod(), nodes = idx(shop, book, pod('missing', '', 'shop'), res('Pod', 'fake', 'custom.io/v1', 'f'));
  const view = render(<ClusterLogs {...props} index={nodes} namespace="shop" loaded={false}/>);
  expect(requests).toHaveLength(0);
  view.rerender(<ClusterLogs {...props} index={nodes} namespace="shop"/>);
  expect(requests).toHaveLength(1);
  expect(Object.fromEntries(requests[0].q)).toEqual({ context: 'team/one', namespace: 'shop', name: 'web', container: 'app', uid: 'p' });
  expect(screen.getByText(/1 Pod\(s\) skipped/)).toBeTruthy();
  await send(0, { text: 'old-uid-output' }); await tick(INTERVAL);
  view.rerender(<ClusterLogs {...props} index={idx(pod('web', 'new'), book)} namespace="shop"/>);
  expect(requests[1].init.signal?.aborted).toBe(true); expect(screen.queryByText('old-uid-output')).toBeNull();
  await send(1, { text: 'late' }); await tick(INTERVAL);
  expect(requests[2].q.get('uid')).toBe('new');
  view.rerender(<ClusterLogs {...props} index={nodes} namespace="books"/>);
  expect(requests[2].init.signal?.aborted).toBe(true);
  expect(requests[3].q.get('namespace')).toBe('books'); await send(2, { text: 'late' });
  await send(3, { text: 'old-context-output' }); await tick(INTERVAL);
  view.rerender(<ClusterLogs {...props} context="team/two" index={nodes} namespace="books"/>);
  expect(requests[4].init.signal?.aborted).toBe(true); expect(screen.queryByText('old-context-output')).toBeNull();
  expect(requests[5].q.get('context')).toBe('team/two'); await send(4, { text: 'late' });
  expect(screen.queryByText('late')).toBeNull(); view.unmount(); expect(requests[5].init.signal?.aborted).toBe(true);
  await tick(TIMEOUT * 2); expect(requests).toHaveLength(6);
});

it('freezes incoming lines and Event series on pause, filters both layouts, and cancels while hidden', async () => {
  const e = event('one', ref(), { reason: 'Synced' }), nodes = idx(pod(), e);
  const view = render(<ClusterLogs {...props} context={DEMO} index={nodes}/>);
  expect(screen.getByText('Simulated demo')).toBeTruthy();
  await send(0, { text: `${stamp} hello` }); await tick(INTERVAL);
  fireEvent.click(screen.getByRole('button', { name: 'Pause logs' }));
  expect(requests[1].init.signal?.aborted).toBe(true);
  view.rerender(<ClusterLogs {...props} context={DEMO} index={idx(pod(), event('one', ref(), { reason: 'Next' }))}/>);
  expect(screen.getByText('Normal · Synced')).toBeTruthy(); expect(screen.queryByText('Normal · Next')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Grouped' }));
  expect(screen.getByRole('region', { name: 'Pod logs feed' })).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox', { name: 'Log category' }), { target: { value: 'service' } });
  expect(screen.queryByText('hello')).toBeNull();
  expect(within(screen.getByRole('region', { name: 'Service events feed' })).getByText('Service/web')).toBeTruthy();
  visible(false); visible(true); await tick(INTERVAL * 3); expect(requests).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Resume logs' }));
  expect(screen.getByText('Normal · Next')).toBeTruthy(); expect(requests).toHaveLength(3);
  visible(false); expect(requests[2].init.signal?.aborted).toBe(true);
  await tick(INTERVAL * 2); expect(requests).toHaveLength(3); visible(true); expect(requests).toHaveLength(4);
});

it('surfaces and recovers from timeout, bad data, RBAC, partial inventory, gaps, truncation and empty tails', async () => {
  render(<ClusterLogs {...props} index={idx(pod())} partial/>);
  expect(screen.getByText(/Partial snapshot/)).toBeTruthy();
  await tick(TIMEOUT); expect(screen.getByText(/Read timed out/)).toBeTruthy();
  await tick(INTERVAL); await send(1, { text: `${stamp} first`, truncated: true });
  expect(screen.getByText(/Truncated tails: 1/)).toBeTruthy(); expect(screen.queryByText(/Read timed out/)).toBeNull();
  await tick(INTERVAL); await send(2, { text: `${stamp} next` }); expect(screen.getByText(/No overlap on 1/)).toBeTruthy();
  await tick(INTERVAL); await send(3, { text: '' }); expect(screen.getByText(/empty tail/)).toBeTruthy();
  await tick(INTERVAL); await send(4, {}); expect(screen.getByText(/Invalid Pod log response/)).toBeTruthy();
  await tick(INTERVAL); await send(5, { error: 'Access revoked' }, 403);
  expect(screen.getByText(/Permission denied \(HTTP 403\): Access revoked/)).toBeTruthy(); expect(screen.queryByText('first')).toBeNull();
  await tick(INTERVAL); await send(6, { text: 'recovered' }); expect(screen.getByText('recovered')).toBeTruthy();
  expect(screen.queryByText(/Access revoked/)).toBeNull();
});

it('follows new lines, preserves deliberate scroll position, and shows the verified owner only on container lines', async () => {
  const p = pod(), d = res('Deployment', 'billing', 'apps/v1', 'd');
  (p.manifest.metadata as Dict).ownerReferences = [controller(d)];
  const nodes = idx(p, d, event('svc-event', ref()));
  const view = render(<ClusterLogs {...props} index={nodes}/>);
  const feed = screen.getByRole('region', { name: 'Combined log feed' });
  Object.defineProperty(feed, 'scrollHeight', { configurable: true, value: 1000 });
  const one = `${stamp} same`, two = `${stamp} different`;
  await send(0, { text: `${one}\n${one}\n` });
  expect(feed.scrollTop).toBe(1000);
  expect(within(feed).getAllByText('Owner: Deployment/billing')).toHaveLength(2);
  const svc = within(feed).getByText('Service/web').closest('li')!;
  expect(within(svc).queryByText(/Owner/)).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Follow latest' }));
  feed.scrollTop = 42;
  await tick(INTERVAL); await send(1, { text: `${one}\n${one}\n${one}\n${two}\n` });
  expect(feed.scrollTop).toBe(42); expect(within(feed).getAllByText('same')).toHaveLength(3);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Follow latest' }));
  expect(feed.scrollTop).toBe(1000);
  // A fresh snapshot no longer corroborates the owner. Don't keep displaying it.
  view.rerender(<ClusterLogs {...props} index={idx(p)}/>);
  expect(within(feed).queryByText(/Owner:/)).toBeNull(); expect(within(feed).getByText('different')).toBeTruthy();
  await tick(INTERVAL); view.rerender(<ClusterLogs {...props} loaded={false} index={nodes}/>);
  expect(requests[2].init.signal?.aborted).toBe(true);
  expect(screen.queryByText('different')).toBeNull(); expect(screen.queryByText('Service/web')).toBeNull();
});

it('bounds retained Pod history and Event inventory and tail reads', async () => {
  const events = Array.from({ length: MAX_EVENTS + 2 }, (_, i) => event(`e-${i}`, ref(), { eventTime: new Date(1700000000000 + i * 1000).toISOString() }));
  expect(logInventory(idx(...events), '').events).toHaveLength(MAX_EVENTS);
  render(<ClusterLogs {...props} index={idx(pod())}/>);
  for (let i = 0; i < 3; i++) {
    if (i) await tick(INTERVAL);
    await send(i, { text: Array.from({ length: 201 }, (_, j) => `${stamp} line ${i}-${j}`).join('\n') });
  }
  expect(screen.getAllByRole('listitem')).toHaveLength(MAX_LOGS);
  expect(screen.queryByText('line 0-200')).toBeNull(); expect(screen.getByText('line 2-200')).toBeTruthy();
});

it('focuses a Deployment on its owned Pod output and a Service on published endpoints, never selector-only Pods', async()=>{
  const p=pod('one','uid-one'),other=pod('two','uid-two');
  const d=res('Deployment','web','apps/v1','uid-d'), service=res('Service','web','v1','uid-s'), slice=res('EndpointSlice','backends','discovery.k8s.io/v1','uid-es');
  (p.manifest.metadata as Dict).ownerReferences=[controller(d)];
  const index=makeIndex({nodes:[p,other,d,service,slice],edges:[
    {source:service.id,target:slice.id,relation:'has-endpoint-slice'},
    {source:slice.id,target:other.id,relation:'ready-endpoint'},
    {source:service.id,target:p.id,relation:'selects'},
  ].map((e,i)=>({...e,id:String(i),evidence:''})),updatedAt:'',warnings:[]});
  render(<ClusterLogs {...props} index={index}/>);
  for(let i=0;i<2;i++)await send(i,{text:`${stamp} output-${requests[i].q.get('name')}`});
  const pick=screen.getByRole('combobox',{name:'Resource',exact:true});
  const focus=(r:Resource)=>fireEvent.change(pick,{target:{value:JSON.stringify([r.id,(r.manifest.metadata as Dict).uid])}});
  focus(d);
  expect(screen.getByText('output-one')).toBeTruthy();expect(screen.queryByText('output-two')).toBeNull();
  focus(service);
  expect(screen.getByText('output-two')).toBeTruthy();expect(screen.queryByText('output-one')).toBeNull();
});
