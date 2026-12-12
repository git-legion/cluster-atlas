import { useEffect, useMemo, useState } from 'react';
import { Activity, Layers3, Radio } from 'lucide-react';
import { DEMO, object, text, type Index, type Resource } from './model';
import { containers, eventRows, isPod, isRunning, podUid } from './playground-data';
import { PlaygroundCommands } from './PlaygroundCommands';
import { RunWalkthrough } from './RunWalkthrough';
import type { Result } from './playground-data';
import type { DeployTarget } from './rollout-demo';
import { PlaygroundTerminal } from './PlaygroundTerminal';
import { PlaygroundLogs } from './PlaygroundLogs';
import './playground.css';

type Props = { context: string; namespace: string; index: Index; phase: string; updatedAt: string; warnings: string[] };
const phases: Record<string, string> = {
  loading: 'Reading snapshot', connecting: 'Connecting to stream', live: 'Stream active',
  reconnecting: 'Stream reconnecting', error: 'Snapshot read failed', static: 'Snapshot only',
};
function Timestamp({ value }: { value: string }) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? <time dateTime={value} title={date.toLocaleString()}>{date.toLocaleTimeString()}</time> : <>Time not reported</>;
}

function Observations({ context, namespace, index, phase, updatedAt, warnings, nodes, pods }: Props & { nodes: Resource[]; pods: Resource[] }) {
  const events = useMemo(() => eventRows(nodes), [nodes]);
  const { nodeReadiness, nsPhase } = useMemo(() => {
    let ready = 0, notReady = 0, unknown = 0, nsPhase = '';
    for (const n of index.sorted) {
      if (n.apiVersion !== 'v1' || n.namespace) continue;
      const status = object(n.manifest.status);
      if (n.kind === 'Namespace' && n.name === namespace) nsPhase = text(status.phase);
      if (n.kind !== 'Node') continue;
      const conditions = Array.isArray(status.conditions) ? status.conditions.map(object) : [];
      const value = conditions.find(c => c.type === 'Ready')?.status;
      if (value === 'True') ready++; else if (value === 'False') notReady++; else unknown++;
    }
    return { nsPhase, nodeReadiness: ready + notReady + unknown ?
      `${ready} ready · ${notReady} not ready${unknown ? ` · ${unknown} unknown` : ''}` : 'No nodes visible' };
  }, [index, namespace]);
  const loaded = !!updatedAt || index.sorted.length > 0 || ['live', 'static', 'connecting'].includes(phase);
  const counts = [
    { label: 'Visible resources', value: nodes.length },
    { label: 'Running Pods', value: `${pods.filter(isRunning).length} / ${pods.length}` },
    { label: 'Visible events', value: events.length },
  ];
  return <section className="pg-card" aria-label="Cluster observations">
    <header className="pg-head"><span className="pg-icon"><Activity/></span><div><div className="pg-kicker">Observation feed</div><h2>Cluster activity</h2></div>
      {context === DEMO && <span className="pg-tag">Demo data</span>}</header>
    <div className="pg-observation-state"><Radio aria-hidden="true"/><strong>{phases[phase] || phase}</strong><span> · </span>
      {updatedAt ? <Timestamp value={updatedAt}/> : 'No snapshot time'}</div>
    <p>Context <strong>{context === DEMO ? 'Demo' : context}</strong> · Namespace <strong>{namespace || 'not selected'}</strong></p>
    <dl className="pg-conditions"><div><dt>Visible node readiness</dt><dd>{loaded ? nodeReadiness : 'Not reported'}</dd></div>
      <div><dt>Namespace phase</dt><dd>{nsPhase || 'Not reported'}</dd></div></dl>
    <dl className="pg-counts">{counts.map(c => <div key={c.label}><dt>{c.label}</dt><dd>{loaded ? c.value : '—'}</dd></div>)}</dl>
    {warnings.length > 0 && <details className="pg-notice"><summary>Inventory may be partial · {warnings.length} {warnings.length === 1 ? 'warning' : 'warnings'}</summary>
      <ul>{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></details>}
    {(phase === 'error' || phase === 'reconnecting') && <p className="pg-notice">{loaded ? 'Updates interrupted. Values are from the last received snapshot.' : 'No inventory received. The global namespace filter can target a restricted scope.'}</p>}
    <div className="pg-subhead"><h3>Namespace events</h3>{events.length > 8 && <small>Showing 8 of {events.length}</small>}</div>
    <p className="pg-hint">Observed independently of your commands; timing does not establish a connection.</p>
    {events.length ? <ul className="pg-events">{events.slice(0, 8).map(e => <li key={e.id}>
      <span className="pg-event-dot" data-warning={e.type.toLowerCase() === 'warning'} aria-hidden="true"/>
      <div><strong>{e.reason}</strong><span>{e.subject}</span><small>{e.type || 'Type unknown'} · <Timestamp value={e.timestamp}/></small></div>
    </li>)}</ul> : <p className="pg-empty">{!loaded ? 'Waiting for event inventory.' : 'No events visible in this snapshot.'}</p>}
  </section>;
}

function ScopedPlayground(props: Props) {
  const { context, namespace: globalNS, index } = props;
  const [commandPins]=useState(()=>new WeakMap<Result,Map<string,DeployTarget>>());
  const allPods = useMemo(() => index.sorted.filter(isPod), [index]);
  const [chosenNS, setNS] = useState('');
  const defaultPod = (pods: Resource[]) => pods.find(p => isRunning(p) && containers(p).some(c => !c.unavailable)) || pods[0];
  const namespace = globalNS || chosenNS || defaultPod(allPods)?.namespace || index.namespaces[0] || '';
  // Pin the initial choice when inventory first arrives, so a newly listed Pod
  // or namespace doesn't silently retarget an active session.
  useEffect(() => { if (!globalNS && !chosenNS && namespace) setNS(namespace); }, [globalNS, chosenNS, namespace]);
  const nodes = useMemo(() => index.sorted.filter(n => n.namespace === namespace && !!namespace), [index, namespace]);
  const pods = useMemo(() => nodes.filter(isPod), [nodes]);
  const [chosenPod, setPod] = useState(''), [chosenContainer, setContainer] = useState(''), [shell, setShell] = useState('sh');
  const pod = pods.find(p => p.id === chosenPod) || defaultPod(pods);
  const choices = useMemo(() => containers(pod), [pod]);
  const choice = choices.find(c => c.name === chosenContainer) || choices.find(c => !c.unavailable) || choices[0];
  const container = choice?.name || '';
  useEffect(() => { setPod(pod?.id || ''); }, [pod?.id]);
  useEffect(() => { setContainer(container); }, [container]);
  const target = { context, namespace, pod: pod?.name || '', container };
  const targetKey = JSON.stringify([context, namespace, pod?.id, podUid(pod), container]);
  const unavailable = !pod ? 'No Pods visible here. A Running Pod is required for a terminal.' :
    !isRunning(pod) ? 'A non-terminating Running Pod is required for a terminal.' :
    !choice ? 'No container names are available in this snapshot.' :
    choice.unavailable ? `The selected container is ${choice.unavailable}. Select a running container.` : '';
  return <div className="pg-workspace">
    <section className="pg-target" aria-label="Playground target">
      <div className="pg-target-title"><Layers3 aria-hidden="true"/><div><div className="pg-kicker">Playground target</div><strong>{context === DEMO ? 'Offline demo · simulated' : context}</strong></div></div>
      <div className="pg-fields">
        {globalNS ? <div className="pg-field"><span>Namespace</span><strong>{globalNS}</strong><small>Workspace filter</small></div> :
          <label className="pg-field">Namespace<select aria-label="Playground namespace" value={namespace} disabled={!namespace}
            onChange={e => { setNS(e.target.value); setPod(''); setContainer(''); }}>
            {!namespace && <option value="">None visible</option>}{[...new Set([...index.namespaces, ...(namespace ? [namespace] : [])])].map(ns => <option key={ns}>{ns}</option>)}
          </select></label>}
        <label className="pg-field">Pod<select aria-label="Playground Pod" value={pod?.id || ''} disabled={!pods.length} onChange={e => { setPod(e.target.value); setContainer(''); }}>
          {!pods.length && <option value="">None visible</option>}{pods.map(p => <option value={p.id} key={p.id}>{p.name} · {p.status || 'Unknown'}</option>)}
        </select></label>
        <label className="pg-field">Container<select aria-label="Playground container" value={container} disabled={!container} onChange={e => setContainer(e.target.value)}>
          {!container && <option value="">None visible</option>}{choices.map(c => <option key={c.name} value={c.name}>{c.name}{c.unavailable && ` · ${c.unavailable}`}</option>)}
        </select></label>
        <label className="pg-field">Shell<select aria-label="Terminal shell" value={shell} onChange={e => setShell(e.target.value)}><option>sh</option><option>bash</option></select></label>
      </div>
      {!globalNS && <p className="pg-hint">Missing your namespace? Enter its name in the workspace namespace filter to request that scope.</p>}
    </section>
    <div className="pg-columns"><div className="pg-column">
      <PlaygroundCommands key={namespace} context={context} namespace={namespace}
        renderLiveRun={entry=><RunWalkthrough {...{entry,context,namespace,shell}} pins={commandPins} resources={nodes}/>}/>
      <PlaygroundTerminal key={JSON.stringify([targetKey, shell, unavailable])} {...target} shell={shell} unavailable={unavailable}/>
    </div><aside className="pg-column" aria-label="Playground observations">
      <Observations {...props} namespace={namespace} nodes={nodes} pods={pods}/>
      <PlaygroundLogs key={targetKey} {...target}/>
    </aside></div>
  </div>;
}

export function Playground(props: Props) {
  return <ScopedPlayground key={JSON.stringify([props.context, props.namespace])} {...props}/>;
}
