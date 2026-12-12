// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RolloutGraph, type DeployTarget, type RolloutSample } from '../src/RolloutGraph';
import { simulateRollout } from '../src/rollout-demo';

const target: DeployTarget = { uid: 'd1', kind: 'Deployment', namespace: 'shop', name: 'catalog', simulated: false };
const context = 'team/one';
const at = (secs: number) => new Date(1700000000000 + secs * 1000).toISOString();
const sample = (changes?: Partial<RolloutSample>): RolloutSample => ({
  ...target, desired: 3, ready: 1, phase: 'Progressing', observedAt: at(0),
  replicaSets: [{ uid: 'rs-uid', name: 'catalog-v2' }, { uid: 'old', name: 'catalog-v1' }],
  pods: [
    { uid: 'p1', name: 'catalog-a', ownerUID: 'rs-uid', nodeName: 'west-a', phase: 'Running', ready: true, reason: '', containers: ['app', 'agent'] },
    { uid: 'p2', name: 'catalog-b', ownerUID: 'old', nodeName: 'west-a', phase: 'Running', ready: false, reason: 'ProbePending', containers: ['app'] },
    { uid: 'p3', name: 'catalog-c', ownerUID: 'rs-uid', nodeName: '', phase: 'Pending', ready: false, reason: 'Unschedulable', containers: ['app'] },
  ], events: [{ uid: 'e1', at: at(0), reason: 'FailedScheduling', subject: 'Pod/catalog-c', count: 2, type: 'Warning' }],
  warnings: [], ...changes,
});
function mount(t: DeployTarget = target) {
  const pending: ((res: Response) => void)[] = [];
  const fetch = vi.fn((_url: string, _opts: RequestInit) => new Promise<Response>(resolve => pending.push(resolve)));
  vi.stubGlobal('fetch', fetch);
  const onChange = vi.fn();
  const view = render(<RolloutGraph target={t} context={context} onChange={onChange}/>);
  return { fetch, view, onChange,
    send: (i: number, body: unknown, status = 200) => act(async () => pending[i](new Response(JSON.stringify(body), { status }))),
  };
}
const step = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
function visibility(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(at(0)));
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); vi.useRealTimers();
  Reflect.deleteProperty(document, 'hidden');
});

it('reads the exact identity, draws the observed many-to-one node and ReplicaSet paths, and retains the last sample on failure', async () => {
  const { fetch, send, onChange } = mount();
  expect(fetch.mock.calls[0][0]).toBe('/api/rollout?context=team%2Fone&namespace=shop&kind=Deployment&name=catalog&uid=d1');
  expect(fetch.mock.calls[0][1].method).toBe('GET');
  expect(screen.queryByText('west-a')).toBeNull();
  await send(0, sample());
  expect(screen.getAllByRole('button', { name: /^Node west-a:/ })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: /^ReplicaSet catalog-/ })).toHaveLength(2);
  expect(screen.getByRole('button', { name: /^Unassigned Awaiting scheduling:/ })).toBeTruthy();
  const graph = screen.getByRole('region', { name: 'Rollout topology' });
  expect(graph.querySelectorAll('svg path[d^="M"][data-wait]')).toHaveLength(8);
  expect(screen.getByText('1 / 3')).toBeTruthy();
  expect(screen.getByRole('list', { name: 'Observed rollout events' }).textContent).toContain('Warning ×2');
  expect(screen.getAllByText('FailedScheduling')).toHaveLength(1);
  expect(onChange).toHaveBeenCalledTimes(1);
  await step(2999); expect(fetch).toHaveBeenCalledTimes(1);
  await step(1); await send(1, sample({ observedAt: at(3) }));
  expect(onChange).toHaveBeenCalledTimes(1); // only meaningful changes
  await step(3000); await send(2, { error: 'Temporary read failure.' }, 503);
  expect(screen.getByRole('alert').textContent).toContain('Showing the last successful sample.');
  expect(graph.querySelector('button[aria-label^="Node west-a"]')).toBeTruthy();
  await step(3000); await send(3, sample({ events: [], warnings: ['Event list denied.'], observedAt: at(9) }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText(/Partial observation · Event list denied/)).toBeTruthy();
  expect(screen.queryByText('FailedScheduling')).toBeNull();
  expect(document.querySelector('time')?.dateTime).toBe(at(9));
});

it('aborts in-flight observation when hidden or switched; ignores late responses and stops on a replaced UID', async () => {
  const { fetch, send, view } = mount();
  visibility(true); expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
  await send(0, sample()); await step(30000);
  expect(fetch).toHaveBeenCalledTimes(1); expect(screen.queryByText('west-a')).toBeNull();
  visibility(false);
  view.rerender(<RolloutGraph context="team/two" target={{ ...target, namespace: 'other', uid: 'd2' }}/>);
  expect(fetch.mock.calls[1][1].signal?.aborted).toBe(true);
  expect(fetch.mock.calls[2][0]).toContain('context=team%2Ftwo&namespace=other&kind=Deployment&name=catalog&uid=d2');
  await send(1, sample()); await send(2, sample({ namespace: 'other' }));
  expect(screen.getByRole('alert').textContent).toContain('does not match');
  expect(screen.queryByText('west-a')).toBeNull();
  await step(9000); visibility(true); visibility(false); expect(fetch).toHaveBeenCalledTimes(3);
});

