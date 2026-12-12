import { useMemo, useState, type FormEvent } from 'react';
import { Activity, ArrowRight, Boxes, ChevronRight, Layers3, Network, Radio, RefreshCw, TerminalSquare } from 'lucide-react';
import { DEMO, type Family, type Resource } from './model';
import { HomeInsights } from './HomeInsights';
import { HomeConsole } from './HomeConsole';
import { ResourceCategories } from './ResourceCategories';
import { NamespacePodBoard } from './NamespacePodBoard';

type Props = {
  context:string; namespace:string; names:string[]; resources:Resource[]; loaded:boolean; partial:boolean;
  phase:string; phaseLabel:string; refresh:()=>void; onNamespace:(ns:string)=>void; onInventory:(f:Family|'')=>void;
};
export function NamespaceHome({context,namespace,names,resources,loaded,partial,phase,phaseLabel,onNamespace,onInventory, refresh}:Props){
  const [manual,setManual]=useState(false),[entry,setEntry]=useState(''),[error,setError]=useState('');
  const [allPods,setAllPods]=useState(false);
  const options=useMemo(()=>Array.from(new Set([...names,...(namespace?[namespace]:[])])).sort(),[names,namespace]);
  const scoped=useMemo(()=>resources.filter(r=>!!namespace&&r.namespace===namespace),[namespace,resources]);
  const submit=(e:FormEvent)=>{
    e.preventDefault();const ns=entry.trim();
    if(!ns||ns.length>63||!/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(ns)){setError('Enter a namespace name: up to 63 lowercase letters, digits or hyphens.');return;}
    setError('');setManual(false);onNamespace(ns);
  };
  const health=<div id="home-health" tabIndex={-1}><HomeInsights namespace={namespace} resources={scoped} loaded={loaded} partial={partial}/></div>;
  return <div className="namespace-home">
    <section className="home-scope" aria-label="Namespace controls">
      <div className="home-picker"><label htmlFor="home-namespace"><Layers3/>Namespace</label>
        <select id="home-namespace" value={namespace} onChange={e=>{setManual(false);setError('');onNamespace(e.target.value);}}>
          <option value="">Choose a namespace…</option>{options.map(ns=><option key={ns}>{ns}</option>)}
        </select>
        <button type="button" className="home-subtle" aria-expanded={manual} aria-controls="home-manual" onClick={()=>{setManual(v=>!v);setEntry('');setError('');}}>Enter a name</button></div>
      <div className="home-live"><span className={`stream-chip phase-${phase}`}><i/>{phaseLabel}</span>
        {context===DEMO&&<span className="home-sim">Simulated</span>}
        <button aria-label="Refresh Home snapshot" className="icon-button" disabled={phase==='loading'} onClick={refresh}><RefreshCw/></button></div>
      {manual&&<form id="home-manual" className="home-manual" onSubmit={submit}><label>Namespace name<input autoFocus autoComplete="off" spellCheck={false} aria-invalid={!!error} aria-describedby={error?'home-ns-error':undefined} value={entry} onChange={e=>{setEntry(e.target.value);setError('');}} placeholder="e.g. employee-app"/></label>
        <button className="home-action">Open namespace <ArrowRight/></button><small>Use a name directly if your account can’t list namespaces.</small>
        {error&&<p id="home-ns-error" role="alert">{error}</p>}</form>}
    </section>
    {!namespace?<section className="home-welcome"><Network aria-hidden="true"/><h2>Choose the namespace you want to observe</h2>
      <p>View its workload health, CPU and memory charts, container logs and Pod terminal here. For a namespace missing from the list, use <strong>Enter a name</strong>.</p>
    </section>:<>
      <div className="home-mode" role="group" aria-label="Monitoring view"><strong>Monitoring view</strong><div>
        <button type="button" aria-pressed={!allPods} onClick={()=>setAllPods(false)}><TerminalSquare/>Single workload</button>
        <button type="button" aria-pressed={allPods} onClick={()=>setAllPods(true)}><Layers3/>All Pods · graphs &amp; logs</button>
      </div></div>
      <div className="home-jumps" aria-label="Home sections"><span>On this page</span>
        <a href="#home-health"><Activity/>Health</a><a href="#home-workloads"><Activity/>{allPods?'All Pod charts & logs':'Metrics, logs & shell'}</a><a href="#home-resources"><Boxes/>Resource categories</a></div>
      {!allPods&&health}
      <div id="home-workloads" tabIndex={-1}>
        {!loaded?<p className="home-placeholder" role="status"><Radio/>{phase==='error'?'Workload inventory unavailable. Retry the snapshot above.':'Reading workloads in this namespace…'}</p>:
          allPods?<NamespacePodBoard context={context} namespace={namespace} resources={scoped} partial={partial}/>:
          <HomeConsole key={JSON.stringify([context,namespace])} context={context} namespace={namespace} resources={scoped}/>}
      </div>
      {allPods&&health}
      <div id="home-resources" tabIndex={-1}><ResourceCategories resources={scoped} onChoose={onInventory} loaded={loaded}/>{partial&&<p className="home-caption"><ChevronRight/>Counts include only visible resources.</p>}</div>
    </>}
  </div>;
}
