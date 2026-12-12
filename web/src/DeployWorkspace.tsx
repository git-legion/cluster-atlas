import { useEffect, useMemo, useRef, useState } from 'react';
import { FileCode2, GitBranch, Rocket, Upload } from 'lucide-react';
import { DEMO, object, text, type Resource } from './model';
import { example, MAX_WORKLOADS, MAX_YAML, planWorkloads, versions, workloadKind, type ResourceKind, type Manifest } from './deploy-manifests';
import { RolloutGraph, type DeployTarget } from './RolloutGraph';
import './deploy-workspace.css';

type Props={context:string;namespace:string;namespaces:string[];resources:Resource[];initialYAML?:string};
const idOf=(m:{kind:string;name:string;namespace:string})=>JSON.stringify([m.namespace,m.kind,m.name]);
const storageKey=(context:string)=>`cluster-atlas.deploy.recent.v1:${context}`;
function recentFor(context:string):DeployTarget[]{
  try{
    const saved:unknown=JSON.parse(sessionStorage.getItem(storageKey(context))||'[]');
    return Array.isArray(saved)?saved.filter(v=>v&&workloadKind(v.kind)&&typeof v.uid==='string'&&typeof v.name==='string'&&typeof v.namespace==='string'&&v.simulated===(context===DEMO)).slice(0,32):[];
  }catch{return [];}
}
function remember(context:string,target:DeployTarget) {
  const updated=[target,...recentFor(context).filter(v=>v.uid!==target.uid)].slice(0,32);
  try{sessionStorage.setItem(storageKey(context),JSON.stringify(updated));}catch{/* private mode or no storage */}
}
async function create(context:string,m:Manifest) {
  const result=await fetch('/api/deploy',{
    method:'POST',mode:'same-origin',cache:'no-store',signal:AbortSignal.timeout(60000),
    headers:{'Content-Type':'application/json','X-Atlas-Action':'deploy',Accept:'application/json'},
    body:JSON.stringify({context,namespace:m.namespace,resource:m.resource}),
  });
  const d=object(await result.json());
  if(result.status!==201)throw Error(`${m.kind} ${m.namespace}/${m.name}: ${text(d.error)||`Request failed (HTTP ${result.status}).`}`);
  if(d.name!==m.name||d.kind!==m.kind||d.namespace!==m.namespace||typeof d.uid!=='string'||!d.uid||d.simulated!==(context===DEMO))throw Error('The server did not confirm the requested resource identity.');
  return d.uid;
}

