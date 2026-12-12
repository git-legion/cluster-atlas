import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Layers3, List, Pause, Play, Radio, TerminalSquare } from 'lucide-react';
import { DEMO, family, object, type Index } from './model';
import { categories, chronological, logInventory, MAX_EVENTS, MAX_LOGS, resourceLogFilter, type Category, type LogRow } from './cluster-log-data';
import { CONCURRENCY, INTERVAL, LogPoller, ROUND_SIZE } from './cluster-log-poller';
import './cluster-logs.css';

export type ClusterLogsProps = { context: string; namespace: string; index: Index; partial: boolean; loaded: boolean };
const keys = Object.keys(categories) as Category[];
const emptyIndex = { sorted: [] };
const timeLabel = (r: LogRow) => new Date(r.time).toISOString().slice(11, 23);

function Feed({ rows, label, follow }: { rows: LogRow[]; label: string; follow: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (el.current && follow) el.current.scrollTop = el.current.scrollHeight;
  }, [rows, follow]);
  return <div className="cl-feed" role="region" aria-label={label} tabIndex={0} ref={el}>
    <ol>{rows.map(row => <li className="cl-line" data-category={row.category} key={row.id}>
      <div className="cl-stamp"><time dateTime={row.at} title={`${row.clock}: ${row.at}`} aria-label={`${row.clock}: ${row.at}`}>
        <small>{new Date(row.time).toISOString().slice(0, 10)}</small>{timeLabel(row)}</time>
        {row.clock !== 'Log time' && row.clock !== 'Event time' && <small>{row.clock}</small>}</div>
      <div className="cl-payload"><div className="cl-attribution">
        <span className="cl-tag">{categories[row.category]}</span>
        <span className="cl-source" title={row.identity ? `UID: ${row.identity}` : undefined}>{row.source}</span>
        <span className="cl-namespace">{row.namespace}</span>
        {row.owner && <span className="cl-owner" title="Verified controller owner reference">Owner: {row.owner}</span>}
      </div><div className="cl-message">{row.message}</div></div>
    </li>)}</ol>
  </div>;
}

