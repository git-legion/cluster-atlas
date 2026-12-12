import { useEffect, useRef, useState } from 'react';
import { FileText, RefreshCw, X } from 'lucide-react';
import { DEMO, text } from './model';
import { responseData } from './playground-data';

type Props = { context: string; namespace: string; pod: string; container: string };
const LIMIT = 65536;

function Tail({ url }: { url: string }) {
  const [revision, refresh] = useState(0), [follow, setFollow] = useState(false);
  const [result, setResult] = useState<{ pending: boolean; data?: string; truncated?: boolean; error?: string }>({ pending: true });
  const output = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const request = new AbortController();
    const failed = (error: string) => { setFollow(false); setResult(old => ({ ...old, pending: false, error })); };
    const timeout = window.setTimeout(() => { request.abort(); failed('Log read timed out. Refresh to retry.'); }, 20000);
    setResult(old => ({ ...old, pending: true, error: undefined }));
    (async () => {
      const response = await fetch(url, { signal: request.signal, cache: 'no-store', mode: 'same-origin', headers: { Accept: 'application/json' } });
      const data = await responseData(response);
      if (!response.ok) throw Error(text(data.error || data.message).slice(0, 1000) || `Log read failed (HTTP ${response.status}).`);
      if (typeof data.text !== 'string') throw Error('Invalid log response from the server.');
      if (!request.signal.aborted) setResult({ pending: false, data: data.text.slice(-LIMIT), truncated: data.truncated === true || data.text.length > LIMIT });
    })().catch(error => {
      if (!request.signal.aborted) failed(error instanceof Error ? error.message : 'Log read failed.');
    }).finally(() => window.clearTimeout(timeout));
    return () => { request.abort(); window.clearTimeout(timeout); };
  }, [url, revision]);
  useEffect(() => {
    if (!follow || result.pending || result.error) return;
    const timer = window.setTimeout(() => refresh(n => n + 1), 5000);
    return () => window.clearTimeout(timer);
  }, [follow, result]);
  useEffect(() => {
    if (follow && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [follow, result.data]);
  return <>
    <div className="pg-log-tools"><button className="pg-btn" type="button" disabled={result.pending} onClick={() => refresh(n => n + 1)}><RefreshCw aria-hidden="true"/>Refresh logs</button>
      <label className="pg-check"><input type="checkbox" checked={follow} disabled={!!result.error} onChange={e => setFollow(e.target.checked)}/>Follow every 5 s</label></div>
    <div className="pg-hint" role="status">{result.pending ? 'Reading logs…' : result.error ? 'Log read failed. Follow is off.' : 'Tail received'}{result.truncated && ' · Truncated'}</div>
    {result.error && <p className="pg-notice" role="alert">{result.error}{result.data !== undefined && ' Showing the last received tail.'}</p>}
    {result.data !== undefined && <pre ref={output} tabIndex={0} className="pg-output pg-log-text" aria-label="Container log text">{result.data || '(No log lines returned)'}</pre>}
  </>;
}

export function PlaygroundLogs({ context, namespace, pod, container }: Props) {
  const [open, setOpen] = useState(false);
  const url = `/api/pod-logs?${new URLSearchParams({ context, namespace, name: pod, container })}`;
  return <section className="pg-card" aria-label="Container logs">
    <header className="pg-head"><span className="pg-icon"><FileText/></span><div><div className="pg-kicker">Selected container</div><h2>Log tail</h2></div>
      {context === DEMO && <span className="pg-tag">Simulated logs</span>}</header>
    <p>{pod && container ? <code>{namespace}/{pod}:{container}</code> : 'Select a Pod and container to read their logs.'}</p>
    <button className="pg-btn" type="button" disabled={!pod || !container} aria-expanded={open} onClick={() => setOpen(v => !v)}>
      {open ? <X aria-hidden="true"/> : <FileText aria-hidden="true"/>}{open ? 'Close log tail' : 'Read log tail'}</button>
    {open && <Tail url={url}/>}
  </section>;
}
