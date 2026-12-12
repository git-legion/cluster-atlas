// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PodCardLogs } from '../src/PodCardLogs';
import type { Resource } from '../src/model';

function pod(name = 'web', namespace = 'shop', uid = 'pod-1'): Resource {
  return {
    apiVersion: 'v1', kind: 'Pod', id: `Pod/${namespace}/${name}`, name, namespace, status: 'Running', labels: {},
    manifest: {
      metadata: { uid }, spec: { containers: [{ name: 'unknown' }, { name: 'app' }], initContainers: [{ name: 'init' }] },
      status: { containerStatuses: [{ name: 'app', state: { running: {} } }], initContainerStatuses: [{ name: 'init', state: { terminated: {} } }] },
    },
  };
}
const props = { context: 'team/one', namespace: 'shop', pod: pod(), uid: 'pod-1', interval: 5000, enabled: true };
const requests: { url: string; init: RequestInit; resolve: (r: Response) => void; reject: () => void }[] = [];
// Some tests deliberately resolve after cancellation (e.g. body decoding
// already underway); a stale read must never mutate the new log window.
let settleOnAbort = true;
beforeEach(() => {
  vi.useFakeTimers(); settleOnAbort = true;
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    requests.push({ url, init, resolve, reject: abort });
    if (settleOnAbort) init.signal!.addEventListener('abort', abort, { once: true });
  })));
});
function visible(yes: boolean) {
  Object.defineProperty(document, 'hidden', { value: !yes, configurable: true });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
}
async function send(index: number, body: unknown, status = 200) {
  await act(async () => requests[index].resolve(new Response(JSON.stringify(body), { status })));
}
async function tick(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
afterEach(async () => {
  cleanup();
  await act(async () => requests.forEach(req => req.reject()));
  requests.length = 0;
  Reflect.deleteProperty(document, 'hidden');
  vi.unstubAllGlobals(); vi.useRealTimers();
});

it('waits for opt-in and a matching UID, chooses the first running app, and serially polls only its pinned GET', async () => {
  const view = render(<PodCardLogs {...props} enabled={false}/>);
  expect(screen.getByRole('region', { name: 'Live logs for web' })).toBeTruthy();
  expect(requests).toHaveLength(0);
  view.rerender(<PodCardLogs {...props} uid=""/>);
  expect(screen.getByRole('status').textContent).toMatch(/waiting.*UID/i);
  view.rerender(<PodCardLogs {...props} uid="wrong"/>);
  expect(screen.getByRole('status').textContent).toMatch(/identity changed/i);
  view.rerender(<PodCardLogs {...props} namespace="another"/>);
  expect(requests).toHaveLength(0);
  view.rerender(<PodCardLogs {...props}/>);
  expect(requests[0].url).toBe('/api/pod-logs?context=team%2Fone&namespace=shop&name=web&container=app&uid=pod-1');
  expect(requests[0].init).toMatchObject({ method: 'GET', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store' });
  expect((screen.getByRole('combobox', { name: 'Container' }) as HTMLSelectElement).value).toBe('app');
  await tick(8500); expect(requests).toHaveLength(1);
  await send(0, { text: 'first snapshot' });
  expect(screen.getByLabelText('Log output for web / app').textContent).toBe('first snapshot');
  await tick(4999); expect(requests).toHaveLength(1);
  await tick(1); await send(1, { text: 'second snapshot' });
  expect(screen.queryByText('first snapshot')).toBeNull();
  expect(requests[1].url).toBe(requests[0].url);
  view.rerender(<PodCardLogs {...props} enabled={false}/>);
  expect(screen.queryByText('second snapshot')).toBeNull();
  await tick(20_000); expect(requests).toHaveLength(2);
});

it('clears immediately on container, UID, namespace or context changes and drops late replies', async () => {
  settleOnAbort = false;
  const view = render(<PodCardLogs {...props}/>);
  await send(0, { text: 'old container' }); await tick(5000);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'unknown' } });
  expect(screen.queryByText('old container')).toBeNull();
  expect(requests[1].init.signal!.aborted).toBe(true);
  expect(requests[2].url).toContain('container=unknown&uid=pod-1');
  await send(1, { text: 'stale' });
  await send(2, { text: 'old UID' });
  const replacement = { ...props, pod: pod('web', 'shop', 'pod-2'), uid: 'pod-2' };
  view.rerender(<PodCardLogs {...replacement}/>);
  expect(screen.queryByText('old UID')).toBeNull();
  expect(requests[3].url).toContain('container=app&uid=pod-2');
  view.rerender(<PodCardLogs {...replacement} namespace="books" pod={pod('web', 'books', 'pod-2')}/>);
  expect(requests[3].init.signal!.aborted).toBe(true);
  expect(requests[4].url).toContain('namespace=books');
  await send(4, { text: 'old context' });
  view.rerender(<PodCardLogs {...replacement} context="team/two" namespace="books" pod={pod('web', 'books', 'pod-2')}/>);
  expect(screen.queryByText('old context')).toBeNull();
  expect(requests[5].url).toContain('context=team%2Ftwo');
  await send(3, { text: 'stale' }); expect(screen.queryByText('stale')).toBeNull();
});

