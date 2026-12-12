import { object, text, type Resource } from './model';

const records = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
export const isPod = (n: Resource) => n.apiVersion === 'v1' && n.kind === 'Pod';
export const podUid = (n?: Resource) => text(object(n?.manifest.metadata).uid);
export const isRunning = (n: Resource) => {
  const phase = text(object(n.manifest.status).phase);
  return !object(n.manifest.metadata).deletionTimestamp &&
    (phase ? phase === 'Running' : /^(Running|Ready)$/.test(n.status));
};

export function containers(n?: Resource) {
  const spec = object(n?.manifest.spec), status = object(n?.manifest.status);
  return (['containers', 'initContainers', 'ephemeralContainers'] as const).flatMap((key, i) => {
    const statuses = records(status[['containerStatuses', 'initContainerStatuses', 'ephemeralContainerStatuses'][i]]);
    return records(spec[key]).flatMap(c => {
      if (typeof c.name !== 'string' || !c.name) return [];
      const state = object(statuses.find(s => s.name === c.name)?.state);
      return [{ name: c.name, unavailable: state.waiting ? 'waiting' : state.terminated ? 'terminated' : '' }];
    });
  });
}

export function eventRows(nodes: Resource[]) {
  return nodes.filter(n => n.kind === 'Event' && (n.apiVersion === 'v1' || n.apiVersion.startsWith('events.k8s.io/'))).map(n => {
    const m = n.manifest, ref = object(m.regarding || m.involvedObject);
    const timestamp = text(object(m.series).lastObservedTime || m.lastTimestamp || m.deprecatedLastTimestamp || m.eventTime || object(m.metadata).creationTimestamp);
    return { id: n.id, type: text(m.type, n.status), reason: text(m.reason, 'Event'),
      subject: [text(ref.kind), text(ref.name)].filter(Boolean).join('/') || n.name, timestamp };
  }).sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
}

export type Step = { label: string; detail: string; status: 'ok' | 'info' | 'error'; durationMs?: number; at?: string };
export type Result = { output: string; ok: boolean; simulated: boolean; steps: Step[]; exitCode?: number };
export type OutputStream = 'stdout' | 'stderr';
export type ProgressFrame = { type: 'step'; step: Step } | { type: 'output'; stream: OutputStream; text: string };
export const MAX_STEPS = 64;
export const MAX_OUTPUT = 65536;
export const limitOutput = (s: string) => s.length <= MAX_OUTPUT ? s : `${s.slice(0, MAX_OUTPUT)}\n[Display limit reached]`;

export async function responseData(response: Response) {
  try { return object(await response.json()); }
  catch { throw Error(`Unreadable server response (HTTP ${response.status}).`); }
}
function commandStep(value: unknown): Step {
  const s = object(value);
  if (typeof s.label !== 'string' || typeof s.detail !== 'string' || (s.status !== 'ok' && s.status !== 'info' && s.status !== 'error')) {
    throw Error('Invalid command trace from the server.');
  }
  return { label: s.label, detail: s.detail, status: s.status,
    ...(typeof s.durationMs === 'number' && Number.isFinite(s.durationMs) && s.durationMs >= 0 ? { durationMs: s.durationMs } : {}),
    ...(typeof s.at === 'string' && s.at ? { at: s.at } : {}) };
}

function commandResult(value: unknown, response: Response): Result {
  const data = object(value);
  if (typeof data.ok !== 'boolean' || typeof data.output !== 'string' || typeof data.simulated !== 'boolean' || !Array.isArray(data.steps)) {
    throw Error(text(data.error || data.message).slice(0, 1000) || `Invalid command response (HTTP ${response.status}).`);
  }
  return { ok: response.ok && data.ok, output: limitOutput(data.output), steps: data.steps.slice(-MAX_STEPS).map(commandStep), simulated: data.simulated,
    ...(typeof data.exitCode === 'number' && Number.isInteger(data.exitCode) ? { exitCode: data.exitCode } : {}) };
}

async function readCommandStream(response: Response, signal: AbortSignal, onFrame?: (frame: ProgressFrame) => void): Promise<Result> {
  if (!response.body) throw Error('Command response has no stream.');
  const reader = response.body.getReader(), decoder = new TextDecoder();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let pending = '', done = false;
  function line(raw: string) {
    if (!raw.trim()) return;
    // Bound a damaged stream that never sends a record separator.
    if (raw.length > 1024 * 1024) throw Error('Command frame exceeds the display limit.');
    let frame;
    try { frame = object(JSON.parse(raw)); } catch { throw Error('Unreadable frame in command stream.'); }
    if (frame.type === 'result') return commandResult(frame.result, response);
    if (frame.type === 'step') onFrame?.({ type: 'step', step: commandStep(frame.step) });
    else if (frame.type === 'output' && (frame.stream === 'stdout' || frame.stream === 'stderr') && typeof frame.text === 'string') {
      onFrame?.({ type: 'output', stream: frame.stream, text: frame.text });
    } else throw Error('Invalid frame in command stream.');
  }
  try {
    while (!done) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      done = chunk.done;
      const lines = (pending + decoder.decode(chunk.value, { stream: !done })).split('\n');
      pending = done ? '' : lines.pop()!;
      for (const raw of lines) {
        const result = line(raw);
        if (result) return result;
      }
      if (pending.length > 1024 * 1024) throw Error('Command frame exceeds the display limit.');
    }
    throw Error('Connection closed before a command result was received. Server completion is unknown.');
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!done) cancel();
    reader.releaseLock();
  }
}

export async function runCommand(context: string, namespace: string, command: string, signal: AbortSignal,
  { stdin, onFrame }: { stdin?: string; onFrame?: (frame: ProgressFrame) => void } = {}): Promise<Result> {
  const response = await fetch('/api/playground/command', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json', 'X-Atlas-Action': 'playground', Accept: 'application/x-ndjson' },
    body: JSON.stringify({ context, namespace, command, stdin }),
  });
  if (response.headers?.get('Content-Type')?.toLowerCase().includes('application/x-ndjson')) {
    return readCommandStream(response, signal, onFrame);
  }
  return commandResult(await responseData(response), response);
}
