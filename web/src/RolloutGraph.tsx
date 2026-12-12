import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Activity, Box, Boxes, ChevronLeft, ChevronRight, CircleDashed, Cuboid, Layers3, Network, Radio, Server, Terminal } from 'lucide-react';
import { simulateRollout, simulatedTail, type DeployTarget, type RolloutPod, type RolloutSample } from './rollout-demo';
import './rollout-graph.css';

export type { DeployTarget, RolloutSample } from './rollout-demo';
type Props = { context: string; target: DeployTarget; onChange?: (sample: RolloutSample) => void; locations?: ReadonlyMap<string,string>; refreshKey?:string;
  renderObservation?:(reading:{sample?:RolloutSample;current:boolean;note?:string})=>ReactNode };
const INTERVAL = 3000;
const pageSize = 8;

class ReadError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
async function getJSON(path: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(path, { method: 'GET', signal, mode: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
  const body: unknown = await res.json().catch(() => undefined);
  if (!res.ok) {
    const message = isRecord(body) && typeof body.error === 'string' ? body.error.slice(0, 800) : '';
    throw new ReadError(message || `Read failed (HTTP ${res.status}).`, res.status);
  }
  return body;
}
const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const string = (x: unknown) => typeof x === 'string' ? x : '';
const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
function list(x: unknown): unknown[] {
  if (x == null) return []; // Kubernetes collections can be encoded as null.
  if (!Array.isArray(x)) throw Error('Invalid collection in rollout response.');
  return x;
}
function named(x: unknown) {
  if (!isRecord(x) || !string(x.uid) || !string(x.name)) throw Error('Missing resource identity in rollout response.');
  return { uid: string(x.uid), name: string(x.name) };
}
function parseSample(raw: unknown, target: DeployTarget): RolloutSample {
  if (!isRecord(raw) || ![raw.uid, raw.kind, raw.name, raw.namespace].every(s => typeof s === 'string' && s)) {
    throw Error('Invalid rollout response: missing workload identity.');
  }
  const { uid, kind, name, namespace } = target;
  if (raw.uid !== uid || raw.name !== name || raw.kind !== kind || raw.namespace !== namespace) {
    throw new ReadError('The response does not match the selected workload identity. Tracking stopped.', 409);
  }
  if (!count(raw.ready) || !count(raw.desired) || !Number.isFinite(Date.parse(string(raw.observedAt)))) {
    throw Error('Invalid rollout counts or observation time.');
  }
  const pods = list(raw.pods).map(x => {
    const id = named(x);
    if (!isRecord(x) || typeof x.ready !== 'boolean') throw Error('Invalid Pod readiness in rollout response.');
    if (kind === 'Pod' && id.uid !== uid) throw new ReadError('The observed Pod was replaced. Tracking stopped.', 409);
    return { ...id, ownerUID: string(x.ownerUID), nodeName: string(x.nodeName), phase: string(x.phase),
      ready: x.ready, containers: list(x.containers).map(string).filter(Boolean),
      runningContainers:list(x.runningContainers).map(string).filter(Boolean), reason: string(x.reason) };
  });
  const events = list(raw.events).map(x => {
    if (!isRecord(x) || !string(x.uid) || !count(x.count)) throw Error('Invalid event in rollout response.');
    return { uid: string(x.uid), at: string(x.at), reason: string(x.reason), subject: string(x.subject),
      type: string(x.type), count: x.count };
  });
  return { uid, kind, name, namespace, observedAt: string(raw.observedAt), desired: raw.desired, ready: raw.ready,
    phase: string(raw.phase), pods, events, replicaSets: list(raw.replicaSets).map(named), warnings: list(raw.warnings).map(string).filter(Boolean) };
}
function usePageVisible() {
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    update();
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}
type Reading = { sample?: RolloutSample; error?: string; stopped?: boolean; retired?: boolean; current?: boolean };
function useRollout({ context, target, onChange, refreshKey }: Props, visible: boolean, attempt: number): Reading {
  const [state, setState] = useState<Reading>({});
  const callback = useRef(onChange);
  const lastChange = useRef('');
  const start = useRef(target.startedAt ?? Date.now());
  const stopped = useRef<number | null>(null);
  const wake=useRef<()=>void>(undefined), lastKey=useRef(refreshKey);
  const { uid, kind, namespace, name, simulated, desired } = target;
  // Parents may reconstruct target or its containers array on every render.
  const containers = JSON.stringify(target.containers ?? []);
  useEffect(() => { callback.current = onChange; }, [onChange]);
  useEffect(() => {
    if (!visible) {
      if (!simulated) setState(old => old.current ? { ...old, current: false } : old);
      return;
    }
    if (stopped.current === attempt) return;
    let active = true, busy=false, changed=false;
    let timer: ReturnType<typeof setTimeout>, deadline: ReturnType<typeof setTimeout>, request: AbortController | undefined;
    const pinned: DeployTarget = { uid, kind, namespace, name, simulated, desired, containers: JSON.parse(containers) };
    const sample = async () => {
      busy=true;changed=false;
      const tick = Date.now();
      let end = false;
      try {
        let next: RolloutSample;
        if (simulated) next = simulateRollout(pinned, start.current, tick);
        else {
          request = new AbortController();
          deadline = setTimeout(() => request?.abort(), 20000);
          const query = new URLSearchParams({ context, namespace, kind, name, uid });
          next = parseSample(await getJSON(`/api/rollout?${query}`, request.signal), pinned);
        }
        if (!active) return;
        const retired = /^(gone|deleted|replaced)$/i.test(next.phase);
        end = retired || (simulated && (next.phase === 'Ready' || next.phase === 'Scaled to zero'));
        setState({ sample: next, stopped: end, retired, current: true });
        const signature = JSON.stringify({ ...next, observedAt: '' });
        if (signature !== lastChange.current) { lastChange.current = signature; callback.current?.(next); }
      } catch (e) {
        if (!active) return;
        const status = e instanceof ReadError ? e.status : 0;
        const retired = [404, 409, 410].includes(status);
        end = retired || [400, 401, 403].includes(status);
        const error = request?.signal.aborted ? 'Rollout read timed out.' : e instanceof Error ? e.message : 'Rollout read failed.';
        setState(previous => ({ sample: previous.sample, error, stopped: end, retired }));
      } finally {
        busy=false;
        clearTimeout(deadline);
        if (active && end) { stopped.current = attempt; wake.current=undefined; }
        if (active && !end) timer = setTimeout(sample, changed?150:Math.max(250, INTERVAL - (Date.now() - tick)));
      }
    };
    wake.current=()=>{if(busy){changed=true;return;}clearTimeout(timer);timer=setTimeout(sample,150);};
    void sample();
    return () => { active = false; wake.current=undefined; clearTimeout(timer); clearTimeout(deadline); request?.abort(); };
  }, [context, uid, kind, name, namespace, simulated, desired, containers, visible, attempt]);
  useEffect(()=>{
    if(lastKey.current!==refreshKey){lastKey.current=refreshKey;wake.current?.();}
  },[refreshKey]);
  return state;
}

function Stamp({ value }: { value: string }) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? <time dateTime={value} title={date.toLocaleString()}>{date.toLocaleTimeString()}</time> : <>Time not reported</>;
}

type GraphNode = {
  id: string; name: string; kind: string; detail: string; glyph: typeof Server;
  tone: 'workload' | 'set' | 'pod' | 'worker' | 'waiting'; pod?: RolloutPod;
};
type PageRow = { pod?: RolloutPod; set?: { uid: string; name: string } };
function mapPage(s: RolloutSample, rows: PageRow[], locations?: ReadonlyMap<string,string>) {
  const workload: GraphNode = { id: 'target', name: s.name, kind: s.kind, glyph: Layers3, tone: 'workload', detail: s.phase || 'Phase not reported' };
  const cols: { title: string; nodes: GraphNode[] }[] = [];
  const links: [string, string][] = [];
  if (s.kind !== 'Pod') cols.push({ title: 'Workload', nodes: [workload] });
  if (s.kind === 'Deployment') {
    const sets = new Map(rows.flatMap(r => r.set ? [[r.set.uid, r.set] as const] : []));
    cols.push({ title: 'Controller', nodes: [...sets.values()].map(rs => {
      const id = `set:${rs.uid}`; links.push(['target', id]);
      return { id, name: rs.name, kind: 'ReplicaSet', tone: 'set', glyph: Boxes, detail: `Owned by ${s.name}` };
    }) });
  }
  const pods: GraphNode[] = [], workers = new Map<string, GraphNode>();
  for (const { pod, set } of rows) {
    if (!pod) continue;
    const id = `pod:${pod.uid}`, nodeID = pod.nodeName ? `node:${pod.nodeName}` : 'unassigned';
    const owner = set ? `ReplicaSet ${set.name}` : s.kind === 'StatefulSet' && pod.ownerUID === s.uid ? `StatefulSet ${s.name}` : '';
    const detail = [pod.phase || 'Phase not reported', pod.ready ? 'Ready' : 'Not ready', pod.reason, owner,
      pod.nodeName ? `Node ${pod.nodeName}` : 'Awaiting scheduling'].filter(Boolean).join(' · ');
    pods.push({ id, name: pod.name, kind: 'Pod', detail, glyph: Box, tone: 'pod', pod });
    if (set) links.push([`set:${set.uid}`, id]);
    else if (s.kind === 'StatefulSet' && pod.ownerUID === s.uid) links.push(['target', id]);
    links.push([id, nodeID]);
    workers.set(nodeID, pod.nodeName ? {
      id: nodeID, name: pod.nodeName, kind: 'Node', detail: locations?.get(pod.nodeName) || 'Assigned node', glyph: Server, tone: 'worker',
    } : { id: nodeID, name: 'Awaiting scheduling', kind: 'Unassigned', detail: 'No nodeName reported', glyph: CircleDashed, tone: 'waiting' });
  }
  if (s.kind === 'Pod' && !pods.length) pods.push({ ...workload, glyph: Box });
  cols.push({ title: 'Pod', nodes: pods }, { title: 'Placement', nodes: [...workers.values()] });
  return { cols, links };
}
function Topology({ context, sample, selected, select, locations }: { context: string; sample: RolloutSample; selected: string; select: (uid: string) => void; locations?: ReadonlyMap<string,string> }) {
  const [page, setPage] = useState(0), [focus, setFocus] = useState('');
  const container = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    if (!container.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => setCompact(entries[0].contentRect.width < 620));
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const sets = new Map(sample.replicaSets.map(rs => [rs.uid, rs]));
  const activeSets = new Set(sample.pods.map(p => p.ownerUID));
  const rows: PageRow[] = [
    ...sample.pods.map(pod => ({ pod, set: sets.get(pod.ownerUID) })),
    ...sample.replicaSets.filter(rs => !activeSets.has(rs.uid)).map(set => ({ set })),
  ];
  const pages = Math.max(1, Math.ceil(rows.length / pageSize)), index = Math.min(page, pages - 1);
  const slice = rows.slice(index * pageSize, (index + 1) * pageSize);
  const { cols, links } = mapPage(sample, slice, locations);
  const height = Math.max(1, ...cols.map(c => c.nodes.length)) * 82 + 10;
  const width = 100 / cols.length - 4, coords = new Map<string, { x: number; y: number }>();
  const nodes = cols.flatMap((col, i) => col.nodes.map((node, j) => {
    coords.set(node.id, { x: (i + 0.5) * 100 / cols.length, y: (j + 0.5) * (height - 10) / col.nodes.length + 5 });
    return node;
  }));
  const focused = nodes.find(n => n.id === focus);
  const card = (node: GraphNode, style?: CSSProperties) => {
    const Icon = node.glyph;
    return <button type="button" className="rg-node" key={node.id} style={style} data-tone={node.tone}
      aria-pressed={node.pod ? selected === node.pod.uid : focus === node.id}
      aria-label={`${node.kind} ${node.name}: ${node.detail}`} title={`${node.name} — ${node.detail}`}
      onClick={() => { setFocus(node.id); if (node.pod) select(node.pod.uid); }}>
      <span key={node.detail} className="rg-observation-flash" aria-hidden="true"/>
      <span className="rg-node-kind"><Icon aria-hidden="true"/>{node.kind}</span><strong>{node.name}</strong>
      {node.pod && <small>{node.pod.ready ? 'Ready' : node.pod.reason || node.pod.phase || 'Not ready'}</small>}
      {node.tone==='worker' && locations?.has(node.name) && <small>{node.detail}</small>}
    </button>;
  };
  return <section className="rg-topology" aria-label="Rollout topology">
    <div className="rg-map-head"><span className="rg-label"><Network aria-hidden="true"/> Ownership &amp; placement</span>
      {pages > 1 && <div className="rg-pages"><button type="button" aria-label="Previous topology page" disabled={index === 0} onClick={() => setPage(index - 1)}><ChevronLeft/></button>
        <span>{index + 1} / {pages}</span><button type="button" aria-label="Next topology page" disabled={index + 1 >= pages} onClick={() => setPage(index + 1)}><ChevronRight/></button></div>}</div>
    <div className="rg-map" ref={container}>
      <div className="rg-cluster"><Network aria-hidden="true"/><span>Cluster context</span> <b>{context}</b></div>
      {compact ? <div className="rg-mobile-paths">
        <span className="rg-mobile-namespace">Namespace <b>{sample.namespace}</b></span>
        {sample.kind !== 'Pod' && card(nodes[0])}
        {slice.map(({ pod, set }) => <div className="rg-mobile-path" key={pod?.uid ?? set?.uid}>
          {set && <span>ReplicaSet <b>{set.name}</b></span>}
          {pod && <>{card(nodes.find(n => n.id === `pod:${pod.uid}`)!)}<span>↳ {pod.nodeName ? <>Node <b>{pod.nodeName}</b> {locations?.get(pod.nodeName)}</> : 'Awaiting scheduling'}</span></>}
        </div>)}
        {sample.kind === 'Pod' && !slice.length && card(nodes[0])}
      </div> : <>
        <div className="rg-domains" style={{ gridTemplateColumns: `${cols.length - 1}fr 1fr` }}>
          <span><Cuboid aria-hidden="true"/>Namespace <b>{sample.namespace}</b></span><span><Server aria-hidden="true"/>Cluster nodes</span>
        </div>
        <div className="rg-columns" style={{ gridTemplateColumns: `repeat(${cols.length},1fr)` }}>{cols.map(c => <span key={c.title}>{c.title}</span>)}</div>
        <div className="rg-plot" style={{ height }}>
          <svg viewBox={`0 0 1000 ${height}`} preserveAspectRatio="none" aria-hidden="true">
            {links.map(([from, to]) => {
              const a = coords.get(from)!, b = coords.get(to)!;
              const x1 = (a.x + width / 2) * 10, x2 = (b.x - width / 2) * 10, mid = (x1 + x2) / 2;
              return <path key={`${from}|${to}`} data-wait={to === 'unassigned'} data-active={!!selected && [from, to].includes(`pod:${selected}`)}
                d={`M${x1} ${a.y} C${mid} ${a.y},${mid} ${b.y},${x2} ${b.y}`}/>;
            })}
          </svg>
          {nodes.map(node => { const p = coords.get(node.id)!; return card(node, { left: `${p.x}%`, top: p.y, width: `${width}%` }); })}
        </div>
      </>}
    </div>
    <p className="rg-caption">{focused ? `${focused.kind} ${focused.name} · ${focused.detail}` : 'Select a resource to inspect it. Select a Pod to choose its logs.'}</p>
    {!sample.pods.length && <p className="rg-empty">{sample.desired === 0 ? 'Zero replicas requested.' : 'No Pods in this observation.'}</p>}
  </section>;
}

function LogTail({ context, namespace, pod, container, simulated, enabled, sample }: {
  context: string; namespace: string; pod: RolloutPod; container: string; simulated: boolean; enabled: boolean; sample: RolloutSample;
}) {
  const [follow, setFollow] = useState(false);
  const [tail, setTail] = useState<{ text?: string; truncated?: boolean; error?: string; busy?: boolean }>({});
  const flight = useRef<AbortController | null>(null);
  const lastAuto = useRef<RolloutSample | null>(null);
  const deadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const output = useRef<HTMLPreElement>(null);
  const demoText = simulated ? simulatedTail(namespace, pod, container) : '';
  const cancel = useCallback(() => {
    const request = flight.current;
    flight.current = null; clearTimeout(deadline.current); request?.abort();
  }, []);
  useEffect(() => {
    if (!enabled) setTail(old => old.busy ? { ...old, busy: false } : old);
    return cancel;
  }, [enabled, cancel]);
  const read = useCallback(async () => {
    if (!enabled || flight.current) return;
    const controller = new AbortController();
    flight.current = controller;
    setTail(t => ({ ...t, busy: true, error: undefined }));
    try {
      let text = demoText, truncated = false;
      if (!simulated) {
        deadline.current = setTimeout(() => controller.abort(), 20000);
        const q = new URLSearchParams({ context, namespace, name: pod.name, container, uid: pod.uid });
        const d = await getJSON(`/api/pod-logs?${q}`, controller.signal);
        if (!isRecord(d) || typeof d.text !== 'string') throw Error('Invalid container log response.');
        text = d.text.slice(-65536); truncated = d.truncated === true || d.text.length > 65536;
      }
      if (flight.current === controller) setTail({ text, truncated });
    } catch (e) {
      if (flight.current === controller) {
        setFollow(false);
        setTail(t => ({ ...t, busy: false, error: controller.signal.aborted ? 'Log read timed out.' : e instanceof Error ? e.message : 'Log read failed.' }));
      }
    } finally {
      if (flight.current === controller) { flight.current = null; clearTimeout(deadline.current); }
    }
  }, [enabled, demoText, simulated, context, namespace, pod.name, pod.uid, container]);
  // The log API addresses a Pod by name. Gate each follow read on a new,
  // identity-checked rollout sample instead of following a stale Pod name.
  useEffect(() => {
    if (enabled && follow && sample !== lastAuto.current) { lastAuto.current = sample; void read(); }
  }, [sample, read, enabled, follow]);
  useEffect(() => { if (follow && output.current) output.current.scrollTop = output.current.scrollHeight; }, [tail.text, follow]);
  return <>
    <div className="rg-log-tools">
      <button type="button" disabled={!enabled || tail.busy} onClick={() => void read()}>{tail.text === undefined ? 'Read logs' : 'Refresh logs'}</button>
      <label><input type="checkbox" checked={follow} disabled={!enabled} onChange={e => {
        lastAuto.current = null; setFollow(e.target.checked);
        if (!e.target.checked) { cancel(); setTail(old => ({ ...old, busy: false })); }
      }}/> Follow logs</label>
    </div>
    {!enabled && <p className="rg-caption">Log reads paused until a current observation is available.</p>}
    {tail.busy && enabled && <p role="status">Reading logs…</p>}
    {tail.error && <p className="rg-notice" role="status">Log read failed: {tail.error} Follow is off.</p>}
    {tail.truncated && <p className="rg-caption">Bounded log tail · earlier lines omitted.</p>}
    {tail.text !== undefined && <pre ref={output} tabIndex={0} aria-label="Rollout container log text">{tail.text || '(No log lines returned)'}</pre>}
  </>;
}

function ScopedGraph(props: Props) {
  const { context, target } = props, visible = usePageVisible();
  const [attempt, retry] = useState(0), [podID, choosePod] = useState(''), [container, chooseContainer] = useState('');
  const { sample, error, stopped, retired, current } = useRollout(props, visible, attempt);
  const pod = sample?.pods.find(p => p.uid === podID);
  const select = (uid: string) => { choosePod(uid); chooseContainer(sample?.pods.find(p => p.uid === uid)?.containers[0] ?? ''); };
  const source = pod?.containers.includes(container) ? container : '';
  const events = [...(sample?.events ?? [])].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const mode = target.simulated ? 'Local simulation' : 'Live rollout';
  const details=<section className="rollout-graph" aria-label={`${mode} for ${target.name}`}>
    <header className="rg-header"><div><span className="rg-label"><Radio aria-hidden="true"/>{mode}</span><h2>{target.name}</h2></div>
      <span className="rg-phase" role="status" data-warn={!!retired || !!error || sample?.phase === 'Failed'}>{retired ? 'Target unavailable' : error ? 'Observation interrupted' : sample?.phase || 'Waiting for observation'}</span></header>
    <div className="rg-scope"><span><Network aria-hidden="true"/>Context <b>{context}</b></span><span><Cuboid aria-hidden="true"/>Namespace <b>{target.namespace}</b></span><span><Layers3 aria-hidden="true"/>{target.kind}</span></div>
    {target.simulated && <p className="rg-demo">Simulation · topology, events and logs are illustrative. No cluster requests.</p>}
    <div className="rg-stats"><div><span className="rg-label">Replicas ready</span><strong>{sample ? `${sample.ready} / ${sample.desired}` : '—'}</strong></div>
      <div><span className="rg-label">Last sample</span><strong>{sample ? <Stamp value={sample.observedAt}/> : 'Not received'}</strong></div>
      <div><span className="rg-label">Observation</span><strong>{!visible ? 'Paused · tab hidden' : stopped ? 'Stopped' : error ? 'Retrying' : target.simulated ? 'Simulation clock' : 'Every 3 seconds'}</strong></div></div>
    {error && <div className="rg-notice" role="alert">{error} {sample && 'Showing the last successful sample.'} {stopped && 'Automatic reads stopped.'}
      {stopped && !retired && <button type="button" onClick={() => retry(n => n + 1)}>Retry observation</button>}</div>}
    {sample?.warnings.map((w, i) => <p key={i} className="rg-notice">Partial observation · {w}</p>)}
    {sample ? <Topology context={target.simulated?'Demo context':context} sample={sample} selected={podID} select={select} locations={target.simulated?undefined:props.locations}/> : <div className="rg-empty"><Network aria-hidden="true"/> No topology observed yet.</div>}
    <div className="rg-feeds"><section aria-label="Rollout events"><h3><Activity aria-hidden="true"/>{target.simulated ? 'Simulated events' : 'Workload events'}</h3>
      {events.length ? <ol className="rg-events" aria-label="Observed rollout events" tabIndex={0}>{events.map(e => <li key={e.uid} data-warning={e.type.toLowerCase() === 'warning'}>
        <div><strong>{e.reason || 'Reason not reported'}</strong><span>{e.subject || 'Subject not reported'}</span></div>
        <small>{e.type} ×{e.count} · <Stamp value={e.at}/></small>
      </li>)}</ol> : <p>{!sample ? 'Waiting for the first sample.' : 'No events in this observation.'}</p>}</section>
      <section aria-label="Rollout log reader"><h3><Terminal aria-hidden="true"/>{target.simulated ? 'Simulated container logs' : 'Container logs'}</h3>
        <div className="rg-selectors"><label>Pod<select aria-label="Rollout Pod" value={podID} disabled={!sample?.pods.length || retired} onChange={e => select(e.target.value)}>
          <option value="">Select a Pod</option>{podID && !pod && <option value={podID}>Previously selected Pod (unavailable)</option>}
          {sample?.pods.map(p => <option key={p.uid} value={p.uid}>{p.name}</option>)}</select></label>
          <label>Container<select aria-label="Rollout container" value={source} disabled={!pod?.containers.length || retired} onChange={e => chooseContainer(e.target.value)}>
            {!source && <option value="">Select a container</option>}{pod?.containers.map(c => <option key={c}>{c}</option>)}</select></label></div>
        {sample && pod && source && !retired ? <LogTail key={JSON.stringify([pod.uid, source])} context={context} namespace={target.namespace} pod={pod} container={source}
          simulated={target.simulated} enabled={visible && !!current && !error} sample={sample}/> : <p>{retired ? 'Log reads stopped for this workload identity.' :
            podID && !pod ? 'Selected Pod is no longer visible. Choose another source.' : 'Select an observed Pod and container to read its logs.'}</p>}
      </section></div>
  </section>;
  if(!props.renderObservation)return details;
  const note=error || (retired?'This workload identity is no longer available.':!visible?'Updates paused while this tab is hidden.':undefined);
  return <>{props.renderObservation({sample,current:visible && !!current && !error && !retired,note})}
    {!!error && stopped && !retired && <button className="pg-btn" type="button" onClick={()=>retry(n=>n+1)}>Retry live observation</button>}
    <details className="lw-details"><summary>Rollout details and container logs</summary>{details}</details></>;
}

/** Re-key internally as well: old samples, responses and log selections must not cross scopes. */
export function RolloutGraph(props: Props) {
  const { target: t } = props;
  return <ScopedGraph key={JSON.stringify([props.context, t.namespace, t.kind, t.name, t.uid, t.simulated, t.startedAt])} {...props}/>;
}
