import { useId, useMemo, useState, type ReactNode } from 'react';
import { Box, ChartNoAxesColumn, ChevronDown, ChevronLeft, ChevronRight, CircleCheck, CircleHelp, CircleMinus, Fingerprint, Layers3, RotateCcw, ScanLine, Server, TriangleAlert } from 'lucide-react';
import { namespaceInsights, type CountRow, type NamespaceInsights, type ReadyState } from './home-insight-model';
import type { Resource } from './model';
import './home-insights.css';

export interface HomeInsightsProps {
  namespace: string;
  resources: Resource[];
  partial: boolean;
  loaded: boolean;
}

const num = (n: number) => n.toLocaleString();
const units = (n: number, singular: string, plural = `${singular}s`) => `${num(n)} ${n === 1 ? singular : plural}`;
const states: { key: ReadyState; label: string; icon: typeof CircleCheck }[] = [
  { key: 'ready', label: 'Ready', icon: CircleCheck },
  { key: 'notReady', label: 'Not ready', icon: CircleMinus },
  { key: 'unknown', label: 'Unknown', icon: CircleHelp },
];

function Card({ tone, index, topic, title, icon: Icon, children }: {
  tone: string; index: string; topic: string; title: string; icon: typeof Box; children: ReactNode;
}) {
  const id = useId();
  return <section className={`hi-card hi-${tone}`} data-chart={tone} aria-labelledby={id}>
    <div className="hi-card-head">
      <div><p className="hi-kicker"><span>{index}</span> / {topic}</p><h3 id={id}>{title}</h3></div>
      <span className="hi-icon" aria-hidden="true"><Icon/></span>
    </div>
    {children}
  </section>;
}

function Readiness({ data }: { data: NamespaceInsights }) {
  const { podCount, readiness, withoutCondition, containerEvidence } = data;
  let offset = 0;
  return <Card tone="readiness" index="01" topic="Condition" title="Pod readiness" icon={ScanLine}>
    <div className="hi-ready-plot">
      <div className="hi-ring" aria-hidden="true">
        <svg viewBox="0 0 140 140" fill="none">
          <circle className="hi-ticks" cx="70" cy="70" r="64" pathLength="120" strokeDasharray=".6 1.4"/>
          {states.map(({ key }) => {
            const size = readiness[key] * 100 / podCount, start = offset;
            offset += size;
            return size > 0 && <circle key={key} className={`hi-slice hi-${key}`} cx="70" cy="70" r="54"
              pathLength="100" strokeDasharray={`${size} ${100-size}`} strokeDashoffset={-start} transform="rotate(-90 70 70)"/>;
          })}
        </svg>
        <div><strong>{num(podCount)}</strong><span>{podCount === 1 ? 'Pod' : 'Pods'}</span></div>
      </div>
      <div className="hi-legend">
        <p>{units(podCount, 'observed Pod')}</p>
        <ul role="list" aria-label="Pod readiness counts">{states.map(({ key, label, icon: Icon }) =>
          <li key={key} className={`hi-${key}`}><Icon aria-hidden="true"/><span>{label}</span>{' '}<b>{num(readiness[key])}</b></li>)}</ul>
      </div>
    </div>
    {containerEvidence.reported > 0 && <div className="hi-secondary">
      <strong>Container readiness</strong>
      <p>{num(containerEvidence.ready)} of {num(containerEvidence.reported)} reporting app containers ready in {units(withoutCondition, 'Pod')} without a Ready condition.</p>
    </div>}
    <details className="hi-source">
      <summary>How readiness is counted<ChevronDown aria-hidden="true"/></summary>
      <p>Only the Pod’s Ready condition counts. False means not ready; missing or indeterminate conditions count as unknown. Phase is not used.</p>
      {withoutCondition > 0 && !containerEvidence.reported && <p>{units(withoutCondition, 'Pod')} without a Ready condition. No app-container readiness reported for those Pods.</p>}
    </details>
  </Card>;
}

function Bar({ row, scale, special = false }: { row: CountRow; scale: number; special?: boolean }) {
  return <li className={`hi-bar-row${special ? ' hi-special' : ''}`}>
    <div><span className="hi-row-label">{row.label}</span>{' '}<b>{num(row.count)}</b></div>
    <div className="hi-track" aria-hidden="true"><i style={{ width: `${scale ? 100 * row.count / scale : 0}%` }}/></div>
  </li>;
}

