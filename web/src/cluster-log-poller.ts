import { object } from './model';
import { chronological, MAX_LOGS, podLine, tailDelta, type LogRow, type Stream } from './cluster-log-data';

export const ROUND_SIZE = 6, CONCURRENCY = 3, INTERVAL = 4000, TIMEOUT = 15_000;
type Result = { error?: string; truncated?: boolean; gap?: boolean; empty?: boolean };
class ReadError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function read(context: string, stream: Stream, signal: AbortSignal) {
  const { namespace, name, container, uid } = stream;
  const query = new URLSearchParams({ context, namespace, name, container, uid });
  const response = await fetch(`/api/pod-logs?${query}`, { method: 'GET', mode: 'same-origin', credentials: 'same-origin',
    headers: { Accept: 'application/json' }, cache: 'no-store', signal });
  const data = object(await response.json().catch(() => null));
  if (!response.ok) {
    const reason = response.status === 403 ? 'Permission denied' : response.status === 401 ? 'Authentication required'
      : response.status === 404 ? 'Pod missing or replaced' : 'Read failed';
    throw new ReadError(`${reason} (HTTP ${response.status})${typeof data.error === 'string' ? `: ${data.error.slice(0, 250)}` : ''}`, response.status);
  }
  if (typeof data.text !== 'string') throw Error('Invalid Pod log response.');
  return { text: data.text, truncated: data.truncated === true };
}

// One scheduler per mounted context/namespace. Snapshot updates reconcile the
// existing queue without restarting a round or moving new sources to its head.
export class LogPoller {
  private queue: string[] = [];
  private streams = new Map<string, Stream>();
  private checkpoints = new Map<string, Uint32Array>();
  private active = new Map<string, AbortController>();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private busy = false;
  private generation = 0;
  private ordinal = 0;
  private version = 0;
  private listeners = new Set<() => void>();
  readonly results = new Map<string, Result>();
  rows: LogRow[] = [];
  constructor(readonly context: string) {}

  snapshot = () => this.version;
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private notify() { this.version++; for (const fn of this.listeners) fn(); }

  inventory(streams: Map<string, Stream>) {
    this.queue = this.queue.filter(key => streams.has(key));
    for (const key of streams.keys()) if (!this.streams.has(key)) this.queue.push(key);
    for (const key of this.streams.keys()) if (!streams.has(key)) {
      this.active.get(key)?.abort(); this.active.delete(key); this.checkpoints.delete(key); this.results.delete(key);
    }
    this.rows = this.rows.filter(row => streams.has(row.stream!));
    this.streams = streams;
    this.notify();
    if (this.running && !this.busy && !this.timer) this.round();
  }
  start() {
    if (this.running || !this.context) return;
    this.running = true; this.round();
  }
  stop() {
    this.running = false; this.generation++; this.busy = false;
    clearTimeout(this.timer); this.timer = undefined;
    for (const c of this.active.values()) c.abort();
    this.active.clear();
  }
  private round() {
    this.timer = undefined;
    if (!this.running || this.busy || !this.queue.length) return;
    this.busy = true;
    const generation = this.generation;
    const batch = this.queue.splice(0, ROUND_SIZE);
    this.queue.push(...batch);
    let cursor = 0;
    const worker = async () => {
      while (generation === this.generation && cursor < batch.length) {
        const key = batch[cursor++], stream = this.streams.get(key);
        if (!stream) continue;
        const ctrl = new AbortController();
        this.active.set(key, ctrl);
        let timedOut = false;
        const timeout = setTimeout(() => { timedOut = true; ctrl.abort(); }, TIMEOUT);
        const valid = () => generation === this.generation && this.streams.has(key) && this.active.get(key) === ctrl;
        try {
          const tail = await read(this.context, stream, ctrl.signal);
          if (timedOut) throw Error('Read timed out.');
          if (!valid() || ctrl.signal.aborted) continue;
          const delta = tailDelta(this.checkpoints.get(key), tail.text);
          const now = new Date().toISOString();
          const rows = delta.lines.map(line => podLine(line, stream, now, ++this.ordinal));
          // A transient empty read has no overlap information. Keep the old
          // checkpoint instead of duplicating its entire tail on recovery.
          if (delta.fingerprint.length) this.checkpoints.set(key, delta.fingerprint);
          if (rows.length) this.rows = [...this.rows, ...rows].sort(chronological).slice(-MAX_LOGS);
          this.results.set(key, { truncated: tail.truncated || delta.truncated, gap: delta.gap, empty: !tail.text });
          this.notify();
        } catch (e) {
          if (!valid() || (ctrl.signal.aborted && !timedOut)) continue;
          if (e instanceof ReadError && [401, 403, 404].includes(e.status)) {
            this.rows = this.rows.filter(row => row.stream !== key); this.checkpoints.delete(key);
          }
          this.results.set(key, { error: timedOut ? 'Read timed out.' : e instanceof Error ? e.message : 'Log read failed.' });
          this.notify();
        } finally {
          clearTimeout(timeout);
          if (this.active.get(key) === ctrl) this.active.delete(key);
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(CONCURRENCY, batch.length) }, worker)).then(() => {
      if (generation !== this.generation) return;
      this.busy = false;
      if (this.running && this.queue.length) this.timer = setTimeout(() => this.round(), INTERVAL);
    });
  }
}
