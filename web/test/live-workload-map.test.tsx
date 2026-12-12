// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LiveWorkloadMap } from '../src/LiveWorkloadMap';
import { DEMO } from '../src/model';
import type { RunEntry } from '../src/ObservedCommandPath';
import type { RolloutEvent, RolloutPod, RolloutSample } from '../src/rollout-demo';

const start = '2026-12-11T09:00:00Z';
const entry: RunEntry = {
  id: 8, state: 'Running', command: 'kubectl apply -f -', startedAt: start, reported: 0,
  steps: [], output: { all: '', stdout: '', stderr: '' }, updates: { stdout: 0, stderr: 0 },
};
const base = { entry, context: 'east', namespace: 'shop' };
const pod: RolloutPod = {
  uid: 'p-1', name: 'store-1', ownerUID: 'r', nodeName: 'node-a', phase: 'Running',
  ready: false, containers: ['init', 'app', 'metrics'], runningContainers: ['app'], reason: '',
};
const sample: RolloutSample = {
  uid: 'd', kind: 'Deployment', name: 'store', namespace: 'shop', desired: 3, ready: 0,
  phase: 'Progressing', pods: [pod], replicaSets: [], events: [], warnings: [], observedAt: start,
};
const evt = (reason: string, sec: number, patch: Partial<RolloutEvent> = {}): RolloutEvent => ({
  uid: `event-${reason}`, subject: 'Pod/store-1', count: 1, type: 'Normal', reason,
  at: `2026-12-11T09:00:${String(sec).padStart(2, '0')}Z`, ...patch,
});
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('keeps command, API observations and workload observations independent through failure and run changes', () => {
  const app = render(<LiveWorkloadMap {...base}/>);
  expect(screen.getByRole('region', { name: 'Your Machine' }).textContent).toContain(entry.command);
  expect(screen.getByText('No HTTP response observed')).toBeTruthy();
  expect(screen.getByText('Waiting for workload evidence.')).toBeTruthy();
  const failed: RunEntry = { ...entry, state: 'Failed', steps: [
    { label: 'Client dispatch', status: 'info', detail: 'Sending validated arguments.' },
    { label: 'POST /api/v1/namespaces/shop/pods', status: 'error', detail: 'HTTP 403', durationMs: 8, at: start },
  ] };
  app.rerender(<LiveWorkloadMap {...base} entry={failed} note="Forbidden by the API."/>);
  expect(within(screen.getByRole('region', { name: 'Your Machine' })).getByText('Client dispatch')).toBeTruthy();
  const api = within(screen.getByRole('region', { name: 'Control Plane' }));
  expect(api.getByText('HTTP 403')).toBeTruthy();
  expect(api.getByText(/8 ms/)).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('Failed');
  expect(screen.getByText('Forbidden by the API.')).toBeTruthy();
  expect(screen.queryByRole('group', { name: /^Worker node / })).toBeNull();
  expect(screen.queryByText('Scheduled')).toBeNull();
  app.rerender(<LiveWorkloadMap {...base} entry={{ ...entry, id: 9 }}/>);
  expect(screen.queryByText('Forbidden by the API.')).toBeNull();
  expect(screen.queryByText('HTTP 403')).toBeNull();
  app.rerender(<LiveWorkloadMap {...base} entry={{ ...entry, id: 9, steps: [
    { label: 'POST /api/v1/namespaces/shop/pods', status: 'error', detail: 'No HTTP response observed.' },
  ] }}/>);
  expect(screen.getByText('No HTTP response on this request')).toBeTruthy();
  expect(app.container.querySelector('.lwm-control .lwm-wire')?.getAttribute('data-lit')).toBe('false');
});