it('cancels on hide and local pause, resumes only when appropriate, and stops on unmount', async () => {
  visible(false);
  const view = render(<PodCardLogs {...props}/>);
  expect(requests).toHaveLength(0);
  visible(true); expect(requests).toHaveLength(1);
  visible(false); expect(requests[0].init.signal!.aborted).toBe(true);
  await tick(15_000); expect(requests).toHaveLength(1);
  visible(true); await send(1, { text: 'paused snapshot' }); await tick(5000);
  fireEvent.click(screen.getByRole('button', { name: 'Pause logs' }));
  expect(requests[2].init.signal!.aborted).toBe(true);
  expect(screen.getByText('paused snapshot')).toBeTruthy(); expect(screen.getByRole('status').textContent).toMatch(/paused/i);
  visible(false); visible(true); await tick(15_000); expect(requests).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'Resume logs' }));
  expect(requests).toHaveLength(4);
  view.unmount(); expect(requests[3].init.signal!.aborted).toBe(true);
  await tick(30_000); expect(requests).toHaveLength(4);
});

it('limits six panels to three active reads and drops stale queued selections and removed panels', async () => {
  function group(ids: string[]) {
    return <>{ids.map(id => <PodCardLogs key={id} {...props} uid={id} pod={pod(id, 'shop', id)}/>)}</>;
  }
  const view = render(group(['one', 'two', 'three', 'four', 'five', 'six']));
  const names = () => requests.map(r => new URL(r.url, 'https://local').searchParams.get('name'));
  expect(names()).toEqual(['one', 'two', 'three']);
  // Four is removed before it gets a slot, five changes container while
  // queued, and six should still get its turn before the new selection.
  fireEvent.change(screen.getAllByRole('combobox')[4], { target: { value: 'unknown' } });
  view.rerender(group(['one', 'two', 'three', 'five', 'six']));
  await send(2, { text: 'three' }); expect(names()).toEqual(['one', 'two', 'three', 'six']);
  await send(0, { text: 'one' }); expect(names()).toEqual(['one', 'two', 'three', 'six', 'five']);
  expect(requests[4].url).toContain('container=unknown');
  await tick(5000); expect(requests).toHaveLength(5); // retries for one and three are queued
  visible(false); await tick(5000);
  expect(requests).toHaveLength(5);
  expect([1, 3, 4].every(n => requests[n].init.signal!.aborted)).toBe(true);
  visible(true); expect(names().slice(5)).toEqual(['one', 'two', 'three']);
});

it('distinguishes inventory, empty, clipped, permission and missing-Pod states without retaining stale text', async () => {
  const waiting = pod();
  waiting.manifest.spec = { containers: [{ name: 'app' }] };
  waiting.manifest.status = { containerStatuses: [{ name: 'app', state: { waiting: {} } }] };
  const view = render(<PodCardLogs {...props} pod={waiting}/>);
  expect(screen.getByText('Container waiting.')).toBeTruthy();
  expect(screen.queryByRole('combobox')).toBeNull();
  await send(0, { text: '' }); expect(screen.getByText('No log lines returned.')).toBeTruthy();
  await tick(5000); await send(1, { text: '<img>' + 'x'.repeat(65_536) });
  expect(screen.getByLabelText('Log output for web / app').textContent).toBe('x'.repeat(65_536));
  expect(screen.getByRole('status').textContent).toMatch(/truncated/i);
  await tick(5000); await send(2, { text: '<img>', truncated: true });
  expect(screen.getByText('<img>').querySelector('img')).toBeNull();
  expect(screen.getByRole('status').textContent).toMatch(/truncated/i);
  await tick(5000); await send(3, {}, 403);
  expect(screen.queryByLabelText('Log output for web / app')).toBeNull();
  expect(screen.getByRole('status').textContent).toMatch(/permission denied/i);
  await tick(5000); await send(4, { error: 'Selected Pod was replaced.' }, 404);
  expect(screen.getByRole('status').textContent).toMatch(/unavailable.*404.*Pod was replaced/i);
  view.rerender(<PodCardLogs {...props} pod={{ ...waiting, manifest: {} }}/>);
  expect(screen.getByText('No containers available.')).toBeTruthy();
  await tick(5000); expect(requests).toHaveLength(5);
});
