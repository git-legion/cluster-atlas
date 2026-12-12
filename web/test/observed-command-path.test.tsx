// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PlaygroundCommands } from '../src/PlaygroundCommands';
import { DEMO } from '../src/model';
import type { Result, Step } from '../src/playground-data';

const command = 'kubectl run nginx-pod --image=nginx';
const at = '2026-12-11T08:13:59.983Z';
const launch: Step = { label: 'kubectl started', detail: 'Process started.', status: 'ok', at };
const post: Step = { label: 'POST /api/v1/namespaces/shop/pods', detail: 'HTTP 201', status: 'ok', durationMs: 42, at };
const result: Result = { ok: true, simulated: false, output: 'pod/nginx-pod created\n', steps: [launch, post], exitCode: 0 };
const record = (obj: object) => `${JSON.stringify(obj)}\r\n`;
const step = (s: Step) => record({ type: 'step', step: s });
const out = (stream: string, text: string) => record({ type: 'output', stream, text });
const terminal = () => screen.getByLabelText('Kubernetes command output').textContent;
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const selectRun = (n: number) => fireEvent.change(screen.getByLabelText('Command history'), { target: { value: `${n}` } });
const afterRun = vi.fn((cmd: string, r: Result) => <p>Observe {cmd} ({r.exitCode})</p>);
const view = (context = 'team/one', namespace = 'shop') =>
  <PlaygroundCommands context={context} namespace={namespace} renderAfterRun={afterRun}/>;

function streams() {
  const enc = new TextEncoder();
  const requests: { init: RequestInit; stream: ReadableStreamDefaultController<Uint8Array>; canceled: ReturnType<typeof vi.fn> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const canceled = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(stream) { requests.push({ init, stream, canceled }); }, cancel: canceled });
    return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson; charset=UTF-8' } });
  }));
  return {
    requests, async send(i: number, part: string | Uint8Array, close = false) {
      await act(async () => { const c = requests[i].stream; c.enqueue(typeof part === 'string' ? enc.encode(part) : part); if (close) c.close(); });
    },
  };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); afterRun.mockClear(); });

it('edits a write without sending it; follows reported HTTP stages and separate output streams before the final result', async () => {
  const { requests, send } = streams();
  render(view());
  click(`Edit ${command}`);
  const editor = screen.getByLabelText('Kubernetes command') as HTMLInputElement;
  expect(editor.value).toBe(command); expect(document.activeElement).toBe(editor);
  expect(requests).toHaveLength(0);
  click('Run');
  expect(JSON.parse(String(requests[0].init.body))).toEqual({ context: 'team/one', namespace: 'shop', command });
  expect(requests[0].init.headers).toMatchObject({ Accept: 'application/x-ndjson', 'X-Atlas-Action': 'playground' });
  expect(screen.getByRole('heading', { name: 'Observed command path' })).toBeTruthy();
  expect(screen.queryByRole('group', { name: 'Protocol map' })).toBeNull();
  await send(0, '\r\n' + step(launch));
  expect(screen.getByText('Process started.')).toBeTruthy();
  await send(0, step(post).slice(0, 15));
  expect(screen.queryByText('HTTP 201')).toBeNull();
  await send(0, step(post).slice(15) + out('stderr', 'advisory\n'));
  expect(screen.getByText('HTTP 201')).toBeTruthy(); expect(screen.getByText('Measured: 42 ms')).toBeTruthy();
  expect(screen.getByTitle(at).getAttribute('datetime')).toBe(at);
  click(/Inspect stage 1:/);
  const bytes = new TextEncoder().encode(out('stdout', 'pod créé ✓\n'));
  const cut = bytes.indexOf(0xe2) + 1; // inside the UTF-8 checkmark, not just between frames
  await send(0, bytes.slice(0, cut));
  expect(terminal()).toBe('advisory\n');
  await send(0, bytes.slice(cut));
  expect(terminal()).toBe('advisory\npod créé ✓\n');
  click(/stdout received/); expect(terminal()).toBe('pod créé ✓\n');
  click(/stderr received/); expect(terminal()).toBe('advisory\n');
  expect(screen.getByText('Process started.')).toBeTruthy();
  click('Follow latest'); expect(screen.getByText('HTTP 201')).toBeTruthy();
  expect(screen.queryByText(/Exit code: 0/)).toBeNull();
  expect(afterRun).not.toHaveBeenCalled();
  // The terminal record is valid even without a trailing newline.
  await send(0, JSON.stringify({ type: 'result', result }), true);
  expect(screen.getByText('Exit code: 0')).toBeTruthy();
  expect(screen.getByText(`Observe ${command} (0)`)).toBeTruthy();
  expect(within(screen.getByRole('list', { name: 'Execution stages' })).getAllByRole('listitem')).toHaveLength(2);
});