export function DeployWorkspace({context,namespace,namespaces,resources,initialYAML=''}:Props) {
  const demo=context===DEMO;
  const [customFallback,setCustomFallback]=useState<string>(), [required,setRequired]=useState<string|null>(initialYAML&&namespace?namespace:null);
  const fallback=customFallback??namespace, mode=required===null?'yaml':'single', scope=required??fallback;
  const [source,setSource]=useState(initialYAML), [origin,setOrigin]=useState(initialYAML?'AI draft · review before deployment':'');
  const [template,setTemplate]=useState<ResourceKind>('Deployment'), [fileBusy,setFileBusy]=useState(false), [drag,setDrag]=useState(false);
  const [skipExisting,setSkipExisting]=useState(false);
  const [recent,setRecent]=useState(()=>recentFor(context)), [selected,setSelected]=useState(()=>recentFor(context)[0]?.uid||'');
  const [picked,setPicked]=useState<DeployTarget>();
  const [submitted,setSubmitted]=useState<Record<string,string>>({}), [fault,setFault]=useState(''), [busy,setBusy]=useState(false);
  const [inFlight,setInFlight]=useState(''), lock=useRef(false), mounted=useRef(false), fileGeneration=useRef(0);
  const uploadRef=useRef<HTMLInputElement>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;fileGeneration.current++;};},[]);
  const parsed=useMemo(()=>{
    try {return planWorkloads(source,scope,mode);}
    catch(e){return {destinations:[],items:[],error:e instanceof Error?e.message:'Invalid YAML.'};}
  },[source,scope,mode]);
  function edit(value:string,label:string) {
    fileGeneration.current++;setFileBusy(false);setSource(value);setOrigin(label);setFault('');setSkipExisting(false);
  }
  async function loadFiles(files:File[]) {
    if(!files.length || lock.current)return;
    const gen=++fileGeneration.current;
    setFileBusy(true);setFault('');
    try {
      if(files.length>MAX_WORKLOADS||files.reduce((n,f)=>n+f.size,0)>MAX_YAML)throw Error(`Choose at most ${MAX_WORKLOADS} files, totaling up to 256 KiB.`);
      const bad=files.find(f=>!/\.(?:ya?ml|json)$/i.test(f.name));
      if(bad)throw Error(`Expected .yaml, .yml, or .json: ${bad.name}`);
      const texts=await Promise.all(files.map(f=>f.text()));
      if(gen!==fileGeneration.current || !mounted.current)return;
      edit(texts.join('\n---\n'),files.map(f=>f.name).join(', '));
    }catch(e){if(gen===fileGeneration.current && mounted.current){setSource('');setOrigin('');setFault(e instanceof Error?e.message:'Could not read the file.');}}
    finally{if(gen===fileGeneration.current && mounted.current)setFileBusy(false);}
  }
  const existing=useMemo(()=>demo?[]:resources.flatMap((r):DeployTarget[]=>{
    const uid=object(r.manifest.metadata).uid;
    if(!workloadKind(r.kind)||r.apiVersion!==versions[r.kind]||typeof uid!=='string'||!uid)return [];
    return [{kind:r.kind,uid,name:r.name,namespace:r.namespace,simulated:false}];
  }),[resources,demo]);
  const locations=useMemo(()=>{
    const result=new Map<string,string>();
    for(const n of resources){
      if(n.apiVersion!=='v1'||n.kind!=='Node'||n.namespace)continue;
      const region=n.labels['topology.kubernetes.io/region'],zone=n.labels['topology.kubernetes.io/zone'];
      const where=[region&&`Region: ${region}`,zone&&`Zone: ${zone}`].filter(Boolean).join(' · ');
      if(where)result.set(n.name,where);
    }
    return result;
  },[resources]);
  const targets=useMemo(()=>{
    const seen=new Set<string>();
    // Keep an explicitly selected identity even if the inventory subsequently
    // drops it. Its tracker will report deletion/replacement, not switch names.
    return [...recent,...existing,...(picked?[picked]:[])].filter(v=>{
      if(seen.has(v.uid))return false;
      seen.add(v.uid);return true;
    });
  },[recent,existing,picked]);
  const repeated=useMemo(()=>{
    const seen=new Set<string>(),dups=new Set<string>();
    for(const t of targets){const id=idOf(t);if(seen.has(id))dups.add(id);seen.add(id);}
    return dups;
  },[targets]);
  const target=targets.find(v=>v.uid===selected);
  const visible=useMemo(()=>new Set(demo?[]:resources.filter(r=>(workloadKind(r.kind)||r.kind==='Service')&&versions[r.kind]===r.apiVersion).map(idOf)),[demo,resources]);
  const knownExisting=parsed.items.some(m=>visible.has(idOf(m))&&!submitted[idOf(m)]);
  const pending=parsed.items.filter(m=>!submitted[idOf(m)]&&!(skipExisting&&visible.has(idOf(m))));
  async function submit() {
    if(lock.current||fileBusy||!pending.length||parsed.error)return;
    lock.current=true;setBusy(true);setFault('');
    let first=true;
    try{
      for (const m of pending) {
        if(!mounted.current)break;
        const key=idOf(m);setInFlight(key);
        const uid=await create(context,m);
        if(workloadKind(m.kind)){
          const target:DeployTarget={uid,kind:m.kind,name:m.name,namespace:m.namespace,simulated:demo,desired:m.desired,containers:m.containers,startedAt:Date.now()};
          remember(context,target);
          if(!mounted.current)break;
          setRecent(r=>[target,...r.filter(v=>v.uid!==target.uid)].slice(0,32));
          if(first){setSelected(uid);first=false;}
        }
        if(mounted.current)setSubmitted(s=>({...s,[key]:uid}));
      }
    }catch(e){
      if(mounted.current)setFault(`${e instanceof Error?e.message:'Request failed.'} Stopped here; later documents were not submitted. If the result is uncertain, check the existing workloads below before trying again.`);
    }finally{
      lock.current=false;
      if(mounted.current){setBusy(false);setInFlight('');}
    }
  }
  return <div className="deploy-workspace">
    <section className="deploy-card" aria-label="Create workloads from YAML">
      <header className="deploy-head"><div className="deploy-mark"><FileCode2/></div><div><span className="deploy-kicker">01 / Manifest</span><h2>Create from YAML</h2></div>
        <span className="deploy-pill">{demo?'Demo · simulated':'Live cluster'}</span></header>
      <div className="deploy-scope"><span>Cluster <strong>{demo?'Demo context':context}</strong></span>
        <span>Workspace namespace <strong>{namespace||'All namespaces'}</strong></span>
        <label>Namespace policy<select value={mode} disabled={busy} onChange={e=>{setRequired(e.target.value==='single'?fallback:null);setFault('');}}>
          <option value="yaml">Use YAML namespaces</option><option value="single">Restrict to one namespace</option>
        </select></label>
        <label>{mode==='yaml'?'Fallback namespace':'Required namespace'}<input list="deploy-namespaces" value={scope}
          placeholder={mode==='yaml'?'No fallback':'Enter a namespace'} disabled={busy} aria-describedby="deploy-namespace-help"
          onChange={e=>{if(mode==='yaml')setCustomFallback(e.target.value);else setRequired(e.target.value);setFault('');}}/></label>
        <datalist id="deploy-namespaces">{namespaces.map(n=><option key={n}>{n}</option>)}</datalist>
        <small id="deploy-namespace-help">{mode==='yaml'
          ?'Each document uses its YAML namespace. The fallback applies only when metadata.namespace is absent.'
          :'Every document must target the required namespace. It also supplies the fallback for documents without metadata.namespace.'}</small></div>
      <div className="deploy-compose">
        <div className="deploy-inputs">
          <div className="deploy-drop" data-drag={drag} onDragOver={e=>{e.preventDefault();if(!busy)setDrag(true);}}
            onDragLeave={()=>setDrag(false)} onDrop={e=>{e.preventDefault();setDrag(false);void loadFiles(Array.from(e.dataTransfer.files));}}>
            <Upload aria-hidden="true"/><strong>Drop YAML files here</strong>
            <button type="button" className="deploy-btn" disabled={busy} onClick={()=>uploadRef.current?.click()}>Browse files</button>
            <input ref={uploadRef} aria-label="Upload workload manifests" type="file" accept=".yaml,.yml,.json" hidden multiple disabled={busy}
              onChange={e=>{const files=Array.from(e.target.files??[]);e.target.value='';void loadFiles(files);}}/>
          </div>
          <div className="deploy-examples"><label>Example<select value={template} disabled={busy} onChange={e=>setTemplate(e.target.value as ResourceKind)}>{Object.keys(versions).map(k=><option key={k}>{k}</option>)}</select></label>
            <button type="button" className="deploy-btn" disabled={busy} onClick={()=>edit(example(template,demo&&mode==='yaml'&&!scope?'storefront':''),`${template} example`)}>Load example</button></div>
          <small>Pod, Deployment, StatefulSet, or Service. A Deployment and its Service can share one file: separate them with <code>---</code>. Uploading only previews the resources.</small>
        </div>
        <label className="deploy-editor">Manifest YAML <span>{fileBusy?'Reading files…':origin||'Paste or edit'}</span>
          <textarea spellCheck={false} autoCapitalize="off" disabled={busy||fileBusy} value={source} placeholder={'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: …'} maxLength={MAX_YAML} onChange={e=>edit(e.target.value,'Edited YAML')}/></label>
      </div>
      {parsed.error&&<p role="alert" className="deploy-error">{parsed.error}</p>}
      {parsed.destinations.length>0&&<ol className="deploy-preview" aria-label="Manifest destinations">{parsed.destinations.map((m,i)=><li key={i}>
        <b>{m.kind}</b><code>{m.namespace?`${m.namespace}/`:''}{m.name}</code>
        <span className="deploy-namespace-source">{m.namespaceSource==='YAML'?'Namespace from YAML':m.namespaceSource==='fallback'?'Namespace from fallback':'Namespace missing'}</span>
        <span className="deploy-progress">{submitted[idOf(m)]?(demo?'Simulated':'Created'):inFlight===idOf(m)?'Submitting…':visible.has(idOf(m))?(skipExisting?'Skipped · already exists':'Already exists in cluster'):'Not submitted'}</span>
      </li>)}</ol>}
      {knownExisting&&<label className="deploy-skip"><input type="checkbox" checked={skipExisting} disabled={busy} onChange={e=>{setSkipExisting(e.target.checked);setFault('');}}/>Skip resources already visible in inventory. Existing resources are not updated.</label>}
      <div className="deploy-submit"><button className="deploy-btn primary" type="button" disabled={busy||fileBusy||!pending.length} onClick={()=>void submit()}><Rocket/>
        {busy?'Submitting…':demo?'Simulate deployment':parsed.destinations.some(d=>d.kind==='Service')?'Deploy resources':'Deploy workloads'}{pending.length>0&&` (${pending.length})`}</button>
        <small>{demo?'Runs a simulation without touching Kubernetes.':'Creates new resources using your current identity. Existing objects are not overwritten.'}</small></div>
      {fault&&<p role="alert" className="deploy-error">{fault}</p>}
    </section>
    <section className="deploy-card" aria-label="Follow a workload">
      <header className="deploy-head"><div className="deploy-mark"><GitBranch/></div><div><span className="deploy-kicker">02 / Placement</span><h2>Follow a workload</h2></div></header>
      <label className="deploy-target">Tracked workload<select value={selected} onChange={e=>{setSelected(e.target.value);setPicked(targets.find(t=>t.uid===e.target.value));}}>
        <option value="">Select a workload</option>{targets.map(t=><option value={t.uid} key={t.uid}>{t.namespace} / {t.kind} / {t.name}{repeated.has(idOf(t))?` · ${t.uid.slice(-8)}`:''}</option>)}</select></label>
      {target?<RolloutGraph key={JSON.stringify([context,target.uid])} context={context} target={target} locations={locations}/>:<p className="deploy-empty">{demo?'Simulate a workload above to watch its placement.':'Deploy or select an existing workload to see its placement. Inspect Services in Monitor → Services.'}</p>}
    </section>
  </div>;
}
