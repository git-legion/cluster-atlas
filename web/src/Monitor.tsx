import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Activity, AlertTriangle, Box, Cable, ChevronDown, ChevronLeft, ChevronRight, Crosshair, ExternalLink, Layers3, Network, PanelRight, Search, Unplug } from 'lucide-react';
import { FamilyIcon } from './Inspector';
import { DEMO, type Index, type Resource } from './model';
import { monitorIndex, monitorRow, monitorTabs, tabFor, type MonitorTab, type Row } from './monitor-data';
import { MonitorReaders } from './monitor-readers';
import { WorkloadTelemetry } from './WorkloadTelemetry';
import './monitor.css';

type Props = {
  context: string; namespace: string; resources: Resource[]; index: Index; partial?: boolean; initialId?:string;
  onSelect: (id: string) => void; onFocus: (id: string) => void;
};
const pageSize = 10;
const tabIcons = { Pods: Box, Services: Cable, Deployments: Layers3, Network };
const descriptions = {
  Pods: 'Readiness, restarts and node placement.',
  Services: 'Declared ports and readiness reported by EndpointSlices.',
  Deployments: 'Replica health and live usage across the Pods managed by each Deployment.',
  Network: 'Configured routes, policies and endpoint inventory. Not a traffic feed.',
};

function ResourceRow({ row, open, onToggle, context, onSelect, onFocus, onChart }: {
  row: Row; open: boolean; onToggle: () => void; onChart:()=>void;
} & Pick<Props, 'context' | 'onSelect' | 'onFocus'>) {
  const { node, facts, details } = row, detailId = useId();
  return <li className="mon-row" data-open={open || undefined}>
    <button type="button" className="mon-identity" aria-expanded={open} aria-controls={open ? detailId : undefined} onClick={onToggle}>
      <FamilyIcon kind={node.kind}/><span className="mon-name"><strong>{node.name}</strong><small>{node.namespace || 'Cluster-scoped'} <span>·</span> {node.kind}</small></span>
      {node.status && <span className="mon-phase">{node.status}</span>}<ChevronDown className="mon-chevron"/>
    </button>
    <dl className="mon-facts">{facts.map(f => <div key={f.label}><dt>{f.label}</dt><dd data-tone={f.tone}>{f.tone && <i/>}{f.value}</dd></div>)}</dl>
    {open && <div className="mon-expanded" id={detailId}>
      {!!details.length && <dl className="mon-detail">{details.map(d => <div key={d.label}><dt>{d.label}</dt><dd>{d.values.slice(0, 12).map((v, i) => <span key={i}>{v}</span>)}{d.values.length > 12 && <small>{d.values.length - 12} more · see inspector</small>}</dd></div>)}</dl>}
      {!!row.links.length && <div className="mon-links"><span className="mon-label">{context === DEMO ? 'Example published URLs' : 'Published URLs'}</span>
        {row.links.slice(0, 12).map(url => context === DEMO ? <code key={url}>{url}</code> : <a key={url} href={url} target="_blank" rel="noopener noreferrer">{url}<ExternalLink aria-hidden="true"/><span className="sr-only"> (opens in a new tab)</span></a>)}
        {row.links.length > 12 && <small>{row.links.length - 12} more · see inspector</small>}
      </div>}
      <div className="mon-actions">
        {['Pods','Deployments'].includes(tabFor(node)||'')&&<button type="button" className="mon-button mon-accent" onClick={onChart}><Activity/>Chart this workload</button>}
        <button type="button" className="mon-button" onClick={() => onSelect(node.id)}><PanelRight/>Inspect resource</button>
        <button type="button" className="mon-button" onClick={() => onFocus(node.id)}><Crosshair/>Focus connections</button>
      </div>
      {(tabFor(node) === 'Pods' || tabFor(node) === 'Services') && <MonitorReaders row={row} context={context}/>}
    </div>}
  </li>;
}

