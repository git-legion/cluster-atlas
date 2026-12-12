import { useEffect, useRef, useState } from 'react';
import { FileText, Globe2, RefreshCw, TerminalSquare, X } from 'lucide-react';
import { DEMO, object, text, type Resource } from './model';
import type { PortChoice, Row, Scheme } from './monitor-data';

const TIMEOUT_MS = 20000, DISPLAY_LIMIT = 65536;
type Output = { text: string; truncated: boolean; status?: number; contentType?: string };
type Result = { pending: boolean; output?: Output; error?: string };

function urlFor(path: string, context: string, node: Resource, params: Record<string, string>) {
  return `/api/${path}?${new URLSearchParams({ context, namespace: node.namespace, name: node.name, ...params })}`;
}
async function read(url: string, signal: AbortSignal, preview: boolean): Promise<Output> {
  const response = await fetch(url, { method: 'GET', signal, cache: 'no-store', headers: { Accept: 'application/json' } });
  if (!response.ok) {
    let message = '';
    try { const data = object(await response.json()); message = text(data.error || data.message).slice(0, 500); } catch { /* Proxy may return a non-JSON error. */ }
    throw Error(message || `Read failed (HTTP ${response.status}).`);
  }
  const data = object(await response.json());
  if (typeof data.text !== 'string' || typeof data.truncated !== 'boolean' || (preview && (typeof data.status !== 'number' || typeof data.contentType !== 'string')))
    throw Error('The server returned an invalid read response.');
  return { text: data.text.slice(0, DISPLAY_LIMIT), truncated: data.truncated || data.text.length > DISPLAY_LIMIT,
    ...(preview ? { status: Number(data.status), contentType: text(data.contentType) } : {}) };
}

