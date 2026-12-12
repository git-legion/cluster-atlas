import { useEffect, useRef, useState } from 'react';
import { FileText, Pause, Play } from 'lucide-react';
import { DEMO, object, type Resource } from './model';
import { containers, isPod, podUid } from './playground-data';
import './pod-card-logs.css';

type Props = { context: string; namespace: string; pod: Resource; uid: string; interval: number; enabled: boolean; suspended?: boolean };
type Tail = { text: string; truncated: boolean } | { error: string };
const TEXT_LIMIT = 64 * 1024;
const MAX_READS = 3;
let activeReads = 0;
const waiting = new Set<() => void>();

// All panels share three slots. Queued work holds no network resources and
// disappears immediately on abort; active work owns its slot through body decoding.
function enqueue(signal: AbortSignal, read: () => Promise<void>) {
  if (signal.aborted) return;
  const cancel = () => { waiting.delete(start); };
  const start = () => {
    waiting.delete(start);
    signal.removeEventListener('abort', cancel);
    activeReads++;
    void read().finally(() => {
      activeReads--;
      waiting.values().next().value?.();
    });
  };
  if (activeReads < MAX_READS) start();
  else {
    waiting.add(start);
    signal.addEventListener('abort', cancel, { once: true });
  }
}

async function readTail(url: string, signal: AbortSignal): Promise<Tail> {
  const response = await fetch(url, { method: 'GET', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', signal,
    headers: { Accept: 'application/json' } });
  const data = object(await response.json().catch(() => null));
  if (response.status === 401) return { error: 'Authentication required to read Pod logs.' };
  if (response.status === 403) return { error: 'Permission denied. Reading this tail requires access to the Pod and its logs.' };
  if (!response.ok) {
    const reason = typeof data.error === 'string' ? data.error.slice(0, 320) : '';
    return { error: `Logs unavailable (HTTP ${response.status}).${reason ? ` ${reason}` : ''}` };
  }
  if (typeof data.text !== 'string') return { error: 'Logs unavailable: invalid log response.' };
  return { text: data.text.slice(-TEXT_LIMIT), truncated: data.truncated === true || data.text.length > TEXT_LIMIT };
}

// Keyed by the entire pinned URL, so a change of identity cannot paint even
// one frame of another container's text, including while paused or queued.
function LogWindow({ url, interval, paused, name }: { url: string; interval: number; paused: boolean; name: string }) {
  const [tail, setTail] = useState<Tail | null>(null);
  const [hidden, setHidden] = useState(() => document.hidden);
  const output = useRef<HTMLPreElement>(null), followEnd = useRef(true);

  useEffect(() => {
    let active = true;
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const cancel = () => {
      clearTimeout(timer);
      request?.abort();
      request = undefined;
    };
    const poll = () => {
      if (!active || paused || document.hidden || request) return;
      const current = new AbortController();
      request = current;
      const isCurrent = () => active && request === current && !document.hidden;
      enqueue(current.signal, async () => {
        if (!isCurrent()) return;
        const timeout = setTimeout(() => current.abort(), 20_000);
        try {
          const next = await readTail(url, current.signal);
          if (isCurrent()) setTail(current.signal.aborted ? { error: 'Log read timed out.' } : next);
        } catch {
          if (isCurrent()) setTail({ error: current.signal.aborted ? 'Log read timed out.' : 'Logs unavailable: the read failed.' });
        } finally {
          clearTimeout(timeout);
          if (isCurrent()) {
            request = undefined;
            timer = setTimeout(poll, Math.max(250, interval));
          }
        }
      });
    };
    const visibility = () => {
      setHidden(document.hidden);
      if (document.hidden) cancel();
      else if (!request) { clearTimeout(timer); poll(); }
    };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => { active = false; cancel(); document.removeEventListener('visibilitychange', visibility); };
  }, [url, interval, paused]);

  const text = tail && 'text' in tail ? tail.text : undefined;
  useEffect(() => {
    if (output.current && followEnd.current) output.current.scrollTop = output.current.scrollHeight;
  }, [text]);
  const mode = paused ? 'Paused.' : hidden ? 'Paused while this tab is hidden.' : !tail ? 'Waiting for the first log read…' : 'error' in tail ? '' : 'Following.';
  const detail = !tail ? '' : 'error' in tail ? tail.error : tail.truncated ? 'Truncated · showing a bounded log tail.' : '';
  return <>
    <p className="pcl-status" role="status">{[mode, detail].filter(Boolean).join(' ')}</p>
    {text !== undefined && <pre className="pcl-window" tabIndex={0} aria-label={`Log output for ${name}`} ref={output}
      onScroll={e => { const el = e.currentTarget; followEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16; }}>
      {text || 'No log lines returned.'}</pre>}
  </>;
}

function Panel({ context, namespace, pod, uid, interval, enabled, suspended=false }: Props) {
  const options = containers(pod);
  const statuses = object(pod.manifest.status).containerStatuses;
  const runningApps = new Set((Array.isArray(statuses) ? statuses : []).map(object)
    .filter(status => object(status.state).running).map(status => status.name));
  const [choice, setChoice] = useState(''), [paused, setPaused] = useState(false);
  const selected = options.find(c => c.name === choice) ?? options.find(c => runningApps.has(c.name))
    ?? options.find(c => !c.unavailable) ?? options[0];
  const inventoryUID = podUid(pod);
  const unavailable = !enabled ? 'Log polling is off.'
    : !context || !namespace || !pod.name || namespace !== pod.namespace || !isPod(pod) ? 'Logs unavailable for this scope.'
    : !uid ? 'Waiting for a verified Pod UID.'
    : inventoryUID && inventoryUID !== uid ? 'Logs unavailable: Pod identity changed.'
    : !selected ? 'No containers available.' : '';
  const url = !unavailable && selected ? `/api/pod-logs?${new URLSearchParams({ context, namespace, name: pod.name, container: selected.name, uid })}` : '';
  return <section className="pod-card-logs" aria-label={`Live logs for ${pod.name}`}>
    <div className="pcl-heading"><h4><FileText size={14} aria-hidden="true"/>Live logs</h4>
      {context === DEMO && <span className="pcl-demo">Simulated</span>}
      {url && <button type="button" disabled={suspended} onClick={() => setPaused(p => !p)}>{paused ? <Play size={13} aria-hidden="true"/> : <Pause size={13} aria-hidden="true"/>}
        {suspended ? 'Updates paused' : paused ? 'Resume logs' : 'Pause logs'}</button>}</div>
    {options.length > 1 ? <label className="pcl-container">Container
      <select value={selected.name} onChange={e => setChoice(e.target.value)}>
        {options.map(c => <option key={c.name} value={c.name}>{c.name}</option>)}</select></label>
      : selected && <div className="pcl-container">Container <code>{selected.name}</code></div>}
    {selected?.unavailable && <p className="pcl-status">Container {selected.unavailable}.</p>}
    {url ? <LogWindow key={url} url={url} interval={interval} paused={paused||suspended} name={`${pod.name} / ${selected.name}`}/>
      : <p className="pcl-status" role="status">{unavailable}</p>}
  </section>;
}

export function PodCardLogs(props: Props) {
  const { context, namespace, pod, uid } = props;
  return <Panel key={JSON.stringify([context, namespace, pod.name, uid])} {...props}/>;
}
