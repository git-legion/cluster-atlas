import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Activity, Box, Check, CircleDashed, Clock3, Container, Cpu, Download,
  GitBranch, Layers, MapPin, Monitor, Network, PackageCheck, Play, Radio, Server, Terminal, TriangleAlert,
} from 'lucide-react';
import { DEMO } from './model';
import type { RunEntry } from './ObservedCommandPath';
import type { Step } from './playground-data';
import type { RolloutEvent, RolloutPod, RolloutSample } from './rollout-demo';
import './live-workload-map.css';

type Props = {
  entry: RunEntry; context: string; namespace: string; sample?: RolloutSample; current?: boolean; note?: string;
  onExec?: (pod: RolloutPod, container: string) => void;
};
const isRequest = (s: Step) => /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s+\S+/.test(s.label);
const responseCode = (s: Step) => /\bHTTP ([1-5]\d\d)\b/.exec(s.detail)?.[0];
const isDispatch = (s: Step) => s.label === 'Client dispatch' || /^kubectl (?:process )?started$/i.test(s.label);
const isWarning = (s: string) => /fail|backoff|error|unhealthy|exceeded|denied/i.test(s);
const podSlot = (pod: RolloutPod) => `pod:${pod.uid}`;
const eventSlot = (event: RolloutEvent) => `event:${event.uid}`;
const running = (pod: RolloutPod) => [...new Set(pod.runningContainers?.filter(Boolean) ?? [])].sort();
const eventIcons = new Map<string, typeof Box>([
  ['Scheduled', MapPin], ['Pulling', Download], ['Pulled', PackageCheck], ['Created', Box], ['Started', Play], ['Ready', Check],
]);
const warningEvent = (e: RolloutEvent) => e.type.toLowerCase() === 'warning' || isWarning(e.reason);
const eventIcon = (e: RolloutEvent) => warningEvent(e) ? TriangleAlert : eventIcons.get(e.reason) ?? Activity;
const lifecycleOrder=new Map([...eventIcons.keys()].map((reason,i)=>[reason,i]));
// Some event reporters have second precision, others nanoseconds. Retain
// sub-millisecond evidence; use lifecycle labels only to break exact ties.
function compareEvents(a:RolloutEvent,b:RolloutEvent){
  const ta=Date.parse(a.at),tb=Date.parse(b.at);
  if(Number.isFinite(ta)!==Number.isFinite(tb))return Number.isFinite(ta)?-1:1;
  const subMs=(s:string)=>Number((/\.(\d+)/.exec(s)?.[1]??'').padEnd(9,'0').slice(3,9));
  return (ta-tb)||subMs(a.at)-subMs(b.at)||a.subject.localeCompare(b.subject)||
    (lifecycleOrder.get(a.reason)??99)-(lifecycleOrder.get(b.reason)??99)||a.uid.localeCompare(b.uid);
}

function Stamp({ at }: { at?: string }) {
  if (!at || !Number.isFinite(Date.parse(at))) return <>Time not reported</>;
  const date = new Date(at);
  return <time dateTime={at} title={date.toLocaleString()}>{date.toLocaleTimeString(undefined, {
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  })}</time>;
}

// Each piece of evidence has a stable identity independent of list order and
// poll time. A batch may change five events while leaving the Pod phase alone.
type Fact = { id: string; value: string; slots: string[]; active: boolean };
type Burst = { key: string; delay: number; slots: string[] };
function evidence(steps: Step[], sample: RolloutSample | undefined, events: RolloutEvent[], current: boolean): Fact[] {
  const facts: Fact[] = [], occurrences = new Map<string, number>();
  for (const step of steps) {
    if (!isRequest(step) && !isDispatch(step)) continue;
    const value = JSON.stringify([step.label, step.detail, step.at, step.status, step.durationMs]);
    const ordinal = (occurrences.get(value) ?? 0) + 1;
    occurrences.set(value, ordinal);
    const slots = isRequest(step) ? responseCode(step) ? ['api', 'api-wire'] : ['api'] : ['client'];
    facts.push({ id: `step:${value}:${ordinal}`, value, slots, active: true });
  }
  if (!sample) return facts;
  const root = `workload:${sample.uid}`;
  facts.push({ id: root, value: JSON.stringify([sample.phase, sample.ready, sample.desired]), slots: ['workload'], active: current });
  const subjects = new Map<string, string>();
  for (const pod of sample.pods) {
    const id = podSlot(pod);
    subjects.set(`Pod/${pod.name}`, id);
    facts.push({ id, value: JSON.stringify([pod.phase, pod.ready, pod.reason, running(pod)]), slots: [id], active: current });
    if (pod.nodeName) facts.push({ id: `${id}:placement`, value: pod.nodeName, slots: [id, 'placement-wire'], active: current });
  }
  for (const e of events) {
    const id = eventSlot(e), subject = subjects.get(e.subject);
    const slots = [id];
    if (subject) slots.push(subject);
    else if (e.subject === `${sample.kind}/${sample.name}`) slots.push('workload');
    facts.push({ id, slots, value: JSON.stringify([e.at, e.reason, e.type, e.subject, e.count]), active: current });
  }
  return facts;
}

