import { useMemo, useState } from 'react';
import { Box, ChevronDown, ChevronLeft, ChevronRight, Layers3, Network } from 'lucide-react';
import { namespaceCounts } from './namespace-map';
import type { Resource } from './model';
import './namespace-maps.css';

type Props = {
  names: string[]; active: string; resources: Resource[]; loaded: boolean; partial: boolean;
  onChoose: (name: string) => void; onMonitor: () => void;
};
const pageSize = 6;

export function NamespaceMaps({names, active, resources, loaded, partial, onChoose, onMonitor}: Props) {
  const [query, setQuery] = useState(''), [page, setPage] = useState(0), [expanded, setExpanded] = useState(false);
  const counts = useMemo(() => namespaceCounts(resources), [resources]);
  const available = useMemo(() => [...new Set([...names, ...counts.keys(), ...(active ? [active] : [])])].sort(), [names,counts,active]);
  const filtered = available.filter(x => x.includes(query.trim().toLowerCase()));
  const pages = Math.max(1,Math.ceil(filtered.length/pageSize)), current = Math.min(page,pages-1);
  const open = !active || expanded;
  function choose(ns: string) { setExpanded(false); setQuery(''); setPage(0); onChoose(ns); }
  return <section className="ns-directory" aria-label="Namespace maps">
    <div className="ns-directory-head">
      <div><Layers3 aria-hidden="true"/><strong>Namespace maps</strong>{active && <code>{active}</code>}</div>
      {active ? <div><button onClick={onMonitor}>Monitor namespace</button><button onClick={()=>choose('')}>All namespaces</button><button aria-expanded={open} onClick={()=>setExpanded(!expanded)}>Switch <ChevronDown/></button></div>
        : <small>{partial?'Observed namespaces': 'Namespaces'} · {available.length}</small>}
    </div>
    {open && <>
      {available.length>pageSize && <div className="ns-directory-nav"><input aria-label="Find a namespace map" placeholder="Find namespace…" value={query} onChange={e=>{setQuery(e.target.value);setPage(0);}}/>
        <button aria-label="Previous namespace maps" onClick={()=>setPage(current-1)} disabled={current===0}><ChevronLeft/></button>
        <small>{current+1} / {pages}</small><button aria-label="Next namespace maps" onClick={()=>setPage(current+1)} disabled={current===pages-1}><ChevronRight/></button></div>}
      <div className="ns-directory-grid">{filtered.slice(current*pageSize,(current+1)*pageSize).map(ns=>{
        // Other namespaces aren't part of a namespace-scoped read. Do not
        // display zeroes there, or reuse old counts as live observations.
        const c = loaded && (!active || active===ns) ? counts.get(ns) : undefined;
        return <button key={ns} type="button" aria-label={`Open ${ns} resource map`} aria-pressed={active===ns} onClick={()=>choose(ns)}>
          <strong>{ns}</strong><ChevronRight aria-hidden="true"/>
          <small>{c?<><Box/>{c.pods} {c.pods===1?'Pod':'Pods'} <Network/>{c.services} {c.services===1?'Service':'Services'}</>:'Open namespace'}</small>
          {c && <small className={c.attention?'ns-alert':''}>{c.total} observed{c.attention?` · ${c.attention} ${c.attention===1?'Pod needs':'Pods need'} attention`:''}</small>}
        </button>;
      })}</div>
      {!filtered.length && <p>{!loaded?'Waiting for namespace inventory.':query?'No matching namespaces.':'No visible namespaces. You can enter a known namespace in the filter above.'}</p>}
    </>}
  </section>;
}