// Keep large namespaces navigable without discarding the tail or hiding unscheduled Pods.
function Bars({ rows, scale, label, group, extra }: { rows: CountRow[]; scale: number; label: string; group: string; extra?: CountRow }) {
  const [page, setPage] = useState(0);
  const pageSize = 4, pages = Math.ceil(rows.length / pageSize), current = Math.max(0, Math.min(page, pages - 1));
  const start = current * pageSize;
  return <>
    <ul role="list" className="hi-bars" aria-label={label}>{rows.slice(start, start + pageSize).map(row =>
      <Bar key={row.key} row={row} scale={scale}/>)}{extra && <Bar row={extra} scale={scale} special/>}</ul>
    {pages > 1 && <div className="hi-pages">
      <span aria-live="polite">{num(start + 1)}–{num(Math.min(start + pageSize, rows.length))} of {units(rows.length, group)}</span>
      <button type="button" aria-label={`Previous ${group} page`} disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft aria-hidden="true"/></button>
      <button type="button" aria-label={`Next ${group} page`} disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}><ChevronRight aria-hidden="true"/></button>
    </div>}
  </>;
}

function Placement({ data }: { data: NamespaceInsights }) {
  const { podCount, placement, unscheduled } = data;
  return <Card tone="placement" index="02" topic="Scheduling" title="Pod placement" icon={Server}>
    <div className="hi-measure"><strong>{num(placement.length)}</strong><span>{placement.length === 1 ? 'assigned node' : 'assigned nodes'}</span></div>
    <p className="hi-caption">{num(podCount - unscheduled)} of {units(podCount, 'Pod')} assigned.</p>
    <Bars rows={placement} label="Pod counts by node" group="node" scale={podCount}
      extra={unscheduled ? { key: 'unscheduled', label: 'Unscheduled', count: unscheduled } : undefined}/>
    <p className="hi-footnote">Bars show each node’s share of observed Pods. No node name means unscheduled.</p>
  </Card>;
}

function Restarts({ data }: { data: NamespaceInsights }) {
  const { podCount, restarts, restartTotal } = data;
  return <Card tone="restarts" index="03" topic="Containers" title="Restarts by Pod" icon={RotateCcw}>
    <div className="hi-measure"><strong>{restarts.length ? num(restartTotal) : '—'}</strong><span>reported restarts</span></div>
    <p className="hi-caption">{num(restarts.length)} of {units(podCount, 'Pod')} reporting counters.</p>
    {restarts.length ? <Bars rows={restarts} label="Reported restarts by Pod" group="Pod" scale={restarts[0].count}/>
      : <p className="hi-no-counters">No restart counters reported.</p>}
    <p className="hi-footnote">Reported app-container counters, summed per Pod and ranked highest first. Missing counts are not zeros.</p>
  </Card>;
}

export function HomeInsights({ namespace, resources, loaded, partial }: HomeInsightsProps) {
  const title = useId();
  const data = useMemo(() => loaded && namespace ? namespaceInsights(namespace, resources) : null, [loaded, namespace, resources]);
  const empty = !namespace ? ['Choose a namespace', 'Select a namespace to see its workload health.']
    : !loaded ? partial ? ['Snapshot unavailable', 'No snapshot data is available to summarize.']
      : ['Reading namespace snapshot…', 'Charts appear when the first snapshot arrives.']
    : !data?.podCount ? partial ? ['No Pods visible in this snapshot', 'The snapshot is incomplete. Pod access may be restricted.']
      : ['No Pods observed', 'The namespace snapshot contains no Pods.'] : null;
  return <section className="home-insights" aria-labelledby={title}>
    <div className="hi-heading">
      <div><p className="hi-overline"><ChartNoAxesColumn aria-hidden="true"/> Snapshot insights</p><h2 id={title}>Namespace health</h2></div>
      {namespace && <span className="hi-namespace"><Layers3 aria-hidden="true"/>{namespace}</span>}
    </div>
    {empty ? <div className="hi-empty" role="status"><Fingerprint aria-hidden="true"/><div><strong>{empty[0]}</strong><p>{empty[1]}</p></div></div>
      : data && <>
        {partial && <p role="status" className="hi-warning"><TriangleAlert aria-hidden="true"/>Partial snapshot. Counts reflect visible Pods only.</p>}
        <div key={namespace} className="hi-grid"><Readiness data={data}/><Placement data={data}/><Restarts data={data}/></div>
      </>}
  </section>;
}