function useBursts(facts: Fact[]) {
  const previous = useRef<Map<string, string> | undefined>(undefined);
  const serial = useRef(0), timers = useRef(new Set<number>());
  const [batches, setBatches] = useState<Burst[][]>([]);
  useEffect(() => {
    const pending = timers.current;
    return () => { pending.forEach(t => window.clearTimeout(t)); pending.clear(); };
  }, []);
  useEffect(() => {
    const last = previous.current;
    // Missing lists in a partial read are not transitions. Remember recent
    // evidence through gaps; don't replay an old event when the list recovers.
    const changed = last ? facts.filter(f => f.active && last.get(f.id) !== f.value) : [];
    const seen = last ?? new Map<string, string>();
    for (const f of facts) { seen.delete(f.id); seen.set(f.id, f.value); }
    const oldest = seen.keys();
    while (seen.size > facts.length + 2048) seen.delete(oldest.next().value!);
    previous.current = seen;
    if (!changed.length) return;
    const batch = ++serial.current;
    const bursts = changed.map((f, i) => ({ key: `${batch}:${i}`, slots: f.slots,
      delay: Math.round(i * Math.min(115, 750 / changed.length)) }));
    setBatches(old => [...old, bursts]);
    const timer = window.setTimeout(() => {
      timers.current.delete(timer);
      setBatches(old => old.filter(b => b !== bursts));
    }, 1550);
    timers.current.add(timer);
  }, [facts]);
  return useMemo(() => {
    const slots = new Map<string, Burst[]>();
    for (const batch of batches) for (const b of batch) for (const slot of b.slots) {
      const list = slots.get(slot);
      if (list) list.push(b); else slots.set(slot, [b]);
    }
    return slots;
  }, [batches]);
}
function Pulses({ items }: { items?: Burst[] }) {
  return items?.map(b => <i className="lwm-pulse" aria-hidden="true" key={b.key}
    style={{ '--lwm-delay': `${b.delay}ms` } as CSSProperties}/>);
}

function PodFace({ pod, action, desc, event }: { pod: RolloutPod; action?: string; desc: string; event?: RolloutEvent }) {
  const Icon = event && eventIcon(event);
  return <>
    <span className="lwm-pod-name"><Box aria-hidden="true"/><strong>{pod.name}</strong></span>
    <span className="lwm-pod-status" id={desc}><i aria-hidden="true"/>{pod.phase || 'Unknown phase'} · {pod.ready ? 'Ready' : 'Not ready'}
      {pod.reason && ` · ${pod.reason}`}</span>
    {event && Icon && <span className="lwm-pod-event" data-warning={warningEvent(event)}>
      <Icon aria-hidden="true"/>Event: {event.reason || 'Reason not reported'}</span>}
    {action && <span className="lwm-action"><Terminal aria-hidden="true"/>{action}</span>}
  </>;
}
function ContainerPicker({ pod, names, desc, onExec, event }: {
  pod: RolloutPod; names: string[]; desc: string; onExec: NonNullable<Props['onExec']>; event?: RolloutEvent;
}) {
  const [open, toggle] = useState(false), id = useId();
  return <>
    <button className="lwm-pod" type="button" aria-expanded={open} aria-controls={id} aria-describedby={desc}
      aria-label={`Choose a container for ${pod.name}`} onClick={() => toggle(!open)}>
      <PodFace pod={pod} desc={desc} event={event} action="Choose container"/>
    </button>
    <div hidden={!open} className="lwm-picker" role="group" id={id} aria-label={`Running containers for ${pod.name}`}>
      {names.map(name => <button key={name} type="button" onClick={() => onExec(pod, name)}
        aria-label={`Open terminal for ${pod.name}: ${name}`}><Container aria-hidden="true"/>{name}</button>)}
    </div>
  </>;
}
function PodCard({ pod, onExec, pulses, event }: { pod: RolloutPod; onExec?: Props['onExec']; pulses?: Burst[]; event?: RolloutEvent }) {
  const names = pod.phase === 'Running' && pod.nodeName && onExec ? running(pod) : [];
  const desc = useId(), single = names.length === 1;
  return <div className="lwm-pod-wrap" data-phase={isWarning(`${pod.phase} ${pod.reason}`) ? 'warn' : pod.phase}>
    {names.length > 1 && onExec ? <ContainerPicker {...{ pod, desc, names, onExec, event }}/> :
      <button className="lwm-pod" type="button" disabled={!single} aria-describedby={desc}
        aria-label={single ? `Open terminal for ${pod.name}` : `Pod ${pod.name}: terminal unavailable`}
        onClick={() => { if (single) onExec?.(pod, names[0]); }}>
        <PodFace pod={pod} desc={desc} event={event} action={single ? 'Open terminal' : undefined}/>
      </button>}
    <Pulses items={pulses}/>
  </div>;
}

