// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { KubernetesReadPath } from '../src/KubernetesReadPath';
import { PlaygroundCommands } from '../src/PlaygroundCommands';
import { readKind, walkthroughs, type FlowState } from '../src/command-flow';
import { mapLayout, wire } from '../src/command-flow-layout';

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const slider = () => screen.getByRole('slider', { name: 'Walkthrough step' }) as HTMLInputElement;
const board = () => screen.getByRole('group', { name: 'Protocol map' });
const elapse = () => act(() => vi.advanceTimersByTime(3200));
function motion(reduce: boolean) {
  const media = Object.assign(new EventTarget(), { matches: reduce });
  vi.stubGlobal('matchMedia', () => media);
  return (value: boolean) => act(() => { media.matches = value; media.dispatchEvent(new Event('change')); });
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('classifies the verb, not a resource name, context or flag value', () => {
  expect(readKind('kubectl get pods logs')).toBe('get');
  expect(readKind('kubectl -n logs get pods')).toBe('get');
  expect(readKind(' kubectl\t--namespace=shop -c sidecar logs web ')).toBe('logs');
  expect(readKind('kubectl apply -f obj.yaml')).toBeUndefined();
  expect(readKind('logs web')).toBeUndefined();
});

it('exposes an idle read guide, then auto-plays distinct successful protocols, including repeated runs', () => {
  vi.useFakeTimers(); motion(false);
  const view = render(<KubernetesReadPath/>);
  expect(screen.getByText('How Kubernetes handles a resource read')).toBeTruthy();
  expect(screen.getByText('API server access checks')).toBeTruthy(); // deployed smoke selectors
  expect(board().closest('details')).toBeNull();
  elapse(); expect(slider().value).toBe('1');
  view.rerender(<KubernetesReadPath runId={1} state="Completed" command="kubectl get pods logs"/>);
  elapse(); expect(slider().value).toBe('2');
  expect(board().querySelector('[data-node="api"]')?.getAttribute('data-phase')).toBe('target');
  expect((within(board()).getByRole('button', { name: /Kubelet: not on this path/ }) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<KubernetesReadPath runId={2} state="Completed" command="kubectl get pods logs"/>);
  expect(slider().value).toBe('1'); expect(button('Pause walkthrough')).toBeTruthy();
  view.rerender(<KubernetesReadPath runId={3} state="Completed" command="kubectl -n shop logs web" demo/>);
  expect(screen.getByText('How Kubernetes handles a log request')).toBeTruthy();
  expect(screen.getByText(/Demo reads fixtures/)).toBeTruthy();
  expect(screen.queryByText('API storage')).toBeNull();
  click(/Inspect Kubelet:/);
  expect(screen.getByText('Forward the log request to the node')).toBeTruthy();
  expect(board().querySelector('[data-node="kubelet"]')?.getAttribute('data-phase')).toBe('target');
  expect(board().querySelector('.cf-wire')?.getAttribute('d')).toMatch(/^M /);
});

it('pauses, resumes, replays, seeks, moves by keyboard, stops at the end and cleans up the clock', () => {
  vi.useFakeTimers(); motion(false);
  const view = render(<KubernetesReadPath runId={1} command="kubectl get pods" state="Completed"/>);
  elapse(); click('Pause walkthrough'); elapse(); expect(slider().value).toBe('2');
  click('Next step'); expect(slider().value).toBe('3');
  click('Previous step'); expect(slider().value).toBe('2');
  click('Replay walkthrough'); expect(slider().value).toBe('1'); elapse(); expect(slider().value).toBe('2');
  fireEvent.change(slider(), { target: { value: '5' } });
  elapse(); expect(slider().value).toBe('5');
  fireEvent.keyDown(board(), { key: 'End' }); expect(slider().value).toBe(slider().max);
  fireEvent.keyDown(board(), { key: 'ArrowLeft' }); expect(slider().value).toBe('6');
  fireEvent.keyDown(board(), { key: 'ArrowRight' }); expect(slider().value).toBe('7');
  fireEvent.keyDown(board(), { key: 'Home' }); expect(slider().value).toBe('1');
  fireEvent.keyDown(board(), { key: ' ' }); expect(button('Pause walkthrough')).toBeTruthy();
  for (let i = 0; i < 7; i++) elapse();
  expect(slider().value).toBe('7'); expect(button('Play walkthrough')).toBeTruthy();
  click('Play walkthrough'); expect(slider().value).toBe('1');
  view.unmount(); expect(vi.getTimerCount()).toBe(0);
});

it('respects reduced motion on arrival/replay and pauses if the preference changes while playing', () => {
  vi.useFakeTimers(); const update = motion(true);
  render(<KubernetesReadPath runId={1} command="kubectl logs web" state="Completed"/>);
  elapse(); expect(slider().value).toBe('1'); expect(button('Play walkthrough')).toBeTruthy();
  click('Next step'); expect(slider().value).toBe('2');
  click('Replay walkthrough'); elapse(); expect(slider().value).toBe('1');
  update(false); click('Play walkthrough'); elapse(); expect(slider().value).toBe('2');
  update(true); elapse(); expect(slider().value).toBe('2');
  expect(board().getAttribute('data-playing')).toBe('false');
});

it.each<FlowState>(['Failed', 'Canceled', 'Running'])('draws no internal route for %s; a separate protocol can still be explored', state => {
  const view = render(<KubernetesReadPath runId={1} command="kubectl logs web" state="Completed"/>);
  view.rerender(<KubernetesReadPath runId={2} command="kubectl logs web" state={state}/>);
  expect(board().querySelector('path.cf-wire')).toBeNull();
  expect(screen.queryByRole('slider')).toBeNull();
  expect(button('Run outcome').getAttribute('aria-pressed')).toBe('true');
  click('Pod logs'); expect(board().querySelector('path.cf-wire')).toBeTruthy();
  click('Run outcome'); expect(board().querySelector('path.cf-wire')).toBeNull();
});

it('keeps rollout and its optional Service path entirely local and separates new writes from controller watches', () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch); motion(true);
  render(<PlaygroundCommands context="team/one" namespace="shop"/>);
  click('Illustrated walkthrough');
  click(/Deployment rollout/);
  expect(screen.getByText(/This guide sends no request/)).toBeTruthy();
  const steps = walkthroughs.rollout.steps;
  expect(steps.map(s => `${s.from}:${s.to}`)).toEqual([
    'manifest:client', 'client:api', 'api:access', 'access:admission', 'api:etcd', 'api:deployment', 'deployment:api',
    'api:replica', 'replica:api', 'api:scheduler', 'scheduler:api', 'api:kubelet', 'kubelet:runtime', 'runtime:cni', 'runtime:pod', 'kubelet:pod', 'kubelet:api',
  ]);
  for (let i = 0; i < steps.length; i++) {
    expect(screen.getByText(steps[i].title)).toBeTruthy();
    expect(board().querySelector(`[data-node="${steps[i].to}"]`)?.getAttribute('data-phase')).toBe('target');
    if (i !== steps.length - 1) click('Next step');
  }
  click('Optional Service routing');
  expect(screen.getByText(/A Deployment does not create a Service/)).toBeTruthy();
  click(/Inspect kube-proxy:/); expect(screen.getByText('Watch Services and EndpointSlices')).toBeTruthy();
  click('Rollout path'); expect(slider().value).toBe('1');
  expect(fetch).not.toHaveBeenCalled();
  expect((screen.getByLabelText('Command history') as HTMLSelectElement).disabled).toBe(true);
});

it('keeps every component and wire inside the responsive board in each protocol', () => {
  for (const flow of Object.values(walkthroughs)) {
    for (const width of [218, 278, 350, 524, 525, 700, 1100]) {
      const layout = mapLayout(width, flow.nodes);
      expect(layout.stacked).toBe(width < 525);
      for (const pin of Object.values(layout.pins)) {
        expect(pin.x).toBeGreaterThanOrEqual(0); expect(pin.x + pin.w).toBeLessThanOrEqual(width);
        expect(pin.y).toBeGreaterThanOrEqual(0); expect(pin.y + pin.h).toBeLessThanOrEqual(layout.height);
        expect(pin.w).toBeGreaterThan(88);
      }
      for (const step of flow.steps) {
        const d = wire(layout, step);
        expect(d).not.toMatch(/NaN|undefined/);
        expect(d).toMatch(/^M .+ L .+/);
      }
    }
  }
});