it('nests each assigned Pod in its own named worker; never places an unassigned Pod from a Scheduled event', () => {
  const waiting = { ...pod, uid: 'p-2', name: 'store-2', nodeName: '', phase: 'Pending', reason: 'Unschedulable' };
  const other = { ...pod, uid: 'p-3', name: 'store-3', nodeName: 'node-b' };
  const snap = { ...sample, pods: [waiting, pod, other], events: [evt('Scheduled', 1, { subject: 'Pod/store-2' })] };
  const app = render(<LiveWorkloadMap {...base} sample={snap} current/>);
  for (const [node, name] of [['node-a', 'store-1'], ['node-b', 'store-3']]) {
    const worker = within(screen.getByRole('group', { name: `Worker node ${node}` }));
    expect(worker.getAllByRole('button')).toHaveLength(1);
    expect(worker.getByText(name)).toBeTruthy();
    expect(worker.queryByText('store-2')).toBeNull();
  }
  const queue = within(screen.getByRole('group', { name: 'Unassigned Pods' }));
  expect(queue.getByText('store-2')).toBeTruthy();
  expect(queue.getByText(/Unschedulable/)).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Deployment/store' })).toBeTruthy();
  expect(screen.getByText('0 / 3 ready')).toBeTruthy();
  expect(screen.getByText('shop')).toBeTruthy();
  app.rerender(<LiveWorkloadMap {...base} sample={{ ...snap, pods: [pod, other, { ...waiting, nodeName: 'node-b' }] }} current/>);
  expect(screen.queryByRole('group', { name: 'Unassigned Pods' })).toBeNull();
  expect(within(screen.getByRole('group', { name: 'Worker node node-b' })).getByText('store-2')).toBeTruthy();
  expect(app.container.querySelector('.lwm-placement .lwm-wire .lwm-pulse')).toBeTruthy();
});