function Timeline({ events, pulses }: { events: RolloutEvent[]; pulses: Map<string, Burst[]> }) {
  // Follow inside the rail, and leave the reader alone if they scroll back.
  const rail = useRef<HTMLOListElement>(null), following = useRef(true);
  const last = events.at(-1);
  useLayoutEffect(() => {
    if (rail.current && following.current) rail.current.scrollTop = rail.current.scrollHeight;
  }, [last?.uid, last?.at, last?.count, events.length]);
  return <section className="lwm-events" aria-label="Related Kubernetes events">
    <div className="lwm-events-head"><Activity aria-hidden="true"/><h4>Kubernetes events</h4>
      <span>{events.length} {events.length === 1 ? 'record' : 'records'}</span></div>
    {events.some((e,i)=>i>0 && e.at && e.at.slice(0,19)===events[i-1].at.slice(0,19)) &&
      <p className="lwm-time-note">Some events share a second. Their display order is not an exact execution trace.</p>}
    {events.length ? <ol ref={rail} aria-label="Event timeline, oldest first" className="lwm-timeline" tabIndex={0}
      onScroll={e => { const el = e.currentTarget; following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 6; }}>
      {events.map(e => {
        const Icon = eventIcon(e);
        return <li key={e.uid} data-warning={warningEvent(e)}>
          <span className="lwm-event-marker"><Icon aria-hidden="true"/><Pulses items={pulses.get(eventSlot(e))}/></span>
          <div className="lwm-event-body"><div><strong>{e.reason || 'Event'}</strong>
            {e.type && <span className="lwm-event-type">{e.type}</span>}</div><code>{e.subject || 'Subject not reported'}</code></div>
          <div className="lwm-event-meta"><span><Clock3 aria-hidden="true"/><Stamp at={e.at}/></span>
            <span aria-label={`${e.count} occurrences`}>×{e.count}</span></div>
        </li>;
      })}
    </ol> : <p className="lwm-empty">No related events reported.</p>}
  </section>;
}