function MonitorScope({ resources, index, namespace, context, partial = false, initialId, onSelect, onFocus }: Props) {
  const id = useId(), tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const groups = useMemo(() => {
    const groups: Record<MonitorTab, Resource[]> = { Pods: [], Services: [], Deployments: [], Network: [] };
    for (const n of resources) {
      const tab = tabFor(n);
      if (tab && (!namespace || n.namespace === namespace)) groups[tab].push(n);
    }
    return groups;
  }, [resources, namespace]);
  const inv = useMemo(() => monitorIndex(index), [index]);
  const initialNode = initialId ? index.byId.get(initialId) : undefined;
  const [tab, setTab] = useState<MonitorTab>(() => (initialNode && tabFor(initialNode)) || monitorTabs.find(t => groups[t].length) || 'Pods');
  const [query, setQuery] = useState(''), [page, setPage] = useState(0), [expanded, setExpanded] = useState<string | null>(()=>initialNode?monitorRow(initialNode,inv,partial).identity:null);
  const [chart,setChart]=useState(''), [chartOpen,setChartOpen]=useState(false), [interval,setInterval]=useState(5000);
  const chartAnchor=useRef<HTMLDivElement>(null);
  const filtered = useMemo(() => {
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (!terms.length) return groups[tab];
    return groups[tab].filter(n => {
      const r = monitorRow(n, inv, partial);
      const source = [index.search.get(n.id), ...r.facts.map(f => `${f.label} ${f.value}`), ...r.details.flatMap(d => d.values), ...r.links].join(' ').toLowerCase();
      return terms.every(t => source.includes(t));
    });
  }, [groups, tab, query, index, inv, partial]);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize)), current = Math.min(page, pages - 1), start = current * pageSize;
  const visible = useMemo(() => filtered.slice(start, start + pageSize).map(n => monitorRow(n, inv, partial)), [filtered, start, inv, partial]);
  const chartable=tab==='Pods'||tab==='Deployments';
  const target=filtered.find(n=>n.id===chart) ?? (!chartOpen ? filtered[0] : undefined);
  const selectTab = (next: MonitorTab) => { if (next !== tab) { setTab(next); setQuery(''); setPage(0); setExpanded(null);setChart('');setChartOpen(false); } };
  const onTabKey = (e: KeyboardEvent, i: number) => {
    const count=monitorTabs.length;
    const next = e.key === 'ArrowRight' ? (i + 1) % count : e.key === 'ArrowLeft' ? (i + count-1) % count : e.key === 'Home' ? 0 : e.key === 'End' ? count-1 : -1;
    if (next !== -1) { e.preventDefault(); selectTab(monitorTabs[next]); tabRefs.current[next]?.focus(); }
  };
  return <div className="mon-root">
    <div role="tablist" aria-label="Monitor resources" className="mon-tabs">{monitorTabs.map((t, i) => {
      const Icon = tabIcons[t];
      return <button type="button" key={t} role="tab" id={`${id}-tab-${t}`} aria-controls={tab === t ? `${id}-panel-${t}` : undefined} aria-selected={tab === t} tabIndex={tab === t ? 0 : -1}
        ref={el => { tabRefs.current[i] = el; }} onKeyDown={e => onTabKey(e, i)} onClick={() => selectTab(t)}><Icon aria-hidden="true"/>{t}<small aria-hidden="true">{groups[t].length.toLocaleString()}</small></button>;
    })}</div>
    <div role="tabpanel" key={tab} id={`${id}-panel-${tab}`} aria-labelledby={`${id}-tab-${tab}`}>
      <div className="mon-toolbar"><div><h3>{tab === 'Network' ? 'Network resources' : `${tab.slice(0,-1)} monitor`}</h3><p>{descriptions[tab]}</p></div>
        <label className="mon-search"><Search aria-hidden="true"/><input type="search" aria-label={`Search ${tab.toLowerCase()} monitor`} placeholder={`Search ${tab.toLowerCase()}…`} value={query} onChange={e => { setQuery(e.target.value); setPage(0); setExpanded(null); }}/></label>
      </div>
      {partial && <p className="mon-limited"><AlertTriangle aria-hidden="true"/>Limited inventory. Counts reflect only the resources observed.</p>}
      {chartable&&<div className="wt-launch" ref={chartAnchor}>
        <div className="wt-launch-bar"><div><strong><Activity/>Live charts</strong><small>CPU, memory, events and logs</small></div>
          <label><span className="sr-only">Chart workload</span><select value={target?.id||''} disabled={!filtered.length} onChange={e=>setChart(e.target.value)}>
            {!target&&<option value="">Select a workload</option>}{filtered.map(n=><option key={n.id} value={n.id}>{n.namespace} / {n.name}</option>)}
          </select></label>
          {(!chartOpen||!target)&&<button className="mon-button mon-accent" disabled={!target} onClick={()=>{if(target){setChart(target.id);setChartOpen(true);}}}>Open live charts</button>}
        </div>
        {chartOpen&&target&&<WorkloadTelemetry key={monitorRow(target,inv,partial).identity} node={target} context={context} interval={interval} setInterval={setInterval} close={()=>setChartOpen(false)}/>}
      </div>}
      {filtered.length ? <ul className="mon-list" aria-label={`${tab} in current scope`}>{visible.map(row =>
        <ResourceRow key={row.identity} row={row} open={expanded === row.identity} onToggle={() => setExpanded(old => old === row.identity ? null : row.identity)}
          onChart={()=>{setChart(row.node.id);setChartOpen(true);chartAnchor.current?.scrollIntoView?.({block:'start'});}} {...{ context, onSelect, onFocus }}/>)}</ul> :
        <div className="list-empty"><Unplug/><strong>No matching {tab === 'Network' ? 'network resources' : tab.toLowerCase()}</strong><span>Check your search, namespace and kind filters.</span></div>}
      <div className="panel-bottom mon-bottom"><span role="status">{filtered.length ? `${start + 1}–${Math.min(start + pageSize, filtered.length)} of ${filtered.length.toLocaleString()}` : '0'} resources</span>
        <div className="pages"><button type="button" aria-label="Previous monitor page" disabled={!current} onClick={() => { setPage(current - 1); setExpanded(null); }}><ChevronLeft/></button><small>{current + 1} / {pages}</small>
          <button type="button" aria-label="Next monitor page" disabled={current + 1 >= pages} onClick={() => { setPage(current + 1); setExpanded(null); }}><ChevronRight/></button></div></div>
    </div>
  </div>;
}

export function Monitor(props: Props) {
  return <MonitorScope key={JSON.stringify([props.context, props.namespace])} {...props}/>;
}
