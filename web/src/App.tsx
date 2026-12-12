import { lazy, Suspense, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Activity, AlertTriangle, ArrowRight, Box, Cable, Check, ChevronDown, ChevronLeft, ChevronRight, CircleDot, Crosshair, Filter, Globe2, Grid2X2, Layers3, List, Monitor, Moon, Network, Radio, RefreshCw, Search, Sun, TerminalSquare, Unlink, X } from 'lucide-react';
import { useContexts, useSnapshot, useTheme, type Theme } from './live';
import { attention, DEMO, families, family, familyKeys, filterResources, graphSlice, makeIndex, PAGE_SIZE, type Family, type Snapshot } from './model';
import { FamilyIcon, Inspector, Status } from './Inspector';
import { Topology, type Selection } from './Topology';
import { NamespaceMaps } from './NamespaceMaps';
import { namespaceGraph } from './namespace-map';
import { Monitor as WorkloadMonitor } from './Monitor';
import { navGroups, viewFromLocation, views, type View } from './workspace-views';
import { ResourceCategories } from './ResourceCategories';
import type { AISession } from './ai-providers';
import { useCopilotHistory, type CopilotHistory } from './copilot-history';
import './style.css';
import './workspace-home.css';

const EMPTY:Snapshot={nodes:[],edges:[],warnings:[],updatedAt:''};
const Playground=lazy(()=>import('./Playground').then(m=>({default:m.Playground})));
const DeployWorkspace=lazy(()=>import('./DeployWorkspace').then(m=>({default:m.DeployWorkspace})));
const NamespaceHome=lazy(()=>import('./NamespaceHome').then(m=>({default:m.NamespaceHome})));
const AIChat=lazy(()=>import('./AIChat').then(m=>({default:m.AIChat})));
const ClusterLogs=lazy(()=>import('./ClusterLogs').then(m=>({default:m.ClusterLogs})));
const number=(n:number)=>n.toLocaleString();
const phaseNames={loading:'Reading snapshot',connecting:'Connecting',live:'Live stream',reconnecting:'Reconnecting',error:'Read failed',static:'Snapshot only'};
const scopesValid=(s:string)=> !s || s.length<=63 && /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(s);
function Terrain() {
  return <svg className="terrain" viewBox="0 0 282 102" fill="none" aria-hidden="true">
    <defs><pattern id="grid" width="12" height="12" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r=".75" fill="currentColor"/></pattern></defs>
    <rect width="282" height="102" fill="url(#grid)" opacity=".36"/>
    <g stroke="currentColor" strokeWidth="1.1">{Array.from({length:8},(_,i)=><path key={i} d="M-23 89c28-22 48-4 75-25s16-42 46-44 36 42 61 47 44-23 64-29 37 6 65-10" transform={`translate(${i*2-8} ${i*5.2-15})`}/>)}</g>
    <g stroke="currentColor" strokeWidth="1.5"><path d="M92 26h8m-4-4v8m118 27h8m-4-4v8"/></g>
  </svg>;
}
function App(){
  const {contexts,demo,warning,retry}=useContexts();
  const [context,setContext]=useState(DEMO);
  const [aiSession,setAISession]=useState<AISession|null>(null);
  const history=useCopilotHistory(aiSession);
  const [view,changeView]=useState<View>(()=>viewFromLocation(window.location.search));
  const setView=(next:View)=>{
    if(next===view)return;
    const url=new URL(window.location.href);
    if(next==='home')url.searchParams.delete('view');else url.searchParams.set('view',next);
    url.hash='';window.history.pushState(null,'',url);changeView(next);
  };
  useEffect(()=>{
    const pop=()=>changeView(viewFromLocation(window.location.search));
    window.addEventListener('popstate',pop);return ()=>window.removeEventListener('popstate',pop);
  },[]);
  const previousView=useRef(view);
  useEffect(()=>{
    document.title=`${views[view].title} · Cluster Atlas`;
    if(previousView.current!==view){
      document.getElementById('workspace-title')?.focus({preventScroll:true});
      window.scrollTo(0,0);previousView.current=view;
    }
  },[view]);
  const {theme,setTheme,dark}=useTheme();
  const ModeIcon=theme==='system'?Monitor:theme==='dark'?Moon:Sun;
  const missingContext=context!==demo&&!contexts.includes(context);
  const banner=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    const el=banner.current;
    if(!el)return;
    // Nav wrapping and text zoom change the clearance needed for page anchors.
    const measure=()=>document.documentElement.style.setProperty('--atlas-banner-height',`${Math.ceil(el.getBoundingClientRect().height)}px`);
    measure();
    const observer=typeof ResizeObserver==='undefined'?null:new ResizeObserver(measure);
    observer?.observe(el);
    if(!observer)window.addEventListener('resize',measure);
    return ()=>{observer?.disconnect();window.removeEventListener('resize',measure);document.documentElement.style.removeProperty('--atlas-banner-height');};
  },[]);
  return <div className="app-shell" data-view={view}>
    <a className="atlas-skip" href="#main">Skip to workspace</a>
    <header className="masthead" ref={banner}><div className="mast-inner">
      <a className="brand" href="./" onClick={e=>{if(!e.metaKey&&!e.ctrlKey&&!e.shiftKey&&!e.altKey){e.preventDefault();setView('home');}}} aria-label="Cluster Atlas Home"><img src="./atlas.svg" alt=""/><span>Cluster <b>Atlas</b></span></a>
      <span className="mast-rule"/><nav className="atlas-nav" aria-label="Workspace views">
        {navGroups.map(group=><div className="atlas-nav-group" role="group" aria-label={group.label} key={group.label}>
          <span aria-hidden="true">{group.label}</span><div>{group.views.map(key=>{
            const {label,icon:Icon}=views[key];return <button key={key} type="button" aria-current={view===key?'page':undefined} onClick={()=>setView(key)}><Icon aria-hidden="true"/>{label}</button>;
          })}</div></div>)}
      </nav>
      <div className="mast-actions"><div className="context-select"><TerminalSquare/><label htmlFor="context" className="sr-only">Kubernetes context</label>
        <select id="context" title="Kubeconfig contexts · refreshes automatically" value={context} onFocus={retry} onChange={e=>setContext(e.target.value)}>
          <option value={demo}>Demo context</option>{missingContext&&<option value={context} disabled>{context} · unavailable</option>}{contexts.map(c=><option key={c} value={c}>{c}</option>)}
        </select><ChevronDown/></div>
        <div className="theme-select"><ModeIcon/><select aria-label="Appearance" title="Appearance" value={theme} onChange={e=>setTheme(e.target.value as Theme)}>
          <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
        </select><ChevronDown/></div>
      </div>
    </div></header>
    <main id="main" tabIndex={-1}>{missingContext?<div className="notice error" role="alert">The selected context is no longer available. Restore its kubeconfig or select another context. <button onClick={retry}>Refresh contexts</button></div>:<Workspace key={context} {...{context,view,setView,dark,warning,retry,aiSession,setAISession,history}}/>}</main>
    <footer><span><img src="./atlas.svg" alt=""/>Cluster Atlas</span><span>Local Kubernetes workspace</span></footer>
  </div>;
}
function Workspace({context,view,setView,dark,warning,retry,aiSession,setAISession,history}:{context:string;view:View;setView:(v:View)=>void;dark:boolean;warning:string;retry:()=>void;aiSession:AISession|null;setAISession:React.Dispatch<React.SetStateAction<AISession|null>>;history:CopilotHistory}) {
  const [aiManifest,setAIManifest]=useState('');
  useEffect(()=>{if(view!=='deploy')setAIManifest('');},[view]);
  const scopeOnly=view==='playground'||view==='ai'||view==='logs';
  const workNS=useState(''),workDraft=useState(''),logsNS=useState(''),logsDraft=useState('');
  const [namespace,setNamespace]=view==='logs'?logsNS:workNS, [draft,setDraft]=view==='logs'?logsDraft:workDraft;
  const [query,setQuery]=useState(''), [kind,setKind]=useState('');
  const [category,setCategory]=useState<Family|''>('');
  const deferredQuery=useDeferredValue(query);
  const [page,setPage]=useState(0), [selection,setSelection]=useState<Selection>(null), [focus,setFocus]=useState<string|null>(null);
  const [mapPage,setMapPage]=useState(0);
  const [monitorTarget,setMonitorTarget]=useState<string>();
  const [knownNS,setKnownNS]=useState<string[]>([]), [namespaceError,setNSErr]=useState('');
  const live=useSnapshot(context,namespace), snapshot=live.snapshot||EMPTY;
  const index=useMemo(()=>makeIndex(snapshot),[snapshot]);
  // A scoped response can include cluster-scoped reference targets. Keep them available
  // in the inspector/focus view, but don't count them as matches for a namespace.
  const scoped=useMemo(()=>namespace?index.sorted.filter(n=>n.namespace===namespace):index.sorted,[index,namespace]);
  const matches=useMemo(()=>filterResources(index,deferredQuery,kind).filter(n=>(!namespace||n.namespace===namespace)&&(view!=='inventory'||!category||family(n.kind)===category)),[index,deferredQuery,kind,namespace,view,category]);
  const kindOptions=useMemo(()=>{
    const grouped=Object.fromEntries(familyKeys.map(k=>[k,[]])) as unknown as Record<Family,string[]>;
    for(const k of [...new Set([...index.kinds,...(kind?[kind]:[])])].sort()){
      const f=family(k);if(view!=='inventory'||!category||f===category)grouped[f].push(k);
    }
    return grouped;
  },[index.kinds,kind,view,category]);
  const focusId=view==='wiring'&&focus&&index.byId.has(focus)?focus:null;
  const nsGraph=useMemo(()=>view==='map'&&namespace?namespaceGraph(index,matches,namespace,mapPage,!!kind||!!deferredQuery.trim()):null,[index,matches,namespace,mapPage,kind,deferredQuery,view]);
  const graph=useMemo(()=>{
    if(nsGraph) return nsGraph;
    if(view!=='map'&&view!=='wiring') return {nodes:[],edges:[],total:0,totalEdges:0};
    if(focusId) return graphSlice(index,matches,focusId);
    const edges=index.edges.filter(e=>view==='map' ? ['owns','contains'].includes(e.relation) : e.relation!=='contains');
    return graphSlice({...index,edges},matches,null);
  },[nsGraph,index,matches,focusId,view]);
  const pages=Math.max(1,Math.ceil(matches.length/PAGE_SIZE)), current=Math.min(page,pages-1);
  const search=useRef<HTMLInputElement>(null), inspectorAnchor=useRef<HTMLDivElement>(null);
  const warnings=[...new Set([warning,...snapshot.warnings,...live.warnings].filter(Boolean))];
  const resourcesComplete=!!live.snapshot&&!warnings.length&&!live.error;
  // Observe known chats even while Copilot is unmounted: a resource could
  // disappear and be recreated before the user returns to this workspace.
  useLayoutEffect(()=>{history.observeWorkspace(context,namespace,index.byId,resourcesComplete);},[history,context,namespace,index,resourcesComplete]);
  const counts=useMemo(()=>{
    const ids=new Set(scoped.map(n=>n.id));
    const ns=new Set(scoped.flatMap(n=>[n.namespace,...(n.kind==='Namespace'?[n.name]:[])]).filter(Boolean));
    return [scoped.length,namespace?index.edges.filter(e=>ids.has(e.source)&&ids.has(e.target)).length:index.edges.length,ns.size,scoped.filter(n=>attention(n.status)).length];
  },[scoped,namespace,index]);
  const demoLanding=useRef(context===DEMO && view==='home');
  useEffect(()=>{
    if(view!=='home'||namespace){demoLanding.current=false;return;}
    if(demoLanding.current && live.snapshot){
      demoLanding.current=false;
      if(index.namespaces.includes('storefront')){setNamespace('storefront');setDraft('storefront');}
    }
  },[view,namespace,live.snapshot,index.namespaces]);
  useEffect(()=>{
    if(live.snapshot)setKnownNS(old=>{
      const merged=!namespace&&!snapshot.warnings.length?index.namespaces:[...new Set([...old,...index.namespaces])].sort();
      return merged.length===old.length&&merged.every((v,i)=>v===old[i])?old:merged;
    });
  },[index,namespace,live.snapshot,snapshot.warnings.length]);
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{if(search.current&&e.key==='/'&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!(e.target instanceof HTMLElement&&(/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)||e.target.isContentEditable))){
      e.preventDefault();search.current?.focus();
    }};
    window.addEventListener('keydown',key);return ()=>window.removeEventListener('keydown',key);
  },[]);
  const apply=(s:string)=>{
    const value=s.trim();
    if(!scopesValid(value)){setNSErr('Use a Kubernetes namespace name: lowercase letters, digits and hyphens, up to 63 characters.');return;}
    setNSErr('');setDraft(value);setNamespace(value);setFocus(null);setSelection(null);setMonitorTarget(undefined);setPage(0);setMapPage(0);
  };
  const submit=(e:FormEvent)=>{e.preventDefault();apply(draft);};
  const openNamespaceMap=(ns:string)=>{setView('map');setQuery('');setKind('');apply(ns);};
  const filterChanged=()=>{setFocus(null);setSelection(null);setMonitorTarget(undefined);setPage(0);setMapPage(0);};
  const choose=(s:Selection)=>{
    setSelection(s);
    if(s&&window.matchMedia('(max-width: 860px)').matches)requestAnimationFrame(()=>{
      inspectorAnchor.current?.scrollIntoView({block:'start',behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
    });
  };
  const showFocus=(id:string)=>{setView('wiring');setSelection({type:'node',id});setFocus(id);
    if(window.matchMedia('(max-width: 860px)').matches)requestAnimationFrame(()=>document.querySelector('.workspace-panels')?.scrollIntoView({block:'start'}));};
  const noData=!live.snapshot;
  const emptyTitle=live.phase==='error'&&noData?'Snapshot unavailable':noData?'Reading the cluster…':'No matching resources';
  const emptyDetail=noData?(live.phase==='error'?'Check the error above, then retry.':'Waiting for the first snapshot.'):'Try another namespace, kind or search term.';
  const updated=new Date(snapshot.updatedAt);
  const dateOK=snapshot.updatedAt&&!Number.isNaN(updated.getTime());
  const stats=[{label:'Resources',icon:Box,class:'teal'},{label:'Relationships',icon:Cable,class:'blue'},{label:'Namespaces',icon:Layers3,class:'violet'},{label:'Need attention',icon:Activity,class:'gold'}];
  const namespaceField=<form className="ns-field filter-field" onSubmit={submit}><Layers3/><label htmlFor="ns">Namespace</label>
    <input id="ns" autoComplete="off" list="namespaces" value={draft} aria-label="Namespace" aria-invalid={!!namespaceError} title="Type a namespace and press Enter to apply" placeholder="All namespaces" onChange={e=>{setDraft(e.target.value);setNSErr('');}}/>
    <datalist id="namespaces">{knownNS.map(ns=><option key={ns} value={ns}/>)}</datalist>
    {draft!==namespace?<button type="submit" className="apply-ns" aria-label="Apply namespace" title="Apply namespace"><Check/></button>:namespace?
      <button type="button" className="clear-ns" title="Clear namespace" aria-label="Clear namespace" onClick={()=>apply('')}><X/></button>:null}
  </form>;
  return <>
    {view==='ai'?<div className="copilot-toolbar">
      <div><div className="eyebrow"><i/>Operate</div><h1 id="workspace-title" tabIndex={-1}>{views.ai.title}</h1></div>
      {namespaceField}
    </div>:<>
    <div className="breadcrumbs"><Globe2/><span>Workspace</span><ChevronRight/><strong>{context===DEMO?'Demo context':context}</strong>{namespace&&<><ChevronRight/><strong>{namespace}</strong></>}</div>
    <section className="page-intro"><div><div className="eyebrow"><i/>Kubernetes explorer</div>
      <h1 id="workspace-title" tabIndex={-1}>{views[view].title}</h1>
      <p>{views[view].description}</p>
    </div><Terrain/></section></>}
    {view!=='home'&&!scopeOnly&&view!=='deploy'&&<section className="stats" aria-label="Snapshot overview">{stats.map(({label,icon:Icon,class:color},i)=><article key={label} className={color}>
      <div className="metric-head"><span className="metric-icon"><Icon/></span><span>{label}</span></div><strong>{noData?'—':number(counts[i])}</strong>
    </article>)}</section>}
    {view!=='home'&&view!=='deploy'&&view!=='ai'&&<section className={scopeOnly?'filter-bar playground-scope-filter':'filter-bar'} aria-label="Resource filters">
      {!scopeOnly&&<label className="search-field"><Search/><input ref={search} value={query} type="search" aria-label="Search resources" placeholder="Search resources…" onChange={e=>{setQuery(e.target.value);filterChanged();}}/><kbd>/</kbd></label>}
      {namespaceField}
      {!scopeOnly&&<label className="filter-field kind-field"><Filter/><span>Kind</span><select aria-label="Filter by kind" value={kind} onChange={e=>{const k=e.target.value;setKind(k);if(k&&family(k)!==category)setCategory('');filterChanged();}}>
        <option value="">All kinds</option>{familyKeys.map(f=>kindOptions[f].length>0&&<optgroup label={families[f].label} key={f}>{kindOptions[f].map(k=><option key={k}>{k}</option>)}</optgroup>)}
      </select><ChevronDown/></label>}
    </section>}
    {view!=='home'&&view!=='deploy'&&namespaceError&&<div className="notice error" role="alert"><AlertTriangle/>{namespaceError}</div>}
    {live.error&&<div className="notice error" role="alert"><AlertTriangle/><div><strong>Snapshot read failed.</strong> {live.error} {live.snapshot?'Showing the last successful snapshot.':''}</div>
      <button onClick={live.refresh}>Retry</button></div>}
    {warnings.length>0&&<details className="notice warnings"><summary><AlertTriangle/>{warnings.length===1?'1 inventory warning':`${warnings.length} inventory warnings`}<ChevronDown/></summary>
      <ul>{warnings.map(w=><li key={w}>{w}</li>)}</ul>{warning&&<button onClick={retry}>Retry context discovery</button>}</details>}
    {view==='home'?<Suspense fallback={<p role="status">Loading namespace home…</p>}>
      <NamespaceHome context={context} namespace={namespace} names={knownNS} resources={scoped} loaded={!noData} partial={!!(warnings.length||live.error)} phase={live.phase} phaseLabel={phaseNames[live.phase]} refresh={live.refresh}
        onNamespace={ns=>{demoLanding.current=false;apply(ns);setKind('');setQuery('');setCategory('');}} onInventory={f=>{filterChanged();setQuery('');setKind('');setCategory(f);setView('inventory');}}/>
    </Suspense>:view==='logs'?<Suspense fallback={<p role="status">Loading live logs…</p>}>
      <ClusterLogs context={context} namespace={namespace} index={index} loaded={!noData} partial={!!(warnings.length||live.error)}/>
    </Suspense>:view==='ai'?<Suspense fallback={<p role="status">Loading Cluster Copilot…</p>}>
      <AIChat key={namespace} context={context} namespace={namespace} resources={scoped} resourcesComplete={resourcesComplete} history={history} session={aiSession} setSession={setAISession}
        onReviewYAML={yaml=>{setAIManifest(yaml);setView('deploy');}}/>
    </Suspense>:view==='deploy'?<Suspense fallback={<p role="status">Loading deployment workspace…</p>}>
      <DeployWorkspace context={context} namespace={namespace} namespaces={knownNS} resources={index.sorted} initialYAML={aiManifest}/>
    </Suspense>:view==='playground'?<Suspense fallback={<p role="status">Loading Playground…</p>}>
      <Playground key={JSON.stringify([context,namespace])} context={context} namespace={namespace} index={index} phase={live.phase} updatedAt={snapshot.updatedAt} warnings={warnings}/>
    </Suspense>:<div className="workspace-panels">
      <section className="primary-panel panel">
        {view==='map'&&<NamespaceMaps names={knownNS} active={namespace} resources={index.sorted} loaded={!!live.snapshot} partial={!!warnings.length} onChoose={openNamespaceMap} onMonitor={()=>{setView('monitor');setQuery('');setKind('');setSelection(null);}}/>}
        <header className="panel-title"><span className="title-label">{view==='monitor'?<Activity/>:view!=='inventory'?<Network/>:<List/>}{view==='map'?'Ownership topology':view==='wiring'?'Resource connections':view==='monitor'?'Live resources':'Inventory'}</span>
          <div className="panel-actions"><span className={`stream-chip phase-${live.phase}`} role="status"><i/>{phaseNames[live.phase]}</span>
            <button className="icon-button" disabled={live.phase==='loading'} title="Refresh snapshot" aria-label="Refresh snapshot" onClick={live.refresh}><RefreshCw/></button></div></header>
        {view==='monitor'?(live.snapshot?<WorkloadMonitor key={JSON.stringify([context,namespace,kind,monitorTarget])} initialId={monitorTarget} context={context} namespace={namespace} resources={matches} index={index} partial={!!snapshot.warnings.length||!!live.warnings.length||!!live.error} onSelect={id=>choose({type:'node',id})} onFocus={showFocus}/>:<div className="list-empty"><Activity/><strong>{emptyTitle}</strong><span>{emptyDetail}</span></div>):view!=='inventory'?<>
          {focusId&&<div className="focus-bar"><Crosshair/><span>Focus: <strong>{index.byId.get(focusId)!.name}</strong></span><button aria-label="Exit focus" onClick={()=>setFocus(null)}><X/></button></div>}
          <Topology nodes={graph.nodes} edges={graph.edges} dark={dark} layoutKey={JSON.stringify([view,context,namespace,kind,deferredQuery,focusId,nsGraph?.current])} focus={focusId} selection={selection} onSelect={choose} emptyTitle={emptyTitle} emptyDetail={emptyDetail}/>
          <div className="panel-bottom"><span><CircleDot/>{number(graph.nodes.length)}{graph.nodes.length<graph.total?` of ${number(graph.total)}`:''} {graph.total===1?'node':'nodes'} <i/> {number(graph.edges.length)}{graph.edges.length<graph.totalEdges?` of ${number(graph.totalEdges)}`:''} {graph.totalEdges===1?'edge':'edges'}</span>
            {nsGraph&&nsGraph.pages>1&&<div className="pages map-page-controls"><button aria-label="Previous map page" disabled={!nsGraph.current} onClick={()=>{setMapPage(nsGraph.current-1);setSelection(null);}}><ChevronLeft/></button><small>Map {nsGraph.current+1} / {nsGraph.pages}</small><button aria-label="Next map page" disabled={nsGraph.current+1>=nsGraph.pages} onClick={()=>{setMapPage(nsGraph.current+1);setSelection(null);}}><ChevronRight/></button></div>}
            <button onClick={()=>{setView('inventory');setPage(0);}}>Open inventory<ArrowRight/></button></div>
        </>:<>
          <ResourceCategories compact resources={scoped} loaded={!noData} selected={category} onChoose={f=>{filterChanged();setCategory(f);setKind('');}}/>
          <div className="inventory-scroll"><table><thead><tr><th>Resource / kind</th><th>Namespace</th><th>Status</th></tr></thead><tbody>
            {matches.slice(current*PAGE_SIZE,(current+1)*PAGE_SIZE).map(n=><tr key={n.id} data-selected={selection?.type==='node'&&selection.id===n.id} onClick={()=>choose({type:'node',id:n.id})}>
              <td><button className="resource-link" onClick={e=>{e.stopPropagation();choose({type:'node',id:n.id});}}><FamilyIcon kind={n.kind}/><span><strong>{n.name}</strong><small>{n.kind}</small></span></button></td>
              <td className="ns-cell">{n.namespace||'Cluster-scoped'}</td><td><Status value={n.status}/></td></tr>)}
          </tbody></table>{!matches.length&&<div className="list-empty"><Unlink/><strong>{emptyTitle}</strong><span>{emptyDetail}</span></div>}</div>
          <div className="panel-bottom"><span>{matches.length?`${number(current*PAGE_SIZE+1)}–${number(Math.min(matches.length,(current+1)*PAGE_SIZE))} of ${number(matches.length)} resources`:'0 resources'}</span>
            <div className="pages"><button aria-label="Previous page" disabled={current===0} onClick={()=>setPage(current-1)}><ChevronLeft/></button><small>{current+1} / {pages}</small>
              <button aria-label="Next page" disabled={current+1>=pages} onClick={()=>setPage(current+1)}><ChevronRight/></button></div></div>
        </>}
      </section>
      <div ref={inspectorAnchor} className="inspector-anchor"><Inspector index={index} selection={selection} onSelect={choose} onFocus={showFocus} onNamespace={openNamespaceMap} onMonitor={view==='monitor'?undefined:n=>{apply(n.namespace);setCategory('');setKind(n.kind);setQuery(n.name);setMonitorTarget(n.id);setView('monitor');}}/></div>
    </div>}
    <div className="workspace-caption"><span><Radio/>{context===DEMO?'Offline demo':'Kubernetes context'}<i/>{namespace||'All namespaces'}</span>
      <span><Grid2X2/>{dateOK?<time dateTime={snapshot.updatedAt} title={updated.toLocaleString()}>Snapshot at {updated.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'})}</time>:'No snapshot yet'}</span></div>
  </>;
}
export default App;