it('does not overlap observations and aborts when unmounted', async () => {
  const { fetch, view } = mount();
  await step(9000); expect(fetch).toHaveBeenCalledTimes(1);
  view.unmount(); expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
  await step(30000); expect(fetch).toHaveBeenCalledTimes(1);
});

it('coalesces watched workload changes into one immediate follow-up read and stops waking a retired identity',async()=>{
  const {fetch,send,view}=mount();
  const revision=(k:string)=>view.rerender(<RolloutGraph context={context} target={target} refreshKey={k}/>);
  revision('scheduled');revision('pulling');await step(200);
  expect(fetch).toHaveBeenCalledTimes(1);expect(fetch.mock.calls[0][1].signal?.aborted).toBe(false);
  await send(0,sample());await step(150);
  expect(fetch).toHaveBeenCalledTimes(2);
  await send(1,sample());revision('running');await step(150);expect(fetch).toHaveBeenCalledTimes(3);
  await send(2,{error:'Pod replaced'},409);revision('another uid');await step(9000);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('shows region and zone only for observed Nodes with matching topology labels', async () => {
  const { view, send } = mount();
  view.rerender(<RolloutGraph context={context} target={target} locations={new Map([['west-a','Region: west · Zone: west-a']])}/>);
  await send(0,sample());
  expect(screen.getByRole('button',{name:'Node west-a: Region: west · Zone: west-a'})).toBeTruthy();
  expect(screen.getByRole('button',{name:/Unassigned Awaiting scheduling:/}).textContent).not.toContain('Zone');
});

it('keeps logs opt-in and bound to the selected Pod UID and container, including during replacement', async () => {
  const { fetch, send } = mount();
  await send(0, sample());
  click(/^Pod catalog-a:/); expect(fetch).toHaveBeenCalledTimes(1);
  click('Read logs');
  expect(fetch.mock.calls[1][0]).toBe('/api/pod-logs?context=team%2Fone&namespace=shop&name=catalog-a&container=app&uid=p1');
  fireEvent.change(screen.getByLabelText('Rollout container'), { target: { value: 'agent' } });
  expect(fetch.mock.calls[1][1].signal?.aborted).toBe(true);
  await send(1, { text: 'wrong container' }); expect(screen.queryByText('wrong container')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Follow logs' }));
  expect(fetch.mock.calls[2][0]).toContain('container=agent');
  await send(2, { text: 'agent tail', truncated: true });
  expect(screen.getByText('agent tail')).toBeTruthy();
  const replaced = sample(); replaced.pods[0] = { ...replaced.pods[0], uid: 'replacement' };
  await step(3000); const poll = fetch.mock.calls.findIndex(([url], i) => i > 2 && url.startsWith('/api/rollout'));
  await send(poll, replaced);
  expect(screen.queryByText('agent tail')).toBeNull();
  expect(screen.getByText(/Selected Pod is no longer visible/)).toBeTruthy();
  for (const [url, opts] of fetch.mock.calls.slice(poll + 1)) if (url.startsWith('/api/pod-logs')) expect(opts.signal?.aborted).toBe(true);
  const calls = fetch.mock.calls.length; await step(9000);
  expect(fetch.mock.calls.slice(calls).filter(([url]) => url.startsWith('/api/pod-logs'))).toHaveLength(0);
});

it('drops stale observations and log text immediately across cluster scopes, even on a same-name workload', async () => {
  const { fetch, send, view } = mount();
  await send(0, sample()); click(/^Pod catalog-b:/); click('Read logs'); await send(1, { text: 'only in team one' });
  click('Refresh logs');
  view.rerender(<RolloutGraph context="team/two" target={target}/>);
  expect(fetch.mock.calls[2][1].signal?.aborted).toBe(true);
  expect(screen.queryByText('only in team one')).toBeNull();
  await send(2, { text: 'late old response' }); expect(screen.queryByText('late old response')).toBeNull();
  await send(3, { error: 'Gone: selected workload no longer exists.' }, 410);
  expect(screen.getByRole('alert').textContent).toContain('Gone:');
  await step(10000); expect(fetch).toHaveBeenCalledTimes(4);
});

it('follows only after a fresh identity check, aborts on hide and exposes log denial independently of rollout health', async () => {
  const { fetch, send } = mount();
  await send(0, sample()); click(/^Pod catalog-a:/);
  const follow = screen.getByRole('checkbox', { name: 'Follow logs' }) as HTMLInputElement;
  fireEvent.click(follow);
  visibility(true); expect(fetch.mock.calls[1][1].signal?.aborted).toBe(true);
  await send(1, { text: 'hidden reply' });
  visibility(false);
  expect(fetch.mock.calls[2][0]).toContain('/api/rollout?'); expect(fetch).toHaveBeenCalledTimes(3);
  await send(2, sample({ observedAt: at(1) }));
  expect(fetch.mock.calls[3][0]).toContain('/api/pod-logs?');
  await send(3, { text: 'fresh tail' });
  await step(3000); expect(fetch).toHaveBeenCalledTimes(5);
  await send(4, sample({ observedAt: at(4) })); await send(5, { error: 'logs forbidden' }, 403);
  expect(screen.getByText(/Log read failed: logs forbidden/)).toBeTruthy();
  expect(follow.checked).toBe(false); expect(screen.queryByRole('alert')).toBeNull();
  await step(3000); await send(6, sample({ observedAt: at(7) }));
  expect(fetch).toHaveBeenCalledTimes(7);
  click('Refresh logs'); await send(7, { text: 'retried' });
  expect(screen.getByLabelText('Rollout container log text').textContent).toBe('retried');
  expect(screen.queryByText('hidden reply')).toBeNull();
});

it('presents the same placement paths as a stacked, keyboard-operable view in a narrow container', async () => {
  let resize!: (entries: { contentRect: { width: number } }[]) => void;
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: typeof resize) { resize = cb; }
    observe() {} disconnect = disconnect;
  });
  const { view, send } = mount();
  await send(0, sample()); act(() => resize([{ contentRect: { width: 320 } }]));
  const graph = screen.getByRole('region', { name: 'Rollout topology' });
  expect(graph.querySelector('.rg-plot')).toBeNull();
  expect(within(graph).getByText(context)).toBeTruthy();
  expect(within(graph).getByText(target.namespace)).toBeTruthy();
  click(/^Pod catalog-c:.*ReplicaSet catalog-v2.*Awaiting scheduling/);
  expect((screen.getByLabelText('Rollout Pod') as HTMLSelectElement).value).toBe('p3');
  view.unmount(); expect(disconnect).toHaveBeenCalledOnce();
});