function MapView({ entry, context, namespace, sample, current = false, note, onExec }: Props) {
  const demo = context === DEMO || entry.result?.simulated;
  const events = useMemo(() => [...(sample?.events ?? [])].sort(compareEvents), [sample?.events]);
  const facts = useMemo(() => evidence(entry.steps, sample, events, current), [entry.steps, sample, events, current]);
  const pulses = useBursts(facts);
  const nodes = new Map<string, RolloutPod[]>(), unassigned: RolloutPod[] = [];
  for (const pod of sample?.pods ?? []) {
    if (!pod.nodeName) { unassigned.push(pod); continue; }
    const group = nodes.get(pod.nodeName);
    if (group) group.push(pod); else nodes.set(pod.nodeName, [pod]);
  }
  const requests = entry.steps.filter(isRequest), api = requests.at(-1), dispatch = entry.steps.filter(isDispatch);
  const code = api && responseCode(api);
  const bySubject = new Map(events.map(e => [e.subject, e]));
  const failed = entry.state === 'Failed' || entry.state === 'Canceled';
  const empty = entry.state === 'Running' ? 'Waiting for workload evidence.' : failed ?
    'No workload observation for this run.' : 'No workload sample yet.';
  const notices = [...new Set([note, entry.note, ...(sample?.warnings ?? [])].filter(Boolean))];
  const renderPod = (p: RolloutPod) => <PodCard key={p.uid} pod={p} event={bySubject.get(`Pod/${p.name}`)}
    onExec={current && !demo ? onExec : undefined} pulses={pulses.get(podSlot(p))}/>;
  return <section className="lwm" data-stale={!!sample && !current} aria-label={demo ? 'Simulated workload map' : 'Live workload map'}>
    <header className="lwm-scope">
      <div className="lwm-scope-main"><span className="lwm-eyebrow"><Radio aria-hidden="true"/>{demo ? 'Simulated observation' : 'Workload observation'} / Run {entry.id}</span>
        <h4>{sample ? `${sample.kind}/${sample.name}` : 'Command to cluster'}</h4></div>
      <div role="status" className="lwm-badge" data-tone={sample && !current ? 'warn' : failed ? 'warn' : 'normal'}>
        {sample ? current ? demo ? 'Simulated sample' : 'Current sample' : 'Last known sample · stale' : entry.state}
        {sample && <span className="sr-only">. {sample.phase}. {sample.ready} of {sample.desired} ready. {events.length} event records.</span>}</div>
      <div className="lwm-metadata"><span><Network aria-hidden="true"/>Context <b>{context === DEMO ? 'Offline demo' : context}</b></span>
        <span><Layers aria-hidden="true"/>Namespace <b>{sample?.namespace || namespace || 'Not reported'}</b></span>
        {sample && <span><Clock3 aria-hidden="true"/>Sample <Stamp at={sample.observedAt}/></span>}</div>
    </header>
    <div className="lwm-board" role="group" aria-label="Observed workload topology">
      <section className="lwm-zone lwm-client" aria-label="Your Machine">
        <span className="lwm-eyebrow">01 / Client</span><h4><Monitor aria-hidden="true"/>Your Machine</h4>
        <div className="lwm-station"><span className="lwm-station-label"><Terminal aria-hidden="true"/>Command submitted</span>
          <code>{entry.command}</code><span className="lwm-sub"><Stamp at={entry.startedAt}/></span></div>
        <div className="lwm-detail">{dispatch.length ? dispatch.map((s, i) =>
          <strong key={i} title={s.detail}>{s.label}</strong>) : <strong>Dispatch not reported</strong>}
          <span>Command: {entry.state}</span></div>
        <Pulses items={pulses.get('client')}/>
      </section>
      <section className="lwm-zone lwm-control" aria-label="Control Plane">
        <span className="lwm-wire" data-lit={!!code} aria-hidden="true"><Pulses items={pulses.get('api-wire')}/></span>
        <span className="lwm-eyebrow">02 / Cluster API</span><h4><Cpu aria-hidden="true"/>Control Plane</h4>
        <div className="lwm-station" data-error={api?.status === 'error'}>
          <span className="lwm-station-label"><Network aria-hidden="true"/>API server</span>
          <strong>{code || (api ? 'No HTTP response on this request' : 'No HTTP response observed')}</strong>
          {api && <><code>{api.label}</code><span className="lwm-sub"><Stamp at={api.at}/>
            {api.durationMs !== undefined && ` · ${api.durationMs} ms`}</span></>}
          <Pulses items={pulses.get('api')}/>
        </div>
        <div className="lwm-detail">{requests.length ? `Latest of ${requests.length} reported ${requests.length === 1 ? 'request' : 'requests'}.` : 'No request trace yet.'}</div>
      </section>
      <section className="lwm-zone lwm-placement" aria-label="Worker placement">
        <span className="lwm-wire" data-lit={nodes.size > 0} aria-hidden="true"><Pulses items={pulses.get('placement-wire')}/></span>
        <span className="lwm-eyebrow">03 / Placement</span><h4><Server aria-hidden="true"/>{nodes.size > 1 ? 'Worker nodes' : 'Worker node'}</h4>
        {nodes.size ? [...nodes].map(([name, pods]) => <div key={name} className="lwm-worker" role="group" aria-label={`Worker node ${name}`}>
          <div className="lwm-chassis"><Server aria-hidden="true"/><strong>{name}</strong><i aria-hidden="true"/></div>
          <div className="lwm-sockets">{pods.map(renderPod)}</div>
        </div>) : <div className="lwm-vacant"><CircleDashed aria-hidden="true"/><span>No node assignment reported.</span></div>}
      </section>
      {unassigned.length > 0 && <div className="lwm-pending" role="group" aria-label="Unassigned Pods">
        <span className="lwm-station-label"><GitBranch aria-hidden="true"/>Unassigned Pods</span>
        <div className="lwm-sockets">{unassigned.map(renderPod)}</div>
      </div>}
    </div>
    <div className="lwm-readout"><span className="lwm-eyebrow"><Activity aria-hidden="true"/>Workload</span>
      {sample ? <><strong>{sample.phase || 'Phase not reported'}</strong><span>{sample.ready} / {sample.desired} ready</span>
        {!sample.pods.length && <span>No Pods reported.</span>}</> : <span>{empty}</span>}
      <Pulses items={pulses.get('workload')}/>
    </div>
    {notices.length > 0 && <ul aria-label="Observation notes" className="lwm-notes">
      {notices.map(message => <li key={message}><TriangleAlert aria-hidden="true"/>{message}</li>)}</ul>}
    <Timeline events={events} pulses={pulses}/>
  </section>;
}

export function LiveWorkloadMap(props: Props) {
  return <MapView key={JSON.stringify([props.entry.id, props.context, props.namespace, props.entry.startedAt])} {...props}/>;
}