it('opens exactly once on a single click only for a currently observed running container', () => {
  const exec = vi.fn();
  const app = render(<LiveWorkloadMap {...base} current sample={sample} onExec={exec}/>);
  expect(exec).not.toHaveBeenCalled();
  click('Open terminal for store-1');
  expect(exec).toHaveBeenCalledExactlyOnceWith(pod, 'app'); // Not Ready is not the same as not Running.
  exec.mockClear();
  for (const props of [
    { current: false, sample, onExec: exec }, { sample, onExec: exec }, { sample, current: true },
    { context: DEMO, sample, current: true, onExec: exec },
    ...[{ runningContainers: undefined }, { runningContainers: [] }, { phase: 'Pending' }, { nodeName: '' }].map(patch =>
      ({ sample: { ...sample, pods: [{ ...pod, ...patch }] }, current: true, onExec: exec })),
  ]) {
    app.rerender(<LiveWorkloadMap {...base} {...props}/>);
    const button = screen.getByRole('button', { name: 'Pod store-1: terminal unavailable' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
  }
  expect(exec).not.toHaveBeenCalled();
});

it('opens a container picker without calling exec and drops the picker when the data goes stale', () => {
  const exec = vi.fn(), p = { ...pod, runningContainers: ['app', 'metrics', 'app'] }, snap = { ...sample, pods: [p] };
  const app = render(<LiveWorkloadMap {...base} current sample={snap} onExec={exec}/>);
  click('Choose a container for store-1');
  const picker = within(screen.getByRole('group', { name: 'Running containers for store-1' }));
  expect(picker.getAllByRole('button')).toHaveLength(2); expect(picker.queryByText('init')).toBeNull();
  expect(exec).not.toHaveBeenCalled();
  click('Open terminal for store-1: metrics');
  expect(exec).toHaveBeenCalledExactlyOnceWith(p, 'metrics');
  app.rerender(<LiveWorkloadMap {...base} current={false} sample={snap} onExec={exec} note="Read timed out."/>);
  expect(screen.getByRole('status').textContent).toMatch(/stale/i);
  expect(screen.queryByRole('group', { name: 'Running containers for store-1' })).toBeNull();
  app.rerender(<LiveWorkloadMap {...base} current sample={snap} onExec={exec}/>);
  expect(screen.getByRole('button', { name: 'Choose a container for store-1' }).getAttribute('aria-expanded')).toBe('false');
});

it('marks every newly reported event in a batch and its Pod, without replaying on unchanged or reordered polls', () => {
  vi.useFakeTimers();
  const ordered = ['Scheduled', 'Pulling', 'Pulled', 'Created', 'Started'].map((reason, i) => evt(reason, i + 1));
  const app = render(<LiveWorkloadMap {...base} current sample={{ ...sample, events: ordered.slice(0, 1) }}/>);
  const snap = { ...sample, events: [...ordered].reverse() };
  app.rerender(<LiveWorkloadMap {...base} current sample={snap}/>);
  const rows = within(screen.getByRole('list', { name: /Event timeline/ })).getAllByRole('listitem');
  expect(rows.map(row => row.querySelector('strong')?.textContent)).toEqual(ordered.map(e => e.reason));
  rows.forEach((row, i) => {
    expect(row.querySelector('time')?.dateTime).toBe(ordered[i].at);
    expect(row.querySelector('.lwm-pulse') !== null).toBe(i > 0);
    expect(within(row).getByText('Pod/store-1')).toBeTruthy();
  });
  const worker = screen.getByRole('group', { name: 'Worker node node-a' });
  expect(worker.querySelectorAll('.lwm-pulse')).toHaveLength(4);
  act(() => vi.runAllTimers());
  app.rerender(<LiveWorkloadMap {...base} current sample={{ ...snap, events: ordered, observedAt: '2026-12-11T09:01:00Z' }}/>);
  expect(app.container.querySelector('.lwm-pulse')).toBeNull();
  app.rerender(<LiveWorkloadMap {...base} current sample={{ ...snap, events: [], warnings: ['Event list temporarily unavailable.'] }}/>);
  app.rerender(<LiveWorkloadMap {...base} current sample={snap}/>);
  expect(app.container.querySelector('.lwm-pulse')).toBeNull();
  const failure = evt('FailedMount', 10, { count: 4, type: 'Warning' });
  app.rerender(<LiveWorkloadMap {...base} current sample={{ ...snap, events: [failure, { ...ordered[4], count: 3 }, ...ordered.slice(0, 4)] }}/>);
  const warning = screen.getByText('FailedMount').closest('li')!;
  expect(warning.dataset.warning).toBe('true');
  expect(within(warning).getByLabelText('4 occurrences')).toBeTruthy();
  expect(warning.querySelector('.lwm-pulse')).toBeTruthy();
  expect(screen.getByText('Started').closest('li')?.querySelector('.lwm-pulse')).toBeTruthy();
});

it('labels offline, partial and untimed evidence without inventing steps', () => {
  render(<LiveWorkloadMap {...base} context={DEMO} current sample={{ ...sample, pods: [], phase: '',
    warnings: ['Pod list unavailable.'], events: [evt('CustomReason', 1, { at: '' })] }}/>);
  expect(screen.getByRole('region', { name: 'Simulated workload map' })).toBeTruthy();
  expect(screen.getByText('No Pods reported.')).toBeTruthy();
  expect(screen.getByText('Time not reported')).toBeTruthy();
  expect(screen.getByText('Pod list unavailable.')).toBeTruthy();
  expect(screen.getByText('CustomReason')).toBeTruthy();
  expect(screen.queryByText('Started')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('preserves timestamp precision and gives tied lifecycle records a deterministic display order',()=>{
  const events=[evt('Created',2),evt('Started',2),evt('Pulling',0),evt('Scheduled',0),evt('ImageCheck',1,{at:'2026-12-11T09:00:01.000999Z'}),evt('Pulled',1,{at:'2026-12-11T09:00:01.000001Z'})].reverse();
  render(<LiveWorkloadMap {...base} current sample={{...sample,events}}/>);
  const rows=within(screen.getByRole('list',{name:/Event timeline/})).getAllByRole('listitem');
  expect(rows.map(r=>r.querySelector('strong')?.textContent)).toEqual(['Scheduled','Pulling','Pulled','ImageCheck','Created','Started']);
  expect(screen.getByText(/share a second/)).toBeTruthy();
});