it('can retry a denied read explicitly and distinguishes no observed Pods from zero desired replicas', async () => {
  const { fetch, send } = mount();
  await send(0, { error: 'Forbidden.' }, 403);
  await step(6000); expect(fetch).toHaveBeenCalledTimes(1);
  click('Retry observation');
  await send(1, sample({ pods: [], replicaSets: [], events: [], ready: 0 }));
  expect(screen.getByText('No Pods in this observation.')).toBeTruthy();
  expect(screen.getByText('0 / 3')).toBeTruthy();
  await step(3000); await send(2, sample({ pods: [], replicaSets: [], desired: 0, ready: 0, phase: 'Complete' }));
  expect(screen.getByText('Zero replicas requested.')).toBeTruthy();
  expect(screen.queryByText('west-a')).toBeNull();
});

it('simulates manifest-specific placement, events and selected-container logs locally through readiness', async () => {
  const { fetch } = mount({ ...target, kind: 'StatefulSet', name: 'ledger', simulated: true, containers: ['db', 'audit'], desired: 2 });
  const phase = () => screen.getByRole('status').textContent;
  expect(phase()).toBe('Accepted');
  expect(screen.getByRole('button', { name: /^Pod ledger-0:/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^ReplicaSet / })).toBeNull();
  expect(screen.getByText(/topology, events and logs are illustrative/)).toBeTruthy();
  click(/^Pod ledger-1:/);
  fireEvent.change(screen.getByLabelText('Rollout container'), { target: { value: 'audit' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Follow logs' }));
  expect(screen.getByLabelText('Rollout container log text').textContent).toContain('shop/ledger-1:audit');
  await step(3000);
  expect(phase()).toBe('Scheduled'); expect(screen.getByRole('button', { name: /^Node demo-worker-2:/ })).toBeTruthy();
  await step(6000);
  expect(phase()).toBe('Ready'); expect(screen.getByText('2 / 2')).toBeTruthy();
  expect(screen.getByLabelText('Rollout container log text').textContent).toContain('container started and ready');
  expect(within(screen.getByRole('list', { name: 'Observed rollout events' })).getAllByText('Ready')).toHaveLength(2);
  expect(fetch).not.toHaveBeenCalled();
});

it('simulates zero replicas without phantom workers, Pods, schedules or log sources', async () => {
  const { fetch } = mount({ ...target, simulated: true, desired: 0, containers: ['front'] });
  await step(9000);
  expect(screen.getByRole('status').textContent).toBe('Scaled to zero');
  expect(screen.getByText('0 / 0')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Node |^Pod |^ReplicaSet / })).toBeNull();
  expect(screen.getByLabelText('Rollout Pod').hasAttribute('disabled')).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

it('honors Pod identity and initialization time, and bounds simulated large-controller allocations', () => {
  const start = Date.parse(at(0));
  const p = simulateRollout({ ...target, kind: 'Pod', simulated: true, containers: ['side'], desired: 0 }, start, start + 6500);
  expect(p.pods).toHaveLength(1);
  expect(p.pods[0]).toMatchObject({ uid: 'd1', name: 'catalog', containers: ['side'], ready: true });
  expect(p.replicaSets).toEqual([]);
  const many = simulateRollout({ ...target, desired: 100000, simulated: true }, start, start + 6500);
  expect(many.ready).toBe(100000); expect(many.pods).toHaveLength(32); expect(many.warnings).not.toEqual([]);
});