// Mounted only for an explicitly opened target; callers key by the complete
// request URL. Retain the last result during a refresh of that same target.
function OutputPanel({ url, preview = false }: { url: string; preview?: boolean }) {
  const [version, setVersion] = useState(0), [follow, setFollow] = useState(false);
  const [followMs,setFollowMs]=useState(5000);
  const [result, setResult] = useState<Result>({ pending: true });
  const outputRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      controller.abort();
      if (active) setResult({ pending: false, error: 'The read timed out. You can retry it.' });
    }, TIMEOUT_MS);
    setResult(old => ({ ...old, pending: true, error: undefined }));
    read(url, controller.signal, preview).then(output => {
      if (active && !controller.signal.aborted) setResult({ pending: false, output });
    }).catch(err => {
      if (active && !controller.signal.aborted) setResult({ pending: false, error: err instanceof Error ? err.message : 'Read failed.' });
    }).finally(() => window.clearTimeout(timeout));
    return () => { active = false; controller.abort(); window.clearTimeout(timeout); };
  }, [url, version, preview]);
  // Schedule after completion, never overlap requests or append duplicate tails.
  useEffect(() => {
    if (!follow || result.pending) return;
    const timer = window.setTimeout(() => setVersion(v => v + 1), followMs);
    return () => window.clearTimeout(timer);
  }, [follow, followMs, result]);
  useEffect(() => {
    if (follow && outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [follow, result.output]);
  return <>
    <div className="mon-output-tools">
      <button type="button" className="mon-button" disabled={result.pending} onClick={() => setVersion(v => v + 1)}><RefreshCw/>Refresh {preview ? 'response' : 'logs'}</button>
      {!preview && <><label className="mon-check"><input type="checkbox" checked={follow} onChange={e => setFollow(e.target.checked)}/>Follow every {followMs/1000} s</label>
        <label className="mon-check">Log refresh<select value={followMs} onChange={e=>setFollowMs(Number(e.target.value))}><option value={5000}>5 seconds</option><option value={10000}>10 seconds</option></select></label></>}
    </div>
    <div className="mon-read-status" role="status">{result.pending ? 'Reading…' : result.error ? 'Read failed' :
      preview ? `HTTP ${result.output?.status} · ${result.output?.contentType || 'Content type not reported'}` : 'Log tail received'}{result.output?.truncated && ' · Truncated'}</div>
    {result.error && <p className="mon-error" role="alert">{result.error}</p>}
    {result.output && <pre ref={outputRef} className="mon-output" tabIndex={0} aria-label={preview ? 'Response body (plain text)' : 'Container log text'}>{result.output.text || (preview ? '(Empty response body)' : '(No log lines returned)')}</pre>}
  </>;
}

function Logs({ row, context }: { row: Row; context: string }) {
  const [container, setContainer] = useState(row.containers[0]), [previous, setPrevious] = useState(false);
  const current = row.containers.includes(container) ? container : row.containers[0];
  if (!current) return <p>No container names reported.</p>;
  const url = urlFor('pod-logs', context, row.node, { container: current, previous: String(previous) });
  return <>
    <div className="mon-settings">
      <label>Container<select value={current} onChange={e => setContainer(e.target.value)}>{row.containers.map(name => <option key={name}>{name}</option>)}</select></label>
      <label className="mon-check"><input type="checkbox" checked={previous} onChange={e => setPrevious(e.target.checked)}/>Previous instance</label>
    </div>
    <OutputPanel key={url} url={url}/>
  </>;
}

function PreviewRead({ url, demo }: { url: string; demo: boolean }) {
  const [opened, setOpened] = useState(false);
  return opened ? <OutputPanel url={url} preview/> : <button type="button" className="mon-button mon-accent" onClick={() => setOpened(true)}><FileText/>{demo ? 'Read simulated response' : 'Read response'}</button>;
}
function Preview({ row, context }: { row: Row; context: string }) {
  const [choice, setChoice] = useState<PortChoice>(row.ports[0]);
  if (!row.ports.length) return <p>No declared TCP ports available.</p>;
  const { port, scheme } = choice && row.ports.some(p => p.port === choice.port) ? choice : row.ports[0];
  const url = urlFor('workload-response', context, row.node, { kind: row.node.kind, port: String(port), scheme });
  return <>
    <p>Read the HTTP root path (<code>/</code>) on this port as plain text. A 404 can mean the app serves a different path; this check is separate from Pod readiness.</p>
    <div className="mon-settings">
      <label>Port<select value={port} onChange={e => setChoice(row.ports.find(p => p.port === Number(e.target.value))!)}>{row.ports.map(p => <option key={p.port}>{p.port}</option>)}</select></label>
      <label>Scheme<select value={scheme} onChange={e => setChoice({ port, scheme: e.target.value as Scheme })}><option value="http">HTTP</option><option value="https">HTTPS</option></select></label>
    </div>
    <PreviewRead key={url} url={url} demo={context === DEMO}/>
  </>;
}

export function MonitorReaders({ row, context }: { row: Row; context: string }) {
  const [tool, setTool] = useState<'logs' | 'response' | null>(null);
  const logsButton = useRef<HTMLButtonElement>(null), responseButton = useRef<HTMLButtonElement>(null);
  const demo = context === DEMO, pod = row.node.kind === 'Pod';
  return <div className="mon-readers">
    <div className="mon-actions">
      {pod && <button type="button" ref={logsButton} className="mon-button" disabled={!row.containers.length} title={row.containers.length ? undefined : 'No container names reported'} aria-expanded={tool === 'logs'} onClick={() => setTool(tool === 'logs' ? null : 'logs')}><TerminalSquare/>{demo ? 'Simulated logs' : 'Pod logs'}</button>}
      <button type="button" ref={responseButton} className="mon-button" disabled={!row.ports.length} title={row.ports.length ? undefined : 'No declared TCP ports'} aria-expanded={tool === 'response'} onClick={() => setTool(tool === 'response' ? null : 'response')}><Globe2/>{demo ? 'Simulated response preview' : 'Response preview'}</button>
    </div>
    {!row.ports.length && <p className="mon-read-status">Response preview unavailable: no declared TCP ports.</p>}
    {pod && !row.containers.length && <p className="mon-read-status">Logs unavailable: no container names reported.</p>}
    {tool && <section className="mon-reader" aria-label={tool === 'logs' ? 'Log viewer' : 'HTTP response preview'}>
      <div className="mon-reader-title"><strong>{tool === 'logs' ? 'Container logs' : 'HTTP response preview'}</strong>{demo && <span className="mon-tag">Simulated</span>}
        <button type="button" aria-label="Close reader" className="icon-button" onClick={() => { (tool === 'logs' ? logsButton : responseButton).current?.focus(); setTool(null); }}><X/></button></div>
      {tool === 'logs' ? <Logs row={row} context={context}/> : <Preview row={row} context={context}/>}
    </section>}
  </div>;
}