function Console({ context, namespace, index, partial, loaded }: ClusterLogsProps) {
  const inventory = useMemo(() => logInventory(loaded && context ? index : emptyIndex, namespace), [index, loaded, namespace, context]);
  const [poller] = useState(() => new LogPoller(context));
  const revision = useSyncExternalStore(poller.subscribe, poller.snapshot);
  const [frozen, setFrozen] = useState<LogRow[] | null>(null), paused = frozen !== null;
  const [hidden, setHidden] = useState(() => document.hidden);
  const [category, setCategory] = useState<Category | ''>(''), [grouped, setGrouped] = useState(false), [follow, setFollow] = useState(true);
  const [focus,setFocus]=useState('');
  const targets=useMemo(()=>new Map(index.sorted.filter(n=>(!namespace||n.namespace===namespace)&&
    (n.kind==='Pod'||n.kind==='Deployment'||family(n.kind)==='network')).map(n=>[JSON.stringify([n.id,object(n.manifest.metadata).uid]),n])),[index,namespace]);
  const focusFilter=useMemo(()=>{
    if(!focus)return null;
    const target=targets.get(focus);
    return target?resourceLogFilter(index,target):()=>false;
  },[index,focus,targets]);

  useLayoutEffect(() => { poller.inventory(inventory.streams); }, [inventory, poller]);
  useEffect(() => {
    const visibility = () => {
      setHidden(document.hidden);
      if (document.hidden || paused || !loaded) poller.stop(); else poller.start();
    };
    visibility(); document.addEventListener('visibilitychange', visibility);
    return () => { document.removeEventListener('visibilitychange', visibility); poller.stop(); };
  }, [poller, paused, loaded]);
  const rows = useMemo(() => {
    // Hide removed/replaced sources even on the first render after a scope or
    // inventory change. Never apply a newly discovered owner to old log lines.
    const logs = poller.rows.flatMap(row => {
      const current = inventory.streams.get(row.stream!);
      return current ? [row.owner && row.owner !== current.owner ? { ...row, owner: '' } : row] : [];
    });
    const allowed = frozen && new Set(inventory.events.map(row => row.id));
    const events = frozen && allowed ? frozen.filter(row => allowed.has(row.id)) : inventory.events;
    return [...logs, ...events].filter(row => (!category || row.category === category)&&(!focusFilter||focusFilter(row))).sort(chronological);
  }, [frozen, inventory, category, focusFilter, poller, revision]);
  const issues: string[] = [];
  let sampled = 0, failed = 0, clipped = 0, gap = 0, empty = 0;
  for (const [key, result] of poller.results) {
    const stream = inventory.streams.get(key);
    if (!stream) continue;
    sampled++;
    if (result.truncated) clipped++;
    if (result.gap) gap++;
    if (result.empty) empty++;
    if (result.error) {
      failed++;
      if (issues.length < 8) issues.push(`${stream.namespace} / ${stream.name} / ${stream.container}: ${result.error}`);
    }
  }
  const status = !loaded ? 'Waiting for snapshot' : paused ? 'Paused' : hidden ? 'Tab hidden' : 'Auto-tailing';
  return <section className="cluster-logs" aria-label="Cluster log console">
    <header className="cl-heading"><div className="cl-icon"><TerminalSquare aria-hidden="true"/></div><div className="cl-intro">
      <h2>Cluster log console</h2><p>Container output and Kubernetes Events, ordered by time.</p>
    </div><span className={`cl-mode${context === DEMO ? ' is-demo' : ''}`}>{context === DEMO ? 'Simulated demo' : 'Cluster reads'}</span></header>
    <div className="cl-toolbar"><div role="group" aria-label="Log layout" className="cl-layout">
      <button type="button" aria-pressed={!grouped} onClick={() => setGrouped(false)}><List aria-hidden="true"/>Combined</button>
      <button type="button" aria-pressed={grouped} onClick={() => setGrouped(true)}><Layers3 aria-hidden="true"/>Grouped</button>
    </div><label className="cl-filter">Log category<select value={category} onChange={e => setCategory(e.target.value as Category | '')}>
      <option value="">All categories</option>{keys.map(key => <option key={key} value={key}>{categories[key]}</option>)}
    </select></label><label className="cl-filter">Resource<select value={focus} onChange={e=>setFocus(e.target.value)}>
      <option value="">All resources</option>{focus&&!targets.has(focus)&&<option value={focus} disabled>No longer in inventory</option>}
      {Array.from(targets,([id,n])=><option key={id} value={id}>{n.namespace||'Cluster'} / {n.kind} / {n.name}</option>)}
    </select></label><div className="cl-tail-controls">
      <label><input type="checkbox" checked={follow} onChange={e => setFollow(e.target.checked)}/>Follow latest</label>
      <button type="button" disabled={!loaded} onClick={() => {
        if (paused) setFrozen(null); else { poller.stop(); setFrozen(inventory.events); }
      }}>{paused ? <Play aria-hidden="true"/> : <Pause aria-hidden="true"/>}{paused ? 'Resume logs' : 'Pause logs'}</button>
    </div></div>
    <div className="cl-feedbar"><span className="cl-live" role="status"><Radio aria-hidden="true"/>{status}</span>
      <span>{namespace || 'All namespaces'}</span><span>{rows.length} {rows.length === 1 ? 'entry' : 'entries'}</span><span>Time · UTC</span>
    </div>
    {rows.length ? grouped ? <div className="cl-groups">{keys.map(key => {
      const group = rows.filter(row => row.category === key);
      return group.length ? <section key={key} data-category={key} className="cl-group"><h3>{categories[key]} <span>{group.length}</span></h3>
        <Feed rows={group} label={`${categories[key]} feed`} follow={follow && !paused}/></section> : null;
    })}</div> : <Feed rows={rows} label="Combined log feed" follow={follow && !paused}/>
      : <div className="cl-empty">{!loaded ? 'Waiting for a scoped snapshot…' : failed && !category ? 'No entries available from the current reads.' :
        category ? `No ${categories[category].toLowerCase()} in this scope yet.` : 'No log lines or timestamped Events in this scope yet.'}</div>}
    <div className="cl-coverage"><h3>Collection coverage</h3>
      <p><strong>{sampled} / {inventory.streams.size}</strong> container streams checked · <strong>{inventory.eventCount}</strong> timestamped Kubernetes Events</p>
      <p>Rotating up to {ROUND_SIZE} streams per round, {CONCURRENCY} reads at once. The next round starts {INTERVAL / 1000}s after completion; busy streams may have gaps.</p>
      {partial && <p className="cl-warning">Partial snapshot: some Pods or Events may be missing.</p>}
      {inventory.skippedPods > 0 && <p className="cl-warning">{inventory.skippedPods} Pod(s) skipped: missing or unverifiable identity or containers.</p>}
      {inventory.missingTime > 0 && <p className="cl-warning">{inventory.missingTime} Event(s) skipped: no valid observation or creation time.</p>}
      {inventory.missingSubject > 0 && <p className="cl-warning">{inventory.missingSubject} Event(s) skipped: missing or inconsistent identity.</p>}
      {failed > 0 && <div className="cl-warning"><strong>{failed} failed container {failed === 1 ? 'read' : 'reads'}</strong>
        <ul>{issues.map(i => <li key={i}>{i}</li>)}</ul>{failed > issues.length && <span>Showing the first {issues.length} of {failed} failures.</span>}</div>}
      {clipped > 0 && <p className="cl-warning">Truncated tails: {clipped}. Older lines were omitted.</p>}
      {gap > 0 && <p className="cl-warning">No overlap on {gap} tail(s); lines may have been missed between reads.</p>}
      {empty > 0 && <p>{empty} container stream(s) returned an empty tail.</p>}
      <details><summary>Sources and limits</summary><p>Pod logs are current-container output. Owner labels follow verified controller references, not Service selectors.
        Other categories show Events about the named object, not its stdout or measured network traffic. An Event can outlive its subject.</p>
        <p>Resource focus includes a Deployment’s member Pod output or a Service’s currently referenced endpoint Pods. These lines are still Pod logs, not traffic traced through the Service.</p>
        <p>Reads cover up to 200 lines or 64 KiB per tail. The console keeps the newest {MAX_LOGS} Pod lines and {MAX_EVENTS} Events,
          using the latest observation per Event series. A timestamp missing from a Pod line is labeled “Read time”. “Event created” is the Event object’s creation time.</p>
        {context === DEMO && <p>The demo uses fixture tails and Events from the demo inventory. No live cluster is contacted.</p>}
      </details>
    </div>
  </section>;
}

export function ClusterLogs(props: ClusterLogsProps) {
  return <Console key={JSON.stringify([props.context, props.namespace, props.loaded])} {...props}/>;
}