it('sends multiline stdin exactly as edited and does not attach it to an unrelated command', async () => {
  const { requests, send } = streams();
  render(view());
  click('Edit kubectl apply -f -');
  const yaml = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\n';
  fireEvent.change(screen.getByLabelText('Standard input (optional)'), { target: { value: yaml } });
  expect(requests).toHaveLength(0); click('Run');
  expect(JSON.parse(String(requests[0].init.body))).toEqual({ context: 'team/one', namespace: 'shop', command: 'kubectl apply -f -', stdin: yaml });
  await send(0, record({ type: 'result', result: { ...result, simulated: true } }), true);
  expect(afterRun).not.toHaveBeenCalled();
  click(`Edit ${command}`); click('Run');
  expect(JSON.parse(String(requests[1].init.body))).not.toHaveProperty('stdin');
});

it('keeps process-start evidence on long streams and preserves a pinned stage across the terminal result', async () => {
  const { send } = streams();
  render(view()); click('Run kubectl get pods');
  const started = { ...launch, label: 'kubectl process started' };
  await send(0, step(started) + Array.from({ length: 68 }, (_, i) => step({ ...post, label: `GET /discovery/${i}` })).join(''));
  expect(screen.getByText(/64 of 69 reported stages shown/)).toBeTruthy();
  click(/Inspect stage 1: kubectl process started/);
  expect(screen.getByText('Process started.')).toBeTruthy();
  await send(0, record({ type: 'result', result: { ...result, steps: [started, post] } }), true);
  expect(screen.getByText('Follow latest')).toBeTruthy(); expect(screen.getByText('Process started.')).toBeTruthy();
  click('Follow latest'); expect(screen.getByText('HTTP 201')).toBeTruthy();
});

it.each([
  ['disconnect', '', /Connection closed before a command result/],
  ['malformed frame', '{not json}\n', /Unreadable frame/],
  ['invalid step', record({ type: 'step', step: { ...post, status: 'imaginary' } }), /Invalid command trace/],
] as const)('retains the partial path and terminal output on %s', async (_label, final, message) => {
  const { send } = streams();
  render(view()); click('Run kubectl get pods');
  await send(0, step(launch) + out('stdout', 'partial\n') + final, true);
  expect(screen.getByText('Failed · Run 1')).toBeTruthy();
  expect(terminal()).toBe('partial\n');
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.getByText('Process started.')).toBeTruthy();
  expect(screen.getByText('Exit code not reported')).toBeTruthy();
  expect(screen.queryByRole('group', { name: 'Protocol map' })).toBeNull();
  expect(afterRun).not.toHaveBeenCalled();
});

it('isolates active progress from history selection and retains the canceled trace without an invented exit', async () => {
  const { requests, send } = streams();
  const app = render(view()); click('Run kubectl get pods');
  await send(0, record({ type: 'result', result: { ...result, ok: false, exitCode: 1, output: 'access denied' } }), true);
  expect(terminal()).toBe('access denied'); expect(screen.getByText('Exit code: 1')).toBeTruthy();
  click(`Edit ${command}`); click('Run');
  await send(1, step(launch) + out('stderr', 'some warning\n'));
  selectRun(1);
  await send(1, step(post) + out('stdout', 'partial creation output\n'));
  expect(terminal()).toBe('access denied'); expect(screen.getByText('Exit code: 1')).toBeTruthy();
  click('Cancel');
  expect(requests[1].init.signal?.aborted).toBe(true);
  selectRun(2); expect(terminal()).toBe('some warning\npartial creation output\n');
  expect(screen.getByText('HTTP 201')).toBeTruthy(); expect(screen.getByText(/Server completion is unknown/)).toBeTruthy();
  expect(screen.getByText('Exit code not reported')).toBeTruthy();
  click('Run kubectl get pods'); await send(2, step(launch));
  app.rerender(view('team/two'));
  expect(requests[2].init.signal?.aborted).toBe(true); expect(requests[2].canceled).toHaveBeenCalled();
  expect((screen.getByLabelText('Command history') as HTMLSelectElement).disabled).toBe(true);
  click('Run kubectl get pods'); await send(3, step(launch)); app.unmount();
  expect(requests[3].init.signal?.aborted).toBe(true); expect(afterRun).not.toHaveBeenCalled();
});

it('keeps the demo guide available and never starts downstream observation for a demo scope', async () => {
  const { send } = streams();
  render(view(DEMO)); click('Run kubectl get pods');
  await send(0, record({ type: 'result', result }), true);
  expect(screen.getByText('Simulated trace')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Kubernetes protocol walkthrough' })).toBeTruthy();
  expect(afterRun).not.toHaveBeenCalled();
});
