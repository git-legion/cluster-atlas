import { useMemo, useState, type CSSProperties } from 'react';
import { ArrowDownLeft, ArrowRight, ArrowUpRight, Box, Braces, Cable, ChevronLeft, ChevronRight, CircleDot, Crosshair, Database, Fingerprint, Layers3, ListFilter, Network, PanelRight, Radio, Shield, SlidersHorizontal, X } from 'lucide-react';
import { attention, evidenceText, families, family, object, relatedEvents, text, type Family, type Index, type Link, type Resource } from './model';
import { ManifestPreview } from './ManifestPreview';
import type { Selection } from './Topology';
import { tabFor } from './monitor-data';

export const familyIcons = {workload:Box,network:Network,config:SlidersHorizontal,storage:Database,access:Shield,insights:Radio,platform:Layers3,other:Braces};
export function FamilyIcon({kind}:{kind:string}) {
  const f=family(kind), Icon=familyIcons[f];
  return <span className="family-icon" style={{'--family':families[f].color,'--family-light':families[f].dark} as CSSProperties}><Icon size={17} strokeWidth={1.7}/></span>;
}
export function Status({value}:{value:string}) {
  return <span className={`resource-status ${attention(value)?'status-attention':''}`}><i/>{value || 'Not reported'}</span>;
}
type Props = {index:Index; selection:Selection; onSelect:(s:Selection)=>void; onFocus:(id:string)=>void; onNamespace:(ns:string)=>void; onMonitor?:(resource:Resource)=>void};
function Paged<T,>({items,render}:{items:T[];render:(item:T)=>React.ReactNode}) {
  const [offset,setOffset]=useState(0);
  const start=Math.min(offset,Math.max(0,Math.floor((items.length-1)/5)*5));
  return <>{items.slice(start,start+5).map(render)}{items.length>5 && <div className="mini-pagination">
    <span>{start+1}–{Math.min(items.length,start+5)} of {items.length}</span>
    <button aria-label="Previous related items" disabled={start===0} onClick={()=>setOffset(start-5)}><ChevronLeft/></button>
    <button aria-label="Next related items" disabled={start+5>=items.length} onClick={()=>setOffset(start+5)}><ChevronRight/></button></div>}</>;
}
function ResourceDetail({node:n,index,onSelect,onFocus,onNamespace,onMonitor}:{node:Resource}&Pick<Props,'index'|'onSelect'|'onFocus'|'onNamespace'|'onMonitor'>) {
  const [tab,setTab]=useState<'overview'|'manifest'>('overview');
  const events=useMemo(()=>relatedEvents(n,index),[n,index]);
  const wires=index.neighbors.get(n.id)||[];
  const missing=index.missing.get(n.id)||[];
  const labels=Object.entries(n.labels || {});
  const conditions=object(n.manifest.status).conditions;
  return <>
    <div className="inspect-identity"><FamilyIcon kind={n.kind}/><div><span className="micro">{n.kind}</span><h3>{n.name}</h3></div></div>
    <div className="inspect-tabs"><button aria-pressed={tab==='overview'} onClick={()=>setTab('overview')}><ListFilter/>Overview</button><button aria-pressed={tab==='manifest'} onClick={()=>setTab('manifest')}><Braces/>Manifest</button></div>
    {tab==='manifest'? <ManifestPreview resource={n}/> : <div className="inspect-scroll">
      <dl className="metadata"><dt>Status</dt><dd><Status value={n.status}/></dd><dt>Namespace</dt><dd>{n.namespace||'Cluster-scoped'}</dd><dt>API version</dt><dd>{n.apiVersion||'Not reported'}</dd></dl>
      <button className="focus-action" onClick={()=>onFocus(n.id)}><Crosshair/>Focus connections<ArrowRight/></button>
      {onMonitor&&tabFor(n)&&<button className="focus-action" onClick={()=>onMonitor(n)}><Radio/>Open in monitor<ArrowRight/></button>}
      {(n.namespace||(n.kind==='Namespace'&&n.apiVersion==='v1'))&&<button className="focus-action" onClick={()=>onNamespace(n.namespace||n.name)}><Layers3/>View namespace map<ArrowRight/></button>}
      <section><h4><Cable/>Relationships<span>{wires.length}</span></h4>
        {!wires.length?<p>No observed relationships.</p>:<Paged items={wires} render={e=>{
          const out=e.source===n.id,other=index.byId.get(out?e.target:e.source)!;
          return <button key={e.id} className="wire-row" onClick={()=>onSelect({type:'edge',id:e.id})}>
            {out?<ArrowUpRight/>:<ArrowDownLeft/>}<span><small>{e.relation}</small><strong>{other.name}</strong></span><ChevronRight/></button>;
        }}/>}
      </section>
      {missing.length>0&&<section><h4><Cable/>Unresolved references<span>{missing.length}</span></h4>
        <p>These targets could not be verified in the current inventory.</p>
        <Paged items={missing} render={r=><p key={`${r.kind}:${r.namespace}:${r.name}:${r.evidence}`}><strong>{r.kind} / {r.name}</strong> · {r.reason}<br/>{r.evidence}</p>}/>
      </section>}
      <section><h4><Radio/>Related events<span>{events.length}</span></h4>
        {!events.length?<p>No related events in this snapshot.</p>:<Paged items={events} render={ev=><button className="event-row" key={ev.id} onClick={()=>onSelect({type:'node',id:ev.id})}>
          <strong>{text(ev.manifest.reason,ev.name)}</strong><span>{text(ev.manifest.note||ev.manifest.message,ev.status)}</span></button>}/>}
      </section>
      {!!labels.length && <section><h4><Fingerprint/>Labels<span>{labels.length}</span></h4><div className="label-cloud">{labels.map(([k,v])=><code key={k}>{k}={v}</code>)}</div></section>}
      {Array.isArray(conditions) && conditions.length>0 && <section><h4><CircleDot/>Conditions</h4>{conditions.map((v,i)=>{const c=object(v);return <p key={i}><strong>{text(c.type)}</strong> · {text(c.status)} {text(c.reason)}</p>;})}</section>}
    </div>}
  </>;
}
function EdgeDetail({edge:e,index,onSelect}:{edge:Link}&Pick<Props,'index'|'onSelect'>) {
  return <div className="inspect-scroll edge-detail">
    <div className="inspect-identity"><span className="family-icon"><Cable/></span><div><span className="micro">Relationship</span><h3>{e.relation}</h3></div></div>
    {(['source','target'] as const).map(end=>{const n=index.byId.get(e[end])!;return <section key={end}><h4>{end==='source'?'Source':'Target'}</h4>
      <button className="endpoint" onClick={()=>onSelect({type:'node',id:n.id})}><FamilyIcon kind={n.kind}/><span><small>{n.kind}</small><strong>{n.name}</strong></span><ChevronRight/></button></section>;})}
    <section><h4><Fingerprint/>Connection evidence</h4><pre className="evidence" tabIndex={0}>{evidenceText(e)||'No evidence was supplied for this relationship.'}</pre></section>
  </div>;
}
export function Inspector({index,selection,onSelect,onFocus,onNamespace,onMonitor}:Props) {
  const node=selection?.type==='node'?index.byId.get(selection.id):null;
  const edge=selection?.type==='edge'?index.edges.find(e=>e.id===selection.id):null;
  const counts=useMemo(()=>{const c={} as Record<Family,number>; index.sorted.forEach(n=>{const f=family(n.kind);c[f]=(c[f]||0)+1;});return c;},[index]);
  return <aside className="inspector panel" aria-label="Resource inspector">
    <header className="panel-title"><span className="title-label"><PanelRight/>Inspector</span>{(node||edge)?<button className="icon-button" aria-label="Clear selection" onClick={()=>onSelect(null)}><X/></button>:<span className="micro">Details</span>}</header>
    {node?<ResourceDetail key={node.id} node={node} index={index} onSelect={onSelect} onFocus={onFocus} onNamespace={onNamespace} onMonitor={onMonitor}/>:edge?<EdgeDetail edge={edge} index={index} onSelect={onSelect}/>:<>
      <div className="guide"><div className="guide-reticle" aria-hidden="true"><Crosshair/></div><h3>Inspect a resource</h3><p>Select a node or resource row to explore its status, relationships and manifest.</p></div>
      <section className="legend"><h4>Resource families</h4>{(Object.keys(families) as Family[]).map(k=>{
        const Icon=familyIcons[k],meta=families[k];return <div className="legend-row" key={k} style={{'--family':meta.color,'--family-light':meta.dark} as CSSProperties}><Icon/><span>{meta.label}</span><b>{counts[k]||0}</b></div>;
      })}</section><div className="legend-foot"><Cable/>Select an edge to inspect its evidence.</div>
    </>}
  </aside>;
}
