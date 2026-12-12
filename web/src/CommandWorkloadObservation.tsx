import { useEffect, useMemo, useState, type ComponentProps } from 'react';
import { Radio } from 'lucide-react';
import { matchIdentity, matchWorkload, workloadSubjects, type Subject } from './command-observations';
import { object, type Resource } from './model';
import type { Result } from './playground-data';
import { RolloutGraph, type DeployTarget } from './RolloutGraph';

type Props={command:string;result:Result;context:string;namespace:string;resources:Resource[];pins:WeakMap<Result,Map<string,DeployTarget>>;subjects?:Subject[];renderObservation?:ComponentProps<typeof RolloutGraph>['renderObservation']};
function Subjects({subjects,result,context,resources,pins,renderObservation}:Props&{subjects:Subject[]}){
  const [picked,choose]=useState(0);
  const ref=subjects[Math.min(picked,subjects.length-1)];
  const key=JSON.stringify([context,ref.namespace,ref.kind,ref.name]);
  const [lookup,setLookup]=useState<{ref:Subject;value?:DeployTarget;note?:string}>();
  const known=pins.get(result)?.get(key)??matchWorkload(ref,resources);
  const target=known??(lookup?.ref===ref?lookup.value:undefined);
  const uid=target?.uid;
  const refreshKey=useMemo(()=>{
    if(!uid || !renderObservation)return undefined;
    return JSON.stringify(resources.flatMap(r=>{
      const m=r.manifest,meta=object(m.metadata);
      if(meta.uid===uid)return [[meta.resourceVersion,meta.deletionTimestamp,r.status,object(m.spec).nodeName,m.status]];
      if(r.kind==='Event' && object(m.regarding??m.involvedObject).uid===uid)return [[r.id,m.reason,m.count,m.series,m.lastTimestamp]];
      return [];
    }));
  },[resources,uid,!!renderObservation]);
  const needsIdentity=!!renderObservation && !target;
  useEffect(()=>{
    if(!needsIdentity)return;
    const abort=new AbortController();
    const query=new URLSearchParams({context,kind:ref.kind,name:ref.name,namespace:ref.namespace});
    let timer:ReturnType<typeof setTimeout>, delay=1500;
    async function read(){
      try{
        const response=await fetch(`/api/workload-identity?${query}`,{signal:abort.signal,cache:'no-store',mode:'same-origin'});
        if(abort.signal.aborted)return;
        if(!response.ok){
          setLookup({ref,note:`Identity lookup returned HTTP ${response.status}. Waiting for the namespace inventory.`});
          if(response.status>=400 && response.status<500 && response.status!==429)return;
          throw Error();
        }
        const data=object(await response.json());
        if(abort.signal.aborted)return;
        const value=data.kind===ref.kind && data.namespace===ref.namespace && data.name===ref.name ? matchIdentity(ref,data) : undefined;
        setLookup({ref,value,note:value?undefined:'The object now at this name could not be matched to the write. No Pod is attached.'});
      }catch{
        if(abort.signal.aborted)return;
        setLookup({ref,note:'Workload identity lookup interrupted; retrying.'});
        timer=setTimeout(read,delay);delay=Math.min(15000,delay*2);
      }
    }
    void read();
    return ()=>{abort.abort();clearTimeout(timer);};
  },[context,ref,needsIdentity]);
  // Keep the first observed identity for this history entry, even after a
  // same-named replacement or a switch to an older command's history entry.
  useEffect(()=>{
    if(!target)return;
    const saved=pins.get(result)??new Map<string,DeployTarget>();
    if(!saved.has(key))saved.set(key,target);
    pins.set(result,saved);
  },[key,pins,result,target]);
  return <section className="pg-follow-resource" aria-label="Related workload observations">
    {!renderObservation && <><div className="pg-subhead"><h4><Radio aria-hidden="true"/>After the API response</h4><span className="pg-tag">Live cluster</span></div>
    <p>These are subsequent workload observations, not additional steps inside the kubectl process.</p></>}
    {subjects.length>1&&<label>Observed workload<select value={Math.min(picked,subjects.length-1)} onChange={e=>choose(Number(e.target.value))}>{subjects.map((s,i)=><option value={i} key={`${s.kind}/${s.name}`}>{s.kind} / {s.name}</option>)}</select></label>}
    {target?<><p className="pg-hint">{ref.uid?'UID reported in command output.':'UID matched to the observed workload.'} Following <code>{ref.kind}/{ref.name}</code> · <code>{target.uid}</code>.</p>
      <RolloutGraph key={JSON.stringify([key,target.uid])} context={context} target={target} refreshKey={refreshKey} renderObservation={renderObservation}/></>:
      renderObservation ? renderObservation({current:false,note:lookup?.ref===ref?lookup.note:`Resolving the identity of ${ref.kind}/${ref.name}…`}) :
      <p className="pg-notice" role="status">Waiting for the namespace inventory to identify {ref.kind}/{ref.name}. No node assignment or container start is inferred from a successful command.</p>}
  </section>;
}
export function CommandWorkloadObservation(props:Props){
  const refs=useMemo(()=>props.subjects??workloadSubjects(props.command,props.result,props.namespace),[props.subjects,props.command,props.result,props.namespace]);
  return refs.length?<Subjects {...props} subjects={refs}/>:null;
}
